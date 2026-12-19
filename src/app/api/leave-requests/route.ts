import { NextResponse, after } from 'next/server';
import { sql, withTenantTx } from '@/lib/db';
import { requireTenantUser, requireManagerInCafe, AuthError } from '@/lib/auth';
import { ValidationError } from '@/lib/validators';
import { notifyLeaveSubmitted } from '@/lib/notifications';
import { isValidOwnAttachmentUrl } from '@/lib/storage';
import { todayInSingapore } from '@/lib/dateUtils';
import {
  lockLeaveWrite,
  placeLeave,
  LeaveUnavailableError,
  ActorChangedError,
  pendingLeaveForOwner,
  pendingLeaveForManager,
  historyLeaveForOwner,
  historyLeaveForManager,
  allLeave,
  type LeaveRow,
  type JoinedLeaveRow,
  type LeaveType,
} from '@/lib/leaveBalance';
import { findSpecialLeaveType, isUuid } from '@/lib/specialLeave';
import { isRealDate } from '@/lib/leaveRules';

export const runtime = 'nodejs';

const LEAVE_TYPES = ['annual', 'medical', 'special'] as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Replace the raw Vercel Blob URL with the gated read route so the durable
 * public URL never reaches a client. Reads go through /api/leave-requests/[id]/attachment.
 */
function gateAttachment<T extends { id: string; attachment_url: string | null }>(r: T): T {
  return r.attachment_url
    ? { ...r, attachment_url: `/api/leave-requests/${r.id}/attachment` }
    : r;
}

function parseLeaveType(input: unknown): LeaveType {
  if (typeof input !== 'string' || !LEAVE_TYPES.includes(input as LeaveType)) {
    throw new ValidationError('leave_type must be "annual", "medical" or "special"');
  }
  return input as LeaveType;
}

function parseDate(input: unknown, label: string): string {
  if (typeof input !== 'string' || !DATE_RE.test(input)) {
    throw new ValidationError(`${label} must be YYYY-MM-DD`);
  }
  // a real calendar day: JavaScript would roll 2026-02-30 over to March, PostgreSQL refuses it
  if (!isRealDate(input)) {
    throw new ValidationError(`${label} is not a valid date`);
  }
  return input;
}

function daysBetween(startISO: string, endISO: string): number {
  const start = new Date(startISO + 'T12:00:00Z').getTime();
  const end = new Date(endISO + 'T12:00:00Z').getTime();
  if (end < start) return 0;
  return Math.round((end - start) / (1000 * 60 * 60 * 24)) + 1;
}

/**
 * GET /api/leave-requests?scope=mine|pending|history|all
 *  - mine    : caller's own requests
 *  - pending : manager+owner queue (filtered server-side by caller's role)
 *  - history : manager+owner archive (approved/rejected only; manager sees only staff records)
 *  - all     : owner-only full list
 */
