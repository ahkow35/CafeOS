import { NextResponse, after } from 'next/server';
import { sql, withTenantTx } from '@/lib/db';
import { requireTenantUser, requireManagerInCafe, AuthError } from '@/lib/auth';
import { ValidationError } from '@/lib/validators';
import { decideLeaveDelete, decideLeaveMove, type LeaveStatus } from '@/lib/workflows/leave';
import { deleteAttachment } from '@/lib/storage';
import { notifyLeaveDecision } from '@/lib/notifications';
import { lockLeaveWrite, LeaveUnavailableError, ActorChangedError, type LeaveType } from '@/lib/leaveBalance';

export const runtime = 'nodejs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Raised when a concurrent request already changed the row's state under us. → HTTP 409. */
class RequestConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestConflictError';
  }
}

interface LeaveRow {
  id: string;
  user_id: string;
  leave_type: LeaveType;
  start_date: string;
  end_date: string;
  days_requested: number;
  status: LeaveStatus;
  attachment_url: string | null;
}

async function loadRow(id: string, cafeId: string): Promise<LeaveRow | null> {
  const { rows } = await sql<LeaveRow>`
    SELECT id, user_id, leave_type, start_date, end_date, days_requested, status, attachment_url
      FROM leave_requests
     WHERE id = ${id}
       AND cafe_id = ${cafeId}
     LIMIT 1
  `;
  return rows[0] ?? null;
}

function deleteRefusal(reason: 'not_permitted_decided' | 'not_permitted'): AuthError {
  return new AuthError(
    'forbidden',
    reason === 'not_permitted_decided' ? 'Cannot delete a decided request' : 'Cannot delete this request',
  );
}

