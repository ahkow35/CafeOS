import { NextResponse } from 'next/server';
import { withTenantTx } from '@/lib/db';
import { requireTenantUser, requireOwnerInCafe, AuthError } from '@/lib/auth';
import { ValidationError } from '@/lib/validators';
import { findSpecialLeaveType, isUuid, parseSpecialLeaveTypeName, type SpecialLeaveType } from '@/lib/specialLeave';

export const runtime = 'nodejs';

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';
}

/**
 * PATCH /api/admin/special-leave-types/[id] — owner only.
 * Body: { name } renames an active type; { active: false } retires it. A retired type
 * stays on the requests that used it, cannot be picked for new ones and cannot be brought back.
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenantUser();
    requireOwnerInCafe(ctx);
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    const hasName = 'name' in body;
    const hasActive = 'active' in body;
    if (hasName === hasActive) throw new ValidationError('Send either name or active, not both');
    const name = hasName ? parseSpecialLeaveTypeName(body.name) : null;
    if (hasActive && body.active !== false) throw new ValidationError('active can only be set to false (retire)');

    const updated = await withTenantTx(ctx, async (tx) => {
      const current = await findSpecialLeaveType(tx, ctx.cafeId, id);
      if (!current) return null;
      if (!current.active) throw new ValidationError('This leave type is retired');
      const { rows } = await tx.query<SpecialLeaveType>(
        hasName
          ? `UPDATE special_leave_types SET name = $3 WHERE id = $1 AND cafe_id = $2
             RETURNING id, name, active, created_at`
          : `UPDATE special_leave_types SET active = FALSE WHERE id = $1 AND cafe_id = $2
             RETURNING id, name, active, created_at`,
        hasName ? [id, ctx.cafeId, name] : [id, ctx.cafeId],
      );
      return rows[0];
    });
    if (!updated) return NextResponse.json({ error: 'Leave type not found' }, { status: 404 });
    return NextResponse.json({ type: updated });
  } catch (e) {
    if (e instanceof ValidationError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (isUniqueViolation(e)) return NextResponse.json({ error: 'A leave type with this name already exists' }, { status: 409 });
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('admin/special-leave-types PATCH error', e);
    return NextResponse.json({ error: 'Failed to update leave type' }, { status: 500 });
  }
}
