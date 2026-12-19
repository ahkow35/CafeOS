import { NextResponse } from 'next/server';
import { requireTenantUser, AuthError } from '@/lib/auth';
import { listSpecialLeaveTypes } from '@/lib/specialLeave';

export const runtime = 'nodejs';

/** GET /api/special-leave-types — the active types of the caller's café, for the leave form. */
export async function GET() {
  try {
    const ctx = await requireTenantUser();
    const { rows } = await listSpecialLeaveTypes(ctx.cafeId, false);
    return NextResponse.json({ types: rows });
  } catch (e) {
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('special-leave-types GET error', e);
    return NextResponse.json({ error: 'Failed to load leave types' }, { status: 500 });
  }
}
