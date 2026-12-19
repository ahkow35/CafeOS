/**
 * Every read and write of the leave balances (cafe_memberships.annual_leave_balance and
 * medical_leave_balance) goes through this file, so the rules about them live in one place.
 * The SQL here was moved out of the API routes unchanged.
 */
import { sql } from '@/lib/db';
import { todayInSingapore } from '@/lib/dateUtils';
import type { LeaveStatus } from '@/lib/workflows/leave';

/** Anything with a pg-style query method: a transaction client from withTenantTx. */
export interface BalanceClient {
  query<T extends Record<string, any> = Record<string, any>>( // eslint-disable-line @typescript-eslint/no-explicit-any -- same shape as the db.ts query helper
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

/** The kinds of leave a request can be. 'special' draws on no balance. */
export type LeaveType = 'annual' | 'medical' | 'special';

export interface LeaveRow {
  id: string;
  user_id: string;
  leave_type: LeaveType;
  special_leave_type_id: string | null;
  /** Name of the special leave type (also when it has since been retired); null for other kinds. */
  special_leave_type_name: string | null;
  start_date: string;
  end_date: string;
  days_requested: number;
  reason: string | null;
  attachment_url: string | null;
  is_retrospective: boolean;
  status: LeaveStatus;
  manager_action_by: string | null;
  manager_action_at: string | null;
  owner_action_by: string | null;
  owner_action_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface JoinedLeaveRow extends LeaveRow {
  profile_full_name: string;
  profile_phone_e164: string;
  profile_role: 'staff' | 'manager' | 'owner' | 'part_timer';
  profile_annual_balance: number;
  profile_medical_balance: number;
}

export interface MembershipBalanceRow {
  full_name: string;
  annual_leave_balance: number;
  medical_leave_balance: number;
}

/** Raised for a leave type this module does not know. It is never guessed to be medical. */
export class UnknownLeaveTypeError extends Error {
  constructor(leaveType: string) {
    super(`Unknown leave type "${leaveType}"`);
    this.name = 'UnknownLeaveTypeError';
  }
}

/** The column a leave type is paid from, or null for special leave, which has no balance. */
function balanceColumn(leaveType: string): 'annual_leave_balance' | 'medical_leave_balance' | null {
  switch (leaveType) {
    case 'annual': return 'annual_leave_balance';
    case 'medical': return 'medical_leave_balance';
    case 'special': return null;
    default: throw new UnknownLeaveTypeError(leaveType);
  }
}

/** Locks the caller's membership row (serialises concurrent submissions) and reads their balances. */
export async function lockMembershipForLeave(tx: BalanceClient, userId: string, cafeId: string) {
  return tx.query<MembershipBalanceRow>(
    `SELECT p.full_name, m.annual_leave_balance, m.medical_leave_balance
           FROM cafe_memberships m
           JOIN profiles p ON p.id = m.user_id
          WHERE m.user_id = $1 AND m.cafe_id = $2
          FOR UPDATE OF m`,
    [userId, cafeId],
  );
}

/** The balance a leave type draws on, from a row returned by lockMembershipForLeave; null for special leave. */
export function balanceFor(row: MembershipBalanceRow, leaveType: string): number | null {
  const col = balanceColumn(leaveType);
  return col === null ? null : row[col];
}

/** Takes days off the balance for a new request. Special leave has none, so it changes nothing. */
export async function debitLeave(tx: BalanceClient, leaveType: string, days: number, userId: string, cafeId: string) {
  const balanceCol = balanceColumn(leaveType);
  if (balanceCol === null) return;
  await tx.query(
    `UPDATE cafe_memberships SET ${balanceCol} = ${balanceCol} - $1
          WHERE user_id = $2 AND cafe_id = $3`,
    [days, userId, cafeId],
  );
}

/** Puts days back on the balance (rejected or deleted request). Special leave has none, so it changes nothing. */
export async function refundLeave(tx: BalanceClient, leaveType: string, days: number, userId: string, cafeId: string) {
  const balanceCol = balanceColumn(leaveType);
  if (balanceCol === null) return;
  await tx.query(
    `UPDATE cafe_memberships SET ${balanceCol} = ${balanceCol} + $1
          WHERE user_id = $2 AND cafe_id = $3`,
    [days, userId, cafeId],
  );
}

/** Puts days back when a request is deleted. Same statement as refundLeave, kept with its original whitespace. */
export async function refundDeletedLeave(tx: BalanceClient, leaveType: string, days: number, userId: string, cafeId: string) {
  const balanceCol = balanceColumn(leaveType);
  if (balanceCol === null) return;
  await tx.query(
    `UPDATE cafe_memberships SET ${balanceCol} = ${balanceCol} + $1
            WHERE user_id = $2 AND cafe_id = $3`,
    [days, userId, cafeId],
  );
}

export interface EmploymentUpdate {
  job_title?: string | null;
  annual_leave_balance?: number;
  medical_leave_balance?: number;
  medical_claim_balance?: number;
  hourly_rate?: number | null;
  employment_active?: boolean;
}

/** Owner edit: the one UPDATE that sets the leave balances together with the other employment fields. */
export async function setBalance(tx: BalanceClient, cafeId: string, userId: string, employmentUpdate: EmploymentUpdate) {
  await tx.query(
    `UPDATE cafe_memberships SET
            job_title             = CASE WHEN $1::boolean THEN $2 ELSE job_title END,
            annual_leave_balance  = COALESCE($3, annual_leave_balance),
            medical_leave_balance = COALESCE($4, medical_leave_balance),
            medical_claim_balance = COALESCE($8::numeric, medical_claim_balance),
            hourly_rate           = CASE WHEN $5::boolean THEN $6 ELSE hourly_rate END,
            employment_active     = COALESCE($7, employment_active)
           WHERE cafe_id = $9 AND user_id = $10`,
    [
      'job_title' in employmentUpdate,
      employmentUpdate.job_title ?? null,
      employmentUpdate.annual_leave_balance ?? null,
      employmentUpdate.medical_leave_balance ?? null,
      'hourly_rate' in employmentUpdate,
      employmentUpdate.hourly_rate ?? null,
      employmentUpdate.employment_active ?? null,
      employmentUpdate.medical_claim_balance === undefined ? null : employmentUpdate.medical_claim_balance.toFixed(2),
      cafeId,
      userId,
    ],
  );
}

/** Leave-list projections: each request joined to its requester's name, role and balances. */
export async function pendingLeaveForOwner(cafeId: string) {
  return sql<JoinedLeaveRow>`
            SELECT lr.id, lr.user_id, lr.leave_type, lr.start_date, lr.end_date,
                   lr.days_requested, lr.reason, lr.attachment_url, lr.is_retrospective,
                   lr.status, lr.manager_action_by, lr.manager_action_at,
                   lr.owner_action_by, lr.owner_action_at, lr.created_at, lr.updated_at,
                   lr.special_leave_type_id, slt.name AS special_leave_type_name,
                   p.full_name AS profile_full_name, p.phone_e164 AS profile_phone_e164,
                   m.role AS profile_role,
                   m.annual_leave_balance AS profile_annual_balance,
                   m.medical_leave_balance AS profile_medical_balance
              FROM leave_requests lr
              JOIN profiles p ON p.id = lr.user_id
              JOIN cafe_memberships m ON m.user_id = p.id AND m.cafe_id = lr.cafe_id
              LEFT JOIN special_leave_types slt ON slt.id = lr.special_leave_type_id AND slt.cafe_id = lr.cafe_id
             WHERE lr.status IN ('pending_manager','pending_owner')
               AND lr.cafe_id = ${cafeId}
             ORDER BY lr.created_at ASC
          `;
}

export async function pendingLeaveForManager(cafeId: string, userId: string) {
  return sql<JoinedLeaveRow>`
            SELECT lr.id, lr.user_id, lr.leave_type, lr.start_date, lr.end_date,
                   lr.days_requested, lr.reason, lr.attachment_url, lr.is_retrospective,
                   lr.status, lr.manager_action_by, lr.manager_action_at,
                   lr.owner_action_by, lr.owner_action_at, lr.created_at, lr.updated_at,
                   lr.special_leave_type_id, slt.name AS special_leave_type_name,
                   p.full_name AS profile_full_name, p.phone_e164 AS profile_phone_e164,
                   m.role AS profile_role,
                   m.annual_leave_balance AS profile_annual_balance,
                   m.medical_leave_balance AS profile_medical_balance
              FROM leave_requests lr
              JOIN profiles p ON p.id = lr.user_id
              JOIN cafe_memberships m ON m.user_id = p.id AND m.cafe_id = lr.cafe_id
              LEFT JOIN special_leave_types slt ON slt.id = lr.special_leave_type_id AND slt.cafe_id = lr.cafe_id
             WHERE lr.status = 'pending_manager'
               AND lr.cafe_id = ${cafeId}
               AND lr.user_id <> ${userId}
             ORDER BY lr.created_at ASC
          `;
}

export async function historyLeaveForOwner(cafeId: string) {
  return sql<JoinedLeaveRow>`
            SELECT lr.id, lr.user_id, lr.leave_type, lr.start_date, lr.end_date,
                   lr.days_requested, lr.reason, lr.attachment_url, lr.is_retrospective,
                   lr.status, lr.manager_action_by, lr.manager_action_at,
                   lr.owner_action_by, lr.owner_action_at, lr.created_at, lr.updated_at,
                   lr.special_leave_type_id, slt.name AS special_leave_type_name,
                   p.full_name AS profile_full_name, p.phone_e164 AS profile_phone_e164,
                   m.role AS profile_role,
                   m.annual_leave_balance AS profile_annual_balance,
                   m.medical_leave_balance AS profile_medical_balance
              FROM leave_requests lr
              JOIN profiles p ON p.id = lr.user_id
              JOIN cafe_memberships m ON m.user_id = p.id AND m.cafe_id = lr.cafe_id
              LEFT JOIN special_leave_types slt ON slt.id = lr.special_leave_type_id AND slt.cafe_id = lr.cafe_id
             WHERE lr.status IN ('approved','rejected')
               AND lr.cafe_id = ${cafeId}
             ORDER BY lr.created_at DESC
          `;
}

export async function historyLeaveForManager(cafeId: string) {
  return sql<JoinedLeaveRow>`
            SELECT lr.id, lr.user_id, lr.leave_type, lr.start_date, lr.end_date,
                   lr.days_requested, lr.reason, lr.attachment_url, lr.is_retrospective,
                   lr.status, lr.manager_action_by, lr.manager_action_at,
                   lr.owner_action_by, lr.owner_action_at, lr.created_at, lr.updated_at,
                   lr.special_leave_type_id, slt.name AS special_leave_type_name,
                   p.full_name AS profile_full_name, p.phone_e164 AS profile_phone_e164,
                   m.role AS profile_role,
                   m.annual_leave_balance AS profile_annual_balance,
                   m.medical_leave_balance AS profile_medical_balance
              FROM leave_requests lr
              JOIN profiles p ON p.id = lr.user_id
              JOIN cafe_memberships m ON m.user_id = p.id AND m.cafe_id = lr.cafe_id
              LEFT JOIN special_leave_types slt ON slt.id = lr.special_leave_type_id AND slt.cafe_id = lr.cafe_id
             WHERE lr.status IN ('approved','rejected')
               AND lr.cafe_id = ${cafeId}
               AND m.role IN ('staff','part_timer')
             ORDER BY lr.created_at DESC
          `;
}

export async function allLeave(cafeId: string) {
  return sql<JoinedLeaveRow>`
        SELECT lr.id, lr.user_id, lr.leave_type, lr.start_date, lr.end_date,
               lr.days_requested, lr.reason, lr.attachment_url, lr.is_retrospective,
               lr.status, lr.manager_action_by, lr.manager_action_at,
               lr.owner_action_by, lr.owner_action_at, lr.created_at, lr.updated_at,
               lr.special_leave_type_id, slt.name AS special_leave_type_name,
               p.full_name AS profile_full_name, p.phone_e164 AS profile_phone_e164,
               m.role AS profile_role,
               m.annual_leave_balance AS profile_annual_balance,
               m.medical_leave_balance AS profile_medical_balance
          FROM leave_requests lr
          JOIN profiles p ON p.id = lr.user_id
          JOIN cafe_memberships m ON m.user_id = p.id AND m.cafe_id = lr.cafe_id
          LEFT JOIN special_leave_types slt ON slt.id = lr.special_leave_type_id AND slt.cafe_id = lr.cafe_id
         WHERE lr.cafe_id = ${cafeId}
         ORDER BY lr.created_at DESC
      `;
}

/** Roster row for the owner's team list and the owner edit's final read. */
export interface MemberRosterRow {
  id: string;
  phone_e164: string;
  full_name: string;
  job_title: string | null;
  role: 'staff' | 'manager' | 'owner' | 'part_timer'; // per-cafe role from cafe_memberships
  annual_leave_balance: number;
  medical_leave_balance: number;
  medical_claim_balance: string;
  hourly_rate: string | null;
  is_active: boolean;
  email: string | null;
  created_at: string;
  /** Days of this person's special leave (pending or approved) that start in the current Singapore calendar year. */
  special_leave_days_this_year: number;
}

/** First and last day of the current calendar year in Singapore time. */
function currentYearBounds(): { start: string; end: string } {
  const year = todayInSingapore().slice(0, 4);
  return { start: `${year}-01-01`, end: `${year}-12-31` };
}

/** Owner's team list: every active member of the cafe, with balances. */
export async function listRosterWithBalances(cafeId: string) {
  const { start: yearStart, end: yearEnd } = currentYearBounds();
  return sql<MemberRosterRow>`
      SELECT p.id, p.phone_e164, p.full_name, m.job_title,
             m.role,
             m.annual_leave_balance, m.medical_leave_balance, m.medical_claim_balance, m.hourly_rate,
             (SELECT COALESCE(SUM(lr.days_requested), 0)::int
                FROM leave_requests lr
               WHERE lr.cafe_id = m.cafe_id AND lr.user_id = m.user_id
                 AND lr.leave_type = 'special'
                 AND lr.status IN ('pending_manager', 'pending_owner', 'approved')
                 AND lr.start_date BETWEEN ${yearStart}::date AND ${yearEnd}::date) AS special_leave_days_this_year,
             m.employment_active AS is_active, p.email, p.created_at
        FROM profiles p
        JOIN cafe_memberships m ON m.user_id = p.id
       WHERE m.cafe_id = ${cafeId}
         AND m.status  = 'active'
       ORDER BY p.full_name ASC
    `;
}

/** One active member of the cafe, merged identity + employment, after an owner edit. */
export async function readMemberWithBalances(cafeId: string, userId: string) {
  const { start: yearStart, end: yearEnd } = currentYearBounds();
  return sql<Omit<MemberRosterRow, 'role'> & { role: string }>`
      SELECT p.id, p.phone_e164, p.full_name,
             m.role, m.job_title,
             m.annual_leave_balance, m.medical_leave_balance, m.medical_claim_balance, m.hourly_rate,
             (SELECT COALESCE(SUM(lr.days_requested), 0)::int
                FROM leave_requests lr
               WHERE lr.cafe_id = m.cafe_id AND lr.user_id = m.user_id
                 AND lr.leave_type = 'special'
                 AND lr.status IN ('pending_manager', 'pending_owner', 'approved')
                 AND lr.start_date BETWEEN ${yearStart}::date AND ${yearEnd}::date) AS special_leave_days_this_year,
             m.employment_active AS is_active, p.email, p.created_at
        FROM profiles p
        JOIN cafe_memberships m ON m.user_id = p.id
       WHERE p.id = ${userId}
         AND m.cafe_id = ${cafeId}
         AND m.status  = 'active'
       LIMIT 1
    `;
}

export interface ProfileListRow {
  id: string;
  phone_e164: string;
  full_name: string;
  job_title: string | null;
  role: 'staff' | 'manager' | 'owner' | 'part_timer';
  annual_leave_balance: number;
  medical_leave_balance: number;
  hourly_rate: string | null;
  is_active: boolean;
  email: string | null;
  created_at: string;
}

/** Roster for the profiles endpoint. Owners also see inactive members. */
export async function listProfilesWithBalances(cafeId: string, includeInactive: boolean) {
  return includeInactive
    ? await sql<ProfileListRow>`
          SELECT p.id, p.phone_e164, p.full_name, m.job_title,
                 m.role,
                 m.annual_leave_balance, m.medical_leave_balance, m.hourly_rate,
                 m.employment_active AS is_active, p.email, p.created_at
            FROM profiles p
            JOIN cafe_memberships m ON m.user_id = p.id AND m.cafe_id = ${cafeId}
           ORDER BY p.full_name ASC
        `
    : await sql<ProfileListRow>`
          SELECT p.id, p.phone_e164, p.full_name, m.job_title,
                 m.role,
                 m.annual_leave_balance, m.medical_leave_balance, m.hourly_rate,
                 m.employment_active AS is_active, p.email, p.created_at
            FROM profiles p
            JOIN cafe_memberships m ON m.user_id = p.id AND m.cafe_id = ${cafeId}
           WHERE m.employment_active = TRUE AND m.status = 'active'
           ORDER BY p.full_name ASC
        `;
}
