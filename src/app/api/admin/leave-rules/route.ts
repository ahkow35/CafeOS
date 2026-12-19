import { NextResponse } from 'next/server';
import { sql, withTenantTx } from '@/lib/db';
import { requireTenantUser, requireOwnerInCafe, AuthError } from '@/lib/auth';
import { ValidationError } from '@/lib/validators';
import { changeCafeRules, LeaveUnavailableError, ActorChangedError, type RulesChange } from '@/lib/leaveBalance';
import { parseCarryMonths, parseEntitlement } from '@/lib/leaveRules';
import { todayInSingapore } from '@/lib/dateUtils';

export const runtime = 'nodejs';

interface RulesRow {
  default_annual_entitlement: number;
  default_medical_entitlement: number;
  carry_forward_months: number;
}

const toJson = (r: RulesRow) => ({
  default_annual_entitlement: r.default_annual_entitlement,
  default_medical_entitlement: r.default_medical_entitlement,
  carry_forward_months: r.carry_forward_months,
});

/** GET /api/admin/leave-rules — owner only: the café's leave rules. */
export async function GET() {
  try {
    const ctx = await requireTenantUser();
    requireOwnerInCafe(ctx);
    const { rows } = await sql<RulesRow>`
      SELECT default_annual_entitlement, default_medical_entitlement, carry_forward_months
        FROM cafes WHERE id = ${ctx.cafeId}`;
    return NextResponse.json({ rules: toJson(rows[0]) });
  } catch (e) {
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('admin/leave-rules GET error', e);
    return NextResponse.json({ error: 'Failed to load leave rules' }, { status: 500 });
  }
}

/**
 * PATCH /api/admin/leave-rules — owner only.
 * Body: any of { default_annual_entitlement, default_medical_entitlement, carry_forward_months }.
 * A changed default applies from the current year on (earlier years keep what they were); a changed
 * carry-forward period only affects requests made afterwards. Entitlements are 0 to 365 days, carry months 0 to 12.
 */
export async function PATCH(req: Request) {
  try {
    const ctx = await requireTenantUser();
    requireOwnerInCafe(ctx);
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });
    }
    const change: RulesChange = {};
    if ('default_annual_entitlement' in body) change.defaultAnnual = parseEntitlement(body.default_annual_entitlement, 'Annual entitlement');
    if ('default_medical_entitlement' in body) change.defaultMedical = parseEntitlement(body.default_medical_entitlement, 'Medical entitlement');
    if ('carry_forward_months' in body) change.carryMonths = parseCarryMonths(body.carry_forward_months);
    if (Object.keys(change).length === 0) {
      return NextResponse.json({ error: 'No updatable fields provided' }, { status: 400 });
    }

    const rules = await withTenantTx(ctx, async (tx) => {
      // The café row is taken exclusively inside; the owner's role is re-checked and "today" is read after the locks.
      return changeCafeRules(tx, ctx.cafeId, change, { userId: ctx.userId, role: ctx.role }, todayInSingapore);
    });
    return NextResponse.json({
      rules: {
        default_annual_entitlement: rules.defaultAnnual,
        default_medical_entitlement: rules.defaultMedical,
        carry_forward_months: rules.carryMonths,
      },
    });
  } catch (e) {
    if (e instanceof ValidationError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof LeaveUnavailableError) return NextResponse.json({ error: e.message }, { status: 503 });
    if (e instanceof ActorChangedError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('admin/leave-rules PATCH error', e);
    return NextResponse.json({ error: 'Failed to update leave rules' }, { status: 500 });
  }
}
