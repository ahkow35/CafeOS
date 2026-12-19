import { NextResponse } from 'next/server';
import { requireTenantUser, AuthError } from '@/lib/auth';
import { ValidationError } from '@/lib/validators';
import { readOwnSummary } from '@/lib/leaveBalance';
import { allowedLeaveRange } from '@/lib/leaveRules';
import { todayInSingapore } from '@/lib/dateUtils';

export const runtime = 'nodejs';

/**
 * GET /api/leave-figures?date=YYYY-MM-DD — the signed-in person's own leave figures for a request that would start
 * on `date` (default today): that year's entitlement, taken and Remaining, plus carried days still usable on that
 * date and the day they expire. This is what the apply form shows; the server checks the same figures on submit.
 */
export async function GET(req: Request) {
  try {
    const ctx = await requireTenantUser();
    const today = todayInSingapore();
    const date = new URL(req.url).searchParams.get('date') ?? today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
      throw new ValidationError('date must be YYYY-MM-DD');
    }
    const range = allowedLeaveRange(today);
    if (date < range.min || date > range.max) {
      throw new ValidationError(`Leave dates must fall between ${range.min} and ${range.max}`);
    }
    const out = await readOwnSummary(ctx.cafeId, ctx.userId, date, today);
    if (!out) throw new AuthError('unauthorized', 'Membership not found');
    return NextResponse.json({ figures: out.summary, range: out.range, today: out.today });
  } catch (e) {
    if (e instanceof ValidationError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('leave-figures GET error', e);
    return NextResponse.json({ error: 'Failed to load leave figures' }, { status: 500 });
  }
}