export async function GET(req: Request) {
  try {
    const ctx = await requireTenantUser();
    const url = new URL(req.url);
    const scope = url.searchParams.get('scope') ?? 'mine';

    if (scope === 'mine') {
      const { rows } = await sql<LeaveRow>`
        SELECT lr.id, lr.user_id, lr.leave_type, lr.start_date, lr.end_date, lr.days_requested,
               lr.reason, lr.attachment_url, lr.is_retrospective, lr.status,
               lr.manager_action_by, lr.manager_action_at, lr.owner_action_by, lr.owner_action_at,
               lr.created_at, lr.updated_at,
               lr.special_leave_type_id, slt.name AS special_leave_type_name
          FROM leave_requests lr
          LEFT JOIN special_leave_types slt ON slt.id = lr.special_leave_type_id AND slt.cafe_id = lr.cafe_id
         WHERE lr.user_id = ${ctx.userId}
           AND lr.cafe_id = ${ctx.cafeId}
         ORDER BY lr.created_at DESC
      `;
      return NextResponse.json({ requests: rows.map(gateAttachment) });
    }

    if (scope === 'pending') {
      requireManagerInCafe(ctx);
      // Owners see both pending stages (they can approve directly).
      // Managers only see pending_manager and never their own requests.
      const { rows } = ctx.role === 'owner'
        ? await pendingLeaveForOwner(ctx.cafeId)
        : await pendingLeaveForManager(ctx.cafeId, ctx.userId);
      return NextResponse.json({
        requests: rows.map((r: JoinedLeaveRow) => ({
          ...gateAttachment(r),
          profile: {
            full_name: r.profile_full_name,
            phone_e164: r.profile_phone_e164,
            role: r.profile_role,
          },
        })),
      });
    }

    if (scope === 'history') {
      requireManagerInCafe(ctx);
      const { rows } = ctx.role === 'owner'
        ? await historyLeaveForOwner(ctx.cafeId)
        : await historyLeaveForManager(ctx.cafeId);
      return NextResponse.json({
        requests: rows.map((r: JoinedLeaveRow) => ({
          ...gateAttachment(r),
          profile: {
            full_name: r.profile_full_name,
            phone_e164: r.profile_phone_e164,
            role: r.profile_role,
          },
        })),
      });
    }

    if (scope === 'all') {
      requireManagerInCafe(ctx);
      if (ctx.role !== 'owner') throw new AuthError('forbidden', 'Owner access required');
      const { rows } = await allLeave(ctx.cafeId);
      return NextResponse.json({
        requests: rows.map((r: JoinedLeaveRow) => ({
          ...gateAttachment(r),
          profile: {
            full_name: r.profile_full_name,
            phone_e164: r.profile_phone_e164,
            role: r.profile_role,
          },
        })),
      });
    }

    return NextResponse.json({ error: `Unknown scope "${scope}"` }, { status: 400 });
  } catch (e) {
    if (e instanceof ValidationError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    console.error('leave-requests GET error', e);
    return NextResponse.json({ error: 'Failed to load leave requests' }, { status: 500 });
  }
}

/**
 * POST /api/leave-requests
 * Body: { leave_type, start_date, end_date, reason?, attachment_url?, special_leave_type_id? }
 * Behaviour:
 *  - Computes days_requested server-side.
 *  - Checks for overlap against caller's existing pending/approved requests.
 *  - Checks the balance (own year plus carried days, annual and medical only) and stores counted_year and carried_days with the insert.
 *  - Special leave: needs an active type of this café and a supporting document; no balance is read or changed.
 *  - Initial status: staff -> pending_manager, manager -> pending_owner, owner -> approved.
 */
export async function POST(req: Request) {
  try {
    const ctx = await requireTenantUser();
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const leave_type = parseLeaveType(body.leave_type);
    const start_date = parseDate(body.start_date, 'start_date');
    const end_date = parseDate(body.end_date, 'end_date');
    const days = daysBetween(start_date, end_date);
    if (days <= 0) throw new ValidationError('end_date must be on or after start_date');

    const reason = leave_type === 'medical'
      ? (typeof body.reason === 'string' && body.reason.trim().length > 0 ? body.reason.trim() : null)
      : null;
    if (leave_type === 'medical' && !reason) throw new ValidationError('Reason required for medical leave');

    const attachment_url = body.attachment_url == null
      ? null
      : (typeof body.attachment_url === 'string' && body.attachment_url.length > 0 ? body.attachment_url : null);
    if (leave_type === 'medical' && !attachment_url) {
      throw new ValidationError('Medical certificate attachment required for medical leave');
    }

    if (leave_type === 'special' && !attachment_url) {
      throw new ValidationError('Supporting document required for special leave');
    }

    // Special leave must name one of this café's types; any other kind must not.
    let specialTypeId: string | null = null;
    if (leave_type === 'special') {
      if (!isUuid(body.special_leave_type_id)) throw new ValidationError('Choose a special leave type');
      specialTypeId = body.special_leave_type_id;
    } else if (body.special_leave_type_id != null) {
      throw new ValidationError('special_leave_type_id is only for special leave');
    }

    // Validate ANY supplied attachment (not just medical) is https, on our Blob
    // host, and inside this user's own path for the kind. Blocks SSRF, cross-user
    // blobs, and arbitrary external URLs before the value is ever stored.
    const attachmentKind = leave_type === 'special' ? 'special-leave-doc' : 'medical-cert';
    if (attachment_url && !isValidOwnAttachmentUrl(attachmentKind, attachment_url, ctx.cafeId, ctx.userId)) {
      throw new ValidationError('Invalid attachment URL');
    }

    const initialStatus =
      ctx.role === 'owner' ? 'approved' :
      ctx.role === 'manager' ? 'pending_owner' : 'pending_manager';

    // All checks run inside the transaction, in the fixed lock order (see leaveBalance.ts): the café row
    // (shared), then the caller's membership row (FOR UPDATE). That serializes concurrent submissions for the
    // same user (no overdraw, no double-spent carried days) and makes a café rule change wait for us.
    const { created, requesterName } = await withTenantTx(ctx, async (tx) => {
      const members = await lockLeaveWrite(tx, ctx.cafeId, [ctx.userId], { userId: ctx.userId, role: ctx.role });
      const member = members.get(ctx.userId);
      if (!member) throw new AuthError('unauthorized', 'Membership not found');

      // One clock reading, right after the locks. It must be Singapore time, not UTC — before 08:00 SGT the
      // UTC date is still yesterday, which would mis-flag same-day leave as retrospective.
      const today = todayInSingapore();
      const is_retrospective = start_date < today;

      // Date range, balance and carried days (annual and medical); special leave has no balance.
      const placement = await placeLeave(tx, {
        cafeId: ctx.cafeId, member, leaveType: leave_type, startDate: start_date, endDate: end_date, days, today,
      });

      // The type is looked up by id AND café inside the transaction, so another café's type
      // and a type that does not exist both come back empty; a retired type cannot be picked.
      let specialTypeName: string | null = null;
      if (specialTypeId !== null) {
        const type = await findSpecialLeaveType(tx, ctx.cafeId, specialTypeId);
        if (!type) throw new ValidationError('Unknown special leave type');
        if (!type.active) throw new ValidationError('This special leave type has been retired');
        specialTypeName = type.name;
      }

      // Overlap check — serialized by the FOR UPDATE lock.
      const { rows: overlap } = await tx.query<{
        start_date: string; end_date: string; leave_type: LeaveType; status: string;
      }>(
        `SELECT start_date, end_date, leave_type, status
           FROM leave_requests
          WHERE user_id = $1 AND cafe_id = $2
            AND status IN ('pending_manager','pending_owner','approved')
            AND start_date <= $3::date AND end_date >= $4::date
          LIMIT 1`,
        [ctx.userId, ctx.cafeId, end_date, start_date],
      );
      if (overlap.length > 0) {
        const o = overlap[0];
        throw new ValidationError(
          `Overlaps with existing ${o.leave_type} request (${o.status}) ${o.start_date} – ${o.end_date}.`,
        );
      }

      const insert = await tx.query<LeaveRow>(
        `INSERT INTO leave_requests
            (cafe_id, user_id, leave_type, start_date, end_date, days_requested,
             reason, attachment_url, is_retrospective, status,
             owner_action_by, owner_action_at, special_leave_type_id, counted_year, carried_days)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                  CASE WHEN $10 = 'approved' THEN $2::uuid ELSE NULL END,
                  CASE WHEN $10 = 'approved' THEN NOW() ELSE NULL END,
                  $11, $12, $13)
          RETURNING id, user_id, leave_type, start_date, end_date, days_requested,
                    reason, attachment_url, is_retrospective, status,
                    manager_action_by, manager_action_at, owner_action_by, owner_action_at,
                    created_at, updated_at, special_leave_type_id, counted_year, carried_days`,
        [ctx.cafeId, ctx.userId, leave_type, start_date, end_date, days, reason, attachment_url, is_retrospective, initialStatus, specialTypeId,
         placement.countedYear, placement.carriedDays],
      );
      return {
        created: { ...insert.rows[0], special_leave_type_name: specialTypeName },
        requesterName: member.fullName,
      };
    });

    if (created.status !== 'approved') {
      const cafeId = ctx.cafeId;
      after(async () => {
        try {
          await notifyLeaveSubmitted({
            cafeId,
            requesterName,
            leaveType: created.leave_type,
            startDate: created.start_date,
            endDate: created.end_date,
            days: created.days_requested,
          });
        } catch (err) {
          console.error('notifyLeaveSubmitted error:', err);
        }
      });
    }

    return NextResponse.json({ request: gateAttachment(created) }, { status: 201 });
  } catch (e) {
    if (e instanceof ValidationError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof AuthError) {
      const status = e.code === 'unauthorized' ? 401 : 403;
      return NextResponse.json({ error: e.message }, { status });
    }
    if (e instanceof LeaveUnavailableError) return NextResponse.json({ error: e.message }, { status: 503 });
    if (e instanceof ActorChangedError) return NextResponse.json({ error: e.message }, { status: 409 });
    console.error('leave-requests POST error', e);
    return NextResponse.json({ error: 'Failed to create leave request' }, { status: 500 });
  }
}
