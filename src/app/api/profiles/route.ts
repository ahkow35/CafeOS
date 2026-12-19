import { NextResponse } from 'next/server';
import { requireTenantUser, AuthError } from '@/lib/auth';
import { query } from '@/lib/db';
import { listProfilesWithBalances } from '@/lib/leaveBalance';

export const runtime = 'nodejs';

/**
 * Roster for any signed-in user within their active cafe. Used by:
 *  - admin/team, admin/manifest, admin/archive, admin/tasks (assignment dropdowns)
 *  - the home page leave widgets
 * Owners can see inactive members; everyone else only sees active ones.
 *
 * role returned is the per-cafe role from cafe_memberships (not profiles.role).
 */
export async function GET() {
  try {
    const ctx = await requireTenantUser();
    const includeInactive = ctx.role === 'owner';

    const { rows } = await listProfilesWithBalances({ query }, ctx.cafeId, includeInactive);

    // Privacy: only managers/owners may see contact + pay + leave fields. Staff and
    // part-timers get a minimal roster (their own sensitive data is on /api/auth/me).
    const isManager = ctx.role === 'manager' || ctx.role === 'owner';
    const users = rows.map((r) => {
      const base = {
        id: r.id,
        full_name: r.full_name,
        job_title: r.job_title,
        role: r.role,
        is_active: r.is_active,
        created_at: r.created_at,
      };
      if (!isManager) {
        return { ...base, phone_e164: null, email: null, hourly_rate: null, annual_leave_balance: null, medical_leave_balance: null };
      }
      return {
        ...base,
        phone_e164: r.phone_e164,
        email: r.email,
        hourly_rate: r.hourly_rate === null ? null : Number(r.hourly_rate),
        annual_leave_balance: r.annual_leave_balance,
        medical_leave_balance: r.medical_leave_balance,
      };
    });

    return NextResponse.json({ users });
  } catch (e) {
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('profiles GET error', e);
    return NextResponse.json({ error: 'Failed to load profiles' }, { status: 500 });
  }
}
