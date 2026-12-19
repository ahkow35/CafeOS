import { NextResponse } from 'next/server';
import { withTenantTx } from '@/lib/db';
import { requireTenantUser, requireOwnerInCafe, AuthError } from '@/lib/auth';
import { ValidationError } from '@/lib/validators';
import { listSpecialLeaveTypes, parseSpecialLeaveTypeName, type SpecialLeaveType } from '@/lib/specialLeave';

export const runtime = 'nodejs';

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';
}

/** GET /api/admin/special-leave-types — owner only: every type of the café, retired ones included. */
export async function GET() {
  try {
    const ctx = await requireTenantUser();
    requireOwnerInCafe(ctx);
    const { rows } = await listSpecialLeaveTypes(ctx.cafeId, true);
    return NextResponse.json({ types: rows });
  } catch (e) {
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('admin/special-leave-types GET error', e);
    return NextResponse.json({ error: 'Failed to load leave types' }, { status: 500 });
  }
}

/** POST /api/admin/special-leave-types — owner only: add a type. Body: { name }. */
export async function POST(req: Request) {
  try {
    const ctx = await requireTenantUser();
    requireOwnerInCafe(ctx);

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    const name = parseSpecialLeaveTypeName(body.name);

    const created = await withTenantTx(ctx, async (tx) => {
      const { rows } = await tx.query<SpecialLeaveType>(
        `INSERT INTO special_leave_types (cafe_id, name) VALUES ($1, $2)
         RETURNING id, name, active, created_at`,
        [ctx.cafeId, name],
      );
      return rows[0];
    });
    return NextResponse.json({ type: created }, { status: 201 });
  } catch (e) {
    if (e instanceof ValidationError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (isUniqueViolation(e)) return NextResponse.json({ error: 'A leave type with this name already exists' }, { status: 409 });
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('admin/special-leave-types POST error', e);
    return NextResponse.json({ error: 'Failed to add leave type' }, { status: 500 });
  }
}
