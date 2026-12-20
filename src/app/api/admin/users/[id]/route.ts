import { NextResponse } from 'next/server';
import { withTenantTx, sql } from '@/lib/db';
import { requireTenantUser, requireOwnerInCafe, AuthError } from '@/lib/auth';
import {
  parseRole,
  parseFullName,
  parseJobTitle,
  parseHourlyRate,
  parseMoney,
  ValidationError,
} from '@/lib/validators';
import {
  setEmployment, readMemberWithBalances, lockLeaveWrite, changeMemberTerms, adjustBalance,
  LeaveUnavailableError, ActorChangedError, type EmploymentUpdate, type TermsChange,
} from '@/lib/leaveBalance';
import { parseAdjustment, parseEntitlementOverride, parseStartDate } from '@/lib/leaveRules';
import { todayInSingapore } from '@/lib/dateUtils';

export const runtime = 'nodejs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Raised when the person is no longer an active member once the locks are held. → HTTP 404. */
class MemberGoneError extends Error {}

function parseBool(input: unknown, label: string): boolean {
  if (typeof input !== 'boolean') throw new ValidationError(`${label} must be true or false`);
  return input;
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenantUser();
    requireOwnerInCafe(ctx);
    const { id } = await params;
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Invalid user id' }, { status: 400 });

    // Verify the target user is a member of this cafe.
    const { rows: memberRows } = await sql<{ role: string }>`
      SELECT role FROM cafe_memberships
       WHERE cafe_id = ${ctx.cafeId}
         AND user_id = ${id}
         AND status  = 'active'
       LIMIT 1
    `;
    if (memberRows.length === 0) {
      return NextResponse.json({ error: 'User not found in this cafe' }, { status: 404 });
    }

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    // Split updates by scope. Employment data (job title, leave, pay, per-café
    // active flag) is café-scoped and written to cafe_memberships — an owner can
    // only change a person's terms in THEIR café. Only full_name is global identity.
    const identityUpdate: { full_name?: string } = {};
    const employmentUpdate: EmploymentUpdate = {};

    let newRole: 'staff' | 'manager' | 'owner' | 'part_timer' | undefined;

    if ('full_name' in body) identityUpdate.full_name = parseFullName(body.full_name);
    if ('job_title' in body) employmentUpdate.job_title = parseJobTitle(body.job_title);
    if ('role' in body) newRole = parseRole(body.role);
    // Balances are no longer set to an absolute number: the owner adds or subtracts days for the current year.
    if ('annual_leave_balance' in body || 'medical_leave_balance' in body) {
      throw new ValidationError('Leave balances are changed by adding or subtracting days (annual_leave_adjustment, medical_leave_adjustment)');
    }
    const termsChange: TermsChange = {};
    if ('start_date' in body) termsChange.startDate = parseStartDate(body.start_date);
    if ('annual_entitlement' in body) termsChange.annualEntitlement = parseEntitlementOverride(body.annual_entitlement, 'Annual entitlement');
    if ('medical_entitlement' in body) termsChange.medicalEntitlement = parseEntitlementOverride(body.medical_entitlement, 'Medical entitlement');
    const adjustments: { kind: 'annual' | 'medical'; change: number }[] = [];
    if ('annual_leave_adjustment' in body) adjustments.push({ kind: 'annual', change: parseAdjustment(body.annual_leave_adjustment, 'Annual leave adjustment') });
    if ('medical_leave_adjustment' in body) adjustments.push({ kind: 'medical', change: parseAdjustment(body.medical_leave_adjustment, 'Medical leave adjustment') });
    if ('medical_claim_balance' in body) {
      employmentUpdate.medical_claim_balance = parseMoney(body.medical_claim_balance, 'Medical claim cap', { allowZero: true, max: 99999.99 });
    }
    if ('hourly_rate' in body) employmentUpdate.hourly_rate = parseHourlyRate(body.hourly_rate);
    // The UI's "is_active" toggle maps to café-scoped employment, not the global account.
    if ('is_active' in body) employmentUpdate.employment_active = parseBool(body.is_active, 'is_active');

    const hasIdentity = Object.keys(identityUpdate).length > 0;
    const hasEmployment = Object.keys(employmentUpdate).length > 0;
    if (newRole !== undefined) termsChange.role = newRole;
    const hasTerms = Object.keys(termsChange).length > 0;
    if (!hasIdentity && !hasEmployment && !hasTerms && adjustments.length === 0) {
      return NextResponse.json({ error: 'No updatable fields provided' }, { status: 400 });
    }

    // Owner cannot demote/disable themselves to avoid locking out the only owner account.
    if (id === ctx.userId) {
      if (newRole && newRole !== 'owner') {
        return NextResponse.json({ error: 'You cannot change your own role' }, { status: 400 });
      }
      if (employmentUpdate.employment_active === false) {
        return NextResponse.json({ error: 'You cannot disable your own account' }, { status: 400 });
      }
    }

    await withTenantTx(ctx, async (tx) => {
      // Anything that touches leave (role, start date, entitlements, -/+) takes the locks in the fixed order:
      // café, then the owner's and the person's membership rows in id order. The owner's role is re-checked after.
      if (hasTerms || adjustments.length > 0) {
        const members = await lockLeaveWrite(tx, ctx.cafeId, [ctx.userId, id], { userId: ctx.userId, role: ctx.role });
        const target = members.get(id);
        if (!target || target.status !== 'active') throw new MemberGoneError();
        const today = todayInSingapore(); // one clock reading, right after the locks
        if (hasTerms) await changeMemberTerms(tx, { cafeId: ctx.cafeId, member: target, change: termsChange, today });
        for (const a of adjustments) await adjustBalance(tx, { cafeId: ctx.cafeId, member: target, kind: a.kind, change: a.change, today });
      }

      // Café-scoped employment fields — scoped to (cafe_id, user_id).
      if (hasEmployment) {
        await setEmployment(tx, ctx.cafeId, id, employmentUpdate);
      }

      // Global identity — full_name only.
      if (hasIdentity) {
        await tx.query(
          `UPDATE profiles SET full_name = COALESCE($1, full_name), updated_at = NOW() WHERE id = $2`,
          [identityUpdate.full_name ?? null, id],
        );
      }
    });

    // Fetch the final merged state (identity from profiles, employment from membership).
    // is_active in the response reflects the per-café employment flag.
    const finalRows = await readMemberWithBalances(ctx.cafeId, id);

    if (finalRows.length === 0) return NextResponse.json({ error: 'User not found' }, { status: 404 });
    const r = finalRows[0];
    return NextResponse.json({
      user: {
        ...r,
        hourly_rate: r.hourly_rate === null ? null : Number(r.hourly_rate),
        medical_claim_balance: Number(r.medical_claim_balance),
      },
    });
  } catch (e) {
    if (e instanceof ValidationError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof MemberGoneError) return NextResponse.json({ error: 'User not found in this cafe' }, { status: 404 });
    if (e instanceof ActorChangedError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof LeaveUnavailableError) return NextResponse.json({ error: e.message }, { status: 503 });
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('admin/users PATCH error', e);
    return NextResponse.json({ error: 'Failed to update user' }, { status: 500 });
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenantUser();
    requireOwnerInCafe(ctx);
    const { id } = await params;
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Invalid user id' }, { status: 400 });
    if (id === ctx.userId) {
      return NextResponse.json({ error: 'You cannot remove yourself from the cafe' }, { status: 400 });
    }

    // Soft-remove from this cafe: suspend the membership rather than DELETE it.
    // The membership row now holds café-scoped pay/leave history (Option A), so a
    // hard delete would destroy payroll records and break timesheet export for
    // ex-staff. Suspending drops them from the active roster and revokes access
    // (login + requireTenantUser both require status = 'active') while retaining data.
    const { rowCount } = await sql`
      UPDATE cafe_memberships
         SET status = 'suspended'
       WHERE cafe_id = ${ctx.cafeId}
         AND user_id = ${id}
         AND status <> 'suspended'
    `;
    if (!rowCount) return NextResponse.json({ error: 'User not found in this cafe' }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('admin/users DELETE error', e);
    return NextResponse.json({ error: 'Failed to remove user from cafe' }, { status: 500 });
  }
}