/**
 * PATCH /api/leave-requests/[id]
 * Body: { action: 'approve' | 'reject' }
 *  - approve: manager -> escalate to owner; owner -> final approve
 *  - reject : sets rejected with manager OR owner attribution; the days are free again with no refund step (Remaining is derived from the active requests)
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenantUser();
    requireManagerInCafe(ctx);
    const { id } = await params;
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const action = body.action;
    if (action !== 'approve' && action !== 'reject') {
      throw new ValidationError('action must be "approve" or "reject"');
    }

    const row = await loadRow(id, ctx.cafeId);
    if (!row) return NextResponse.json({ error: 'Request not found' }, { status: 404 });

    // Who may make the move, and from which status, is decided by the table in
    // src/lib/workflows/leave.ts; the messages stay here. A manager passes the request
    // on to the owner; the owner approves it.
    const to: LeaveStatus = action === 'reject' ? 'rejected' : ctx.role === 'manager' ? 'pending_owner' : 'approved';
    const actor = { role: ctx.role, isRowOwner: row.user_id === ctx.userId };
    const decision = decideLeaveMove(row.status, to, actor);
    if (!decision.ok) {
      if (decision.reason === 'already_decided') {
        return NextResponse.json({ error: `Request already ${row.status}` }, { status: 409 });
      }
      throw new AuthError(
        'forbidden',
        decision.reason === 'own_request' ? 'Cannot act on your own request' : 'This request is past the manager stage',
      );
    }

    const RETURNING =
      'id, user_id, leave_type, start_date, end_date, days_requested, status, attachment_url';

    const updated = await withTenantTx(ctx, async (tx) => {
      // Lock order (see leaveBalance.ts): café, then the acting user's and the requester's membership rows in
      // id order, then the request row. The actor's role is re-checked after the locks.
      await lockLeaveWrite(tx, ctx.cafeId, [ctx.userId, row.user_id], { userId: ctx.userId, role: ctx.role });
      // Lock the row and re-read its status inside the transaction. Two concurrent
      // reject/approve requests serialize here: the second blocks until the first
      // commits, then sees the already-decided status and bails.
      const lock = await tx.query<{ status: LeaveRow['status'] }>(
        `SELECT status FROM leave_requests WHERE id = $1 AND cafe_id = $2 FOR UPDATE`,
        [id, ctx.cafeId],
      );
      const current = lock.rows[0];
      if (!current) throw new RequestConflictError('Request not found');
      const recheck = decideLeaveMove(current.status, to, actor);
      if (!recheck.ok) {
        if (recheck.reason === 'already_decided') throw new RequestConflictError(`Request already ${current.status}`);
        throw new AuthError(
          'forbidden',
          recheck.reason === 'own_request' ? 'Cannot act on your own request' : 'This request is past the manager stage',
        );
      }

      if (action === 'approve') {
        if (ctx.role === 'manager') {
          const r = await tx.query<LeaveRow>(
            `UPDATE leave_requests
                SET status = 'pending_owner',
                    manager_action_by = $1, manager_action_at = NOW(), updated_at = NOW()
              WHERE id = $2 AND cafe_id = $3 AND status = 'pending_manager'
              RETURNING ${RETURNING}`,
            [ctx.userId, id, ctx.cafeId],
          );
          if (!r.rows[0]) throw new RequestConflictError('Request already decided');
          return r.rows[0];
        }
        // owner — final approval (also closes the manager stage if it was skipped)
        const r = await tx.query<LeaveRow>(
          `UPDATE leave_requests
              SET status = 'approved',
                  owner_action_by = $1, owner_action_at = NOW(), updated_at = NOW()
            WHERE id = $2 AND cafe_id = $3 AND status IN ('pending_manager', 'pending_owner')
            RETURNING ${RETURNING}`,
          [ctx.userId, id, ctx.cafeId],
        );
        if (!r.rows[0]) throw new RequestConflictError('Request already decided');
        return r.rows[0];
      }

      // reject: the days come back by themselves (Remaining counts only pending and approved requests).
      const isOwner = ctx.role === 'owner';
      const r = await tx.query<LeaveRow>(
        isOwner
          ? `UPDATE leave_requests
                SET status = 'rejected',
                    owner_action_by = $1, owner_action_at = NOW(), updated_at = NOW()
              WHERE id = $2 AND cafe_id = $3 AND status IN ('pending_manager', 'pending_owner')
              RETURNING ${RETURNING}`
          : `UPDATE leave_requests
                SET status = 'rejected',
                    manager_action_by = $1, manager_action_at = NOW(), updated_at = NOW()
              WHERE id = $2 AND cafe_id = $3 AND status = 'pending_manager'
              RETURNING ${RETURNING}`,
        [ctx.userId, id, ctx.cafeId],
      );
      const rejected = r.rows[0];
      if (!rejected) throw new RequestConflictError('Request already decided');
      return rejected;
    });

    if (updated.status === 'approved' || updated.status === 'rejected') {
      const approved = updated.status === 'approved';
      const cafeId = ctx.cafeId;
      after(async () => {
        try {
          await notifyLeaveDecision({
            cafeId,
            requesterUserId: updated.user_id,
            leaveType: updated.leave_type,
            startDate: updated.start_date,
            endDate: updated.end_date,
            days: updated.days_requested,
            approved,
          });
        } catch (err) {
          console.error('notifyLeaveDecision error:', err);
        }
      });
    }

    // Never hand the raw blob URL back — point at the gated read route instead.
    const request = updated.attachment_url
      ? { ...updated, attachment_url: `/api/leave-requests/${updated.id}/attachment` }
      : updated;
    return NextResponse.json({ request });
  } catch (e) {
    if (e instanceof ValidationError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof RequestConflictError || e instanceof ActorChangedError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof LeaveUnavailableError) return NextResponse.json({ error: e.message }, { status: 503 });
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('leave-requests PATCH error', e);
    return NextResponse.json({ error: 'Failed to update request' }, { status: 500 });
  }
}

/**
 * DELETE /api/leave-requests/[id]
 *  - Owner of the request may cancel while still pending → the days are free again (nothing to refund: Remaining is derived).
 *  - Owner role may delete any pending request → same (admin cancellation).
 *  - Owner role may delete an approved record (purge history) → same.
 *  - Owner role may delete a rejected record (purge history) → no change (it no longer counted).
 *  - Deletes attachment from blob storage best-effort.
 */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenantUser();
    const { id } = await params;
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Invalid id' }, { status: 400 });

    const row = await loadRow(id, ctx.cafeId);
    if (!row) return NextResponse.json({ error: 'Request not found' }, { status: 404 });

    const isOwnRow = row.user_id === ctx.userId;
    // Only owners can purge decided records; an open one can also be cancelled by its requester.
    const removal = decideLeaveDelete(row.status, { role: ctx.role, isRowOwner: isOwnRow });
    if (!removal.ok) throw deleteRefusal(removal.reason);

    await withTenantTx(ctx, async (tx) => {
      // Lock order (see leaveBalance.ts): café, the acting user's and the requester's membership rows, then the request row.
      await lockLeaveWrite(tx, ctx.cafeId, [ctx.userId, row.user_id], { userId: ctx.userId, role: ctx.role });
      // Lock + re-read status inside the tx so concurrent deletes serialize.
      const lock = await tx.query<{ status: LeaveRow['status']; user_id: string }>(
        `SELECT status, user_id FROM leave_requests WHERE id = $1 AND cafe_id = $2 FOR UPDATE`,
        [id, ctx.cafeId],
      );
      const cur = lock.rows[0];
      if (!cur) throw new RequestConflictError('Request not found');
      // The status is checked again on the locked row, with the same answers as before the transaction.
      const recheck = decideLeaveDelete(cur.status, { role: ctx.role, isRowOwner: cur.user_id === ctx.userId });
      if (!recheck.ok) throw deleteRefusal(recheck.reason);

      // Nothing to give back: the days a request held are counted from the request rows themselves.
      await tx.query(`DELETE FROM leave_requests WHERE id = $1 AND cafe_id = $2`, [id, ctx.cafeId]);
    });

    if (row.attachment_url) {
      deleteAttachment(row.attachment_url).catch(err =>
        console.error('blob cleanup failed', err),
      );
    }

    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof RequestConflictError || e instanceof ActorChangedError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof LeaveUnavailableError) return NextResponse.json({ error: e.message }, { status: 503 });
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('leave-requests DELETE error', e);
    return NextResponse.json({ error: 'Failed to delete request' }, { status: 500 });
  }
}
