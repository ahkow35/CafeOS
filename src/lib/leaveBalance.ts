/**
 * Every read and write of leave entitlement, balances and yearly records goes through this file, so the
 * rules about them live in one place (the pure rules are in src/lib/leaveRules.ts).
 *
 * The model: one record per person, year and kind (leave_years) holds the entitlement and the owner's adjustment.
 * Remaining is never stored: it is derived from the record and the person's pending and approved requests, so a
 * reject, cancel or delete needs no refund step. The old columns cafe_memberships.annual_leave_balance and
 * medical_leave_balance are frozen at the cut-over and are no longer read or written here.
 *
 * Lock order for every write, always: the cut-over check, then the café row (shared; exclusive for a rule change),
 * then every membership row the write needs (the acting user's and the target's) in id order, each once
 * (FOR UPDATE), then the request row. A write takes its "today" from ONE clock reading right after the locks.
 */
import { sql, query } from '@/lib/db';
import { todayInSingapore } from '@/lib/dateUtils';
import { ValidationError } from '@/lib/validators';
import type { LeaveStatus } from '@/lib/workflows/leave';
import {
  FIRST_LEAVE_YEAR, allowedLeaveRange, annualNotSetFor, carriedToUse, closedYearRefusal, emptyLedger, entitlementFor, entitlementNotOpenYet,
  figuresFor, ledgerKey, yearOf,
  type CafeRules, type Figures, type Ledger, type LeaveKind, type MemberTerms,
} from '@/lib/leaveRules';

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
  /** The leave year the request counts to (empty: a request made by the old code, which counts to 2026). */
  counted_year?: number | null;
  /** Days of the request taken from last year's carried days. */
  carried_days?: number;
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
}

/** Raised for a leave type this module does not know. It is never guessed to be medical. */
export class UnknownLeaveTypeError extends Error {
  constructor(leaveType: string) {
    super(`Unknown leave type "${leaveType}"`);
    this.name = 'UnknownLeaveTypeError';
  }
}

/** The balance kind a leave type draws on, or null for special leave, which has none. An unknown type throws. */
export function balanceKind(leaveType: string): LeaveKind | null {
  switch (leaveType) {
    case 'annual': return 'annual';
    case 'medical': return 'medical';
    case 'special': return null;
    default: throw new UnknownLeaveTypeError(leaveType);
  }
}

/** The leave balances are not usable yet: the cut-over record is missing, so a leave write is refused. → HTTP 503. */
export class LeaveUnavailableError extends Error {
  constructor() {
    super('Leave balances are being switched over to the new yearly records. Please try again in a few minutes.');
    this.name = 'LeaveUnavailableError';
  }
}

/** The acting user's role or access changed between the page loading and the write. → HTTP 409. */
export class ActorChangedError extends Error {
  constructor() {
    super('Your access changed while you were working. Reload the page and try again.');
    this.name = 'ActorChangedError';
  }
}

// ── locks ───────────────────────────────────────────────────────────────────────────────────────────────

/** A locked membership: the row plus the terms the entitlement rule needs. */
export interface LockedMember {
  membershipId: string;
  userId: string;
  fullName: string;
  /** Membership lifecycle status ('active' | 'pending' | 'suspended'). */
  status: string;
  employmentActive: boolean;
  terms: MemberTerms;
}

/** New code refuses leave writes until the cut-over record exists (it is created by the cut-over migration, or at the end of schema.sql on a fresh database). */
export async function assertCutover(tx: BalanceClient): Promise<void> {
  const { rows } = await tx.query(`SELECT 1 FROM leave_cutover LIMIT 1`);
  if (rows.length === 0) throw new LeaveUnavailableError();
}

/** Locks the café row and refuses when the café is not active: a suspension that committed while we waited for the lock must stop the write. */
async function lockCafeRow(tx: BalanceClient, cafeId: string, mode: 'SHARE' | 'UPDATE'): Promise<void> {
  const { rows } = await tx.query<{ status: string }>(`SELECT status FROM cafes WHERE id = $1 FOR ${mode}`, [cafeId]);
  if (rows[0]?.status !== 'active') throw new ActorChangedError();
}

/**
 * Starts a leave write: the cut-over check, the café row in shared mode (a rule change waits for us, and we wait
 * for it), then the membership rows of the given people in id order, once each. When `actor` is given, its row is
 * re-checked after the locks: still active, still enabled, still the role the request was authorised as.
 */
export async function lockLeaveWrite(
  tx: BalanceClient,
  cafeId: string,
  userIds: string[],
  actor?: { userId: string; role: string },
): Promise<Map<string, LockedMember>> {
  await assertCutover(tx);
  await lockCafeRow(tx, cafeId, 'SHARE');
  const ids = [...new Set(userIds)];
  const { rows } = await tx.query<MemberLockSql>(
    `SELECT m.id, m.user_id, p.full_name, m.status, m.employment_active, m.role,
            m.start_date::text AS start_date, m.annual_entitlement, m.medical_entitlement
       FROM cafe_memberships m
       JOIN profiles p ON p.id = m.user_id
      WHERE m.cafe_id = $1 AND m.user_id = ANY($2::uuid[])
      ORDER BY m.id
        FOR UPDATE OF m`,
    [cafeId, ids],
  );
  const locked = new Map<string, LockedMember>(rows.map((r) => [r.user_id, toLockedMember(r)]));
  if (actor) {
    const me = locked.get(actor.userId);
    if (!me || me.status !== 'active' || !me.employmentActive || me.terms.role !== actor.role) throw new ActorChangedError();
  }
  return locked;
}

interface MemberLockSql {
  id: string; user_id: string; full_name: string; status: string; employment_active: boolean; role: string;
  start_date: string | null; annual_entitlement: number | null; medical_entitlement: number | null;
}

function toLockedMember(r: MemberLockSql): LockedMember {
  return {
    membershipId: r.id,
    userId: r.user_id,
    fullName: r.full_name,
    status: r.status,
    employmentActive: r.employment_active,
    terms: { role: r.role, startDate: r.start_date, annualEntitlement: r.annual_entitlement, medicalEntitlement: r.medical_entitlement },
  };
}

interface RulesSql { default_annual_entitlement: number; default_medical_entitlement: number; carry_forward_months: number }

const toRules = (r: RulesSql): CafeRules => ({
  defaultAnnual: r.default_annual_entitlement, defaultMedical: r.default_medical_entitlement, carryMonths: r.carry_forward_months,
});

/** The café's leave rules as they are now; call after the café lock so a rule change cannot slip in. */
export async function readRules(tx: BalanceClient, cafeId: string): Promise<CafeRules> {
  const { rows } = await tx.query<RulesSql>(
    `SELECT default_annual_entitlement, default_medical_entitlement, carry_forward_months FROM cafes WHERE id = $1`,
    [cafeId],
  );
  return toRules(rows[0]);
}

// ── ledger ──────────────────────────────────────────────────────────────────────────────────────────────

interface YearRecordSql { kind: LeaveKind; year: number; entitlement: number; adjustment: number }
interface UsageSql { kind: LeaveKind; year: number; days: number; carried: number }

function buildLedger(records: YearRecordSql[], usage: UsageSql[]): Ledger {
  const ledger = emptyLedger();
  for (const r of records) ledger.records[ledgerKey(r.kind, r.year)] = { entitlement: r.entitlement, adjustment: r.adjustment };
  for (const u of usage) ledger.usage[ledgerKey(u.kind, u.year)] = { days: u.days, carried: u.carried };
  return ledger;
}

/** One person's stored records and active-request usage, by fresh statements (call after the locks, in a normal read-committed transaction). */
export async function readLedger(tx: BalanceClient, cafeId: string, userId: string): Promise<Ledger> {
  const records = await tx.query<YearRecordSql>(
    `SELECT kind, year, entitlement, adjustment FROM leave_years WHERE cafe_id = $1 AND user_id = $2`,
    [cafeId, userId],
  );
  const usage = await tx.query<UsageSql>(
    `SELECT lr.leave_type AS kind, COALESCE(lr.counted_year, 2026) AS year,
            SUM(lr.days_requested)::int AS days, SUM(lr.carried_days)::int AS carried
       FROM leave_requests lr
      WHERE lr.cafe_id = $1 AND lr.user_id = $2 AND lr.leave_type IN ('annual', 'medical')
        AND lr.status IN ('pending_manager', 'pending_owner', 'approved')
      GROUP BY 1, 2`,
    [cafeId, userId],
  );
  return buildLedger(records.rows, usage.rows);
}

const KINDS: LeaveKind[] = ['annual', 'medical'];

/** Creates any missing records for these years from the given terms and rules. Insert-if-absent: a clash never aborts the transaction. */
export async function ensureRecords(tx: BalanceClient, cafeId: string, userId: string, years: number[], terms: MemberTerms, rules: CafeRules) {
  for (const year of new Set(years)) {
    if (year < FIRST_LEAVE_YEAR) continue;
    for (const kind of KINDS) {
      await tx.query(
        `INSERT INTO leave_years (cafe_id, user_id, year, kind, entitlement) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (cafe_id, user_id, year, kind) DO NOTHING`,
        [cafeId, userId, year, kind, entitlementFor(kind, year, terms, rules)],
      );
    }
  }
}

/**
 * The current leave year and the two before it, which every change to a rule or a person's terms first writes down
 * with the values as they were. Two back, not one: a back-dated request may start in last year (the allowed range),
 * and it draws carried days from the year before that, so that year's record must not be left to be created later
 * from values that have changed since.
 */
export async function materialise(tx: BalanceClient, cafeId: string, userId: string, terms: MemberTerms, rules: CafeRules, today: string) {
  const year = yearOf(today);
  await ensureRecords(tx, cafeId, userId, [year - 2, year - 1, year], terms, rules);
}

// ── submit ──────────────────────────────────────────────────────────────────────────────────────────────

export interface Placement {
  /** The leave year the new request counts to: its start date's year. */
  countedYear: number;
  /** Days of it taken from last year's carried days. */
  carriedDays: number;
}

/**
 * Checks a new request against the date range and (annual, medical) the balance, and works out where its days come
 * from. Call after lockLeaveWrite, with that call's `today`. Throws ValidationError with a message for the person.
 */
export async function placeLeave(
  tx: BalanceClient,
  p: { cafeId: string; member: LockedMember; leaveType: string; startDate: string; endDate: string; days: number; today: string },
): Promise<Placement> {
  const kind = balanceKind(p.leaveType);
  const range = allowedLeaveRange(p.today);
  if (p.startDate < range.min || p.endDate > range.max) {
    throw new ValidationError(`Leave dates must fall between ${range.min} and ${range.max}`);
  }
  const countedYear = yearOf(p.startDate);
  if (kind === null) return { countedYear, carriedDays: 0 };
  const notOpen = entitlementNotOpenYet(p.startDate, p.today);
  if (notOpen && kind === 'medical') throw new ValidationError(notOpen); // medical days never carry

  const rules = await readRules(tx, p.cafeId);
  await ensureRecords(tx, p.cafeId, p.member.userId, [countedYear - 1, countedYear], p.member.terms, rules);
  const ledger = await readLedger(tx, p.cafeId, p.member.userId);
  const f = figuresFor(kind, p.startDate, ledger, p.member.terms, rules);
  const refusal = closedYearRefusal(p.startDate, p.today, p.days, f.carried);
  if (refusal) throw new ValidationError(refusal);
  // Until the year opens only the carried days count (checked above), whatever its own balance is.
  if (!notOpen && p.days > f.available) {
    throw new ValidationError(`Insufficient ${p.leaveType} leave balance. Requested ${p.days}, available ${Math.max(0, f.available)}.`);
  }
  return { countedYear, carriedDays: kind === 'annual' ? carriedToUse(p.days, f.carried) : 0 };
}

// ── owner changes ───────────────────────────────────────────────────────────────────────────────────────

/** Rewrites the stored entitlement of this person's existing records for one kind from `fromYear` on; never an earlier year. */
async function rewriteRecords(
  tx: BalanceClient, cafeId: string, userId: string, kind: LeaveKind, fromYear: number,
  termsAt: (year: number) => MemberTerms, rules: CafeRules,
) {
  const { rows } = await tx.query<{ year: number }>(
    `SELECT year FROM leave_years WHERE cafe_id = $1 AND user_id = $2 AND kind = $3 AND year >= $4 ORDER BY year`,
    [cafeId, userId, kind, fromYear],
  );
  for (const { year } of rows) {
    await tx.query(
      `UPDATE leave_years SET entitlement = $5 WHERE cafe_id = $1 AND user_id = $2 AND year = $3 AND kind = $4`,
      [cafeId, userId, year, kind, entitlementFor(kind, year, termsAt(year), rules)],
    );
  }
}

export interface TermsChange {
  role?: MemberTerms['role'];
  startDate?: string | null;
  annualEntitlement?: number | null;
  medicalEntitlement?: number | null;
}

/**
 * Changes a person's role, start date or entitlement overrides. First writes down the previous and current year
 * with the values as they were; then applies the change; then rewrites the current year's record and any later one
 * (never an earlier year). A role change keeps the current year's record as it is and rewrites later ones only.
 */
export async function changeMemberTerms(
  tx: BalanceClient,
  p: { cafeId: string; member: LockedMember; change: TermsChange; today: string },
) {
  const { cafeId, member, change, today } = p;
  const rules = await readRules(tx, cafeId);
  const old = member.terms;
  // A blank start date means "joined before 2026" and is reserved for memberships that existed at the cut-over.
  if (change.startDate === null && old.startDate !== null) {
    const { rows } = await tx.query<{ pre_cutover: boolean }>(
      `SELECT (NOT m.created_after_cutover AND m.created_at < c.cut_over_at) AS pre_cutover
         FROM cafe_memberships m, leave_cutover c WHERE m.cafe_id = $1 AND m.user_id = $2`,
      [cafeId, member.userId],
    );
    if (!rows[0]?.pre_cutover) throw new ValidationError('Start date cannot be cleared for someone who joined after leave tracking began');
  }
  await materialise(tx, cafeId, member.userId, old, rules, today);

  const next: MemberTerms = {
    role: change.role ?? old.role,
    startDate: change.startDate !== undefined ? change.startDate : old.startDate,
    annualEntitlement: change.annualEntitlement !== undefined ? change.annualEntitlement : old.annualEntitlement,
    medicalEntitlement: change.medicalEntitlement !== undefined ? change.medicalEntitlement : old.medicalEntitlement,
  };
  await tx.query(
    `UPDATE cafe_memberships SET role = $3, start_date = $4, annual_entitlement = $5, medical_entitlement = $6
      WHERE cafe_id = $1 AND user_id = $2`,
    [cafeId, member.userId, next.role, next.startDate, next.annualEntitlement, next.medicalEntitlement],
  );

  const year = yearOf(today);
  const roleChanged = next.role !== old.role;
  const termsChanged = next.startDate !== old.startDate || next.annualEntitlement !== old.annualEntitlement;
  const medicalChanged = next.startDate !== old.startDate || next.medicalEntitlement !== old.medicalEntitlement;
  // The current year keeps the role it was created with; later years use the new role.
  const termsAt = (y: number): MemberTerms => (y === year ? { ...next, role: old.role } : next);
  if (termsChanged) await rewriteRecords(tx, cafeId, member.userId, 'annual', year, termsAt, rules);
  else if (roleChanged) await rewriteRecords(tx, cafeId, member.userId, 'annual', year + 1, termsAt, rules);
  if (medicalChanged) await rewriteRecords(tx, cafeId, member.userId, 'medical', year, termsAt, rules);
  member.terms = next;
}

/**
 * Owner -/+: adds `change` days (negative to subtract) to the current year's adjustment and writes an audit row
 * in the same transaction. Remaining may go negative. Returns the leave year it applied to.
 */
export async function adjustBalance(
  tx: BalanceClient,
  p: { cafeId: string; member: LockedMember; kind: LeaveKind; change: number; today: string },
): Promise<number> {
  const rules = await readRules(tx, p.cafeId);
  await materialise(tx, p.cafeId, p.member.userId, p.member.terms, rules, p.today);
  const year = yearOf(p.today);
  await tx.query(
    `UPDATE leave_years SET adjustment = adjustment + $5 WHERE cafe_id = $1 AND user_id = $2 AND year = $3 AND kind = $4`,
    [p.cafeId, p.member.userId, year, p.kind, p.change],
  );
  await tx.query(
    `INSERT INTO audit_log (actor_id, impersonator_id, cafe_id, action, entity, entity_id, diff)
     VALUES (public.current_actor_id(), public.current_impersonator_id(), $1, 'adjust_leave', 'leave_year', $2,
             jsonb_build_object('user_id', $3::text, 'year', $4::int, 'kind', $5::text, 'change', $6::int))`,
    [p.cafeId, p.member.membershipId, p.member.userId, year, p.kind, p.change],
  );
  return year;
}

export interface RulesChange {
  defaultAnnual?: number;
  defaultMedical?: number;
  carryMonths?: number;
}

/**
 * Changes the café's leave rules. Takes the café row exclusively (submits, member creations and record creations
 * wait), locks every membership, writes down the previous and current year for everyone with the old rules,
 * writes the new rules, and rewrites the current and later records of the kinds whose default changed. All in the
 * caller's transaction: all or nothing. Carry-forward months only affect requests made afterwards.
 */
export async function changeCafeRules(
  tx: BalanceClient,
  cafeId: string,
  change: RulesChange,
  actor: { userId: string; role: string },
  /** "Today" (YYYY-MM-DD), or the clock to read it from: read only after the locks, which may have been waited for past midnight. */
  clock: string | (() => string) = todayInSingapore,
): Promise<CafeRules> {
  await assertCutover(tx);
  // NO KEY UPDATE, not UPDATE: it still excludes every leave write (they hold the café FOR SHARE), but lets a row that
  // merely references the café (a medical claim's foreign key) be inserted meanwhile, so a claim never deadlocks with it.
  const cafe = await tx.query<RulesSql & { status: string }>(
    `SELECT status, default_annual_entitlement, default_medical_entitlement, carry_forward_months FROM cafes WHERE id = $1 FOR NO KEY UPDATE`,
    [cafeId],
  );
  if (cafe.rows[0]?.status !== 'active') throw new ActorChangedError();
  const old = toRules(cafe.rows[0]);
  const { rows } = await tx.query<MemberLockSql>(
    `SELECT m.id, m.user_id, p.full_name, m.status, m.employment_active, m.role,
            m.start_date::text AS start_date, m.annual_entitlement, m.medical_entitlement
       FROM cafe_memberships m JOIN profiles p ON p.id = m.user_id
      WHERE m.cafe_id = $1 ORDER BY m.id FOR UPDATE OF m`,
    [cafeId],
  );
  const members = rows.map(toLockedMember);
  // The acting owner is re-checked after the locks: a second owner may have demoted or disabled them while we waited.
  const me = members.find((m) => m.userId === actor.userId);
  if (!me || me.status !== 'active' || !me.employmentActive || me.terms.role !== actor.role) throw new ActorChangedError();
  const today = typeof clock === 'function' ? clock() : clock; // one clock reading, right after the locks
  for (const m of members) await materialise(tx, cafeId, m.userId, m.terms, old, today);

  const next: CafeRules = {
    defaultAnnual: change.defaultAnnual ?? old.defaultAnnual,
    defaultMedical: change.defaultMedical ?? old.defaultMedical,
    carryMonths: change.carryMonths ?? old.carryMonths,
  };
  await tx.query(
    `UPDATE cafes SET default_annual_entitlement = $2, default_medical_entitlement = $3, carry_forward_months = $4 WHERE id = $1`,
    [cafeId, next.defaultAnnual, next.defaultMedical, next.carryMonths],
  );
  const year = yearOf(today);
  for (const m of members) {
    // A part-timer with no typed annual days follows no café default: whatever their records hold (days kept from an earlier full-time role) stays.
    const followsAnnualDefault = !(m.terms.role === 'part_timer' && m.terms.annualEntitlement === null);
    if (next.defaultAnnual !== old.defaultAnnual && followsAnnualDefault) await rewriteRecords(tx, cafeId, m.userId, 'annual', year, () => m.terms, next);
    if (next.defaultMedical !== old.defaultMedical) await rewriteRecords(tx, cafeId, m.userId, 'medical', year, () => m.terms, next);
  }
  return next;
}

/** Takes the café row in shared mode, for a write that creates a member (so a rule change waits for it and it waits for a rule change). */
export async function lockCafeShared(tx: BalanceClient, cafeId: string): Promise<void> {
  await assertCutover(tx);
  await lockCafeRow(tx, cafeId, 'SHARE');
}

/** Staff creation: the café row (shared) and the acting owner's membership row, whose role and access are re-checked after the locks. */
export async function lockMemberCreation(tx: BalanceClient, cafeId: string, actor: { userId: string; role: string }): Promise<void> {
  await lockLeaveWrite(tx, cafeId, [actor.userId], actor);
}

/** Owner edit: the one UPDATE that sets the non-leave employment fields. */
export interface EmploymentUpdate {
  job_title?: string | null;
  medical_claim_balance?: number;
  hourly_rate?: number | null;
  employment_active?: boolean;
}

export async function setEmployment(tx: BalanceClient, cafeId: string, userId: string, employmentUpdate: EmploymentUpdate) {
  await tx.query(
    `UPDATE cafe_memberships SET
            job_title             = CASE WHEN $1::boolean THEN $2 ELSE job_title END,
            medical_claim_balance = COALESCE($3::numeric, medical_claim_balance),
            hourly_rate           = CASE WHEN $4::boolean THEN $5 ELSE hourly_rate END,
            employment_active     = COALESCE($6, employment_active)
           WHERE cafe_id = $7 AND user_id = $8`,
    [
      'job_title' in employmentUpdate,
      employmentUpdate.job_title ?? null,
      employmentUpdate.medical_claim_balance === undefined ? null : employmentUpdate.medical_claim_balance.toFixed(2),
      'hourly_rate' in employmentUpdate,
      employmentUpdate.hourly_rate ?? null,
      employmentUpdate.employment_active ?? null,
      cafeId,
      userId,
    ],
  );
}

// ── screens: figures computed from one statement ────────────────────────────────────────────────────────

/** The raw inputs of the figures, as one SELECT fragment: one statement, so one consistent snapshot. */
const FIGURE_INPUTS = `
  m.role, m.start_date::text AS start_date,
  m.annual_entitlement AS annual_override, m.medical_entitlement AS medical_override,
  c.default_annual_entitlement, c.default_medical_entitlement, c.carry_forward_months,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', y.kind, 'year', y.year, 'entitlement', y.entitlement, 'adjustment', y.adjustment)), '[]'::jsonb)
     FROM leave_years y WHERE y.cafe_id = m.cafe_id AND y.user_id = m.user_id) AS year_records,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', u.leave_type, 'year', u.yr, 'days', u.days, 'carried', u.carried)), '[]'::jsonb)
     FROM (SELECT lr.leave_type, COALESCE(lr.counted_year, 2026) AS yr,
                  SUM(lr.days_requested)::int AS days, SUM(lr.carried_days)::int AS carried
             FROM leave_requests lr
            WHERE lr.cafe_id = m.cafe_id AND lr.user_id = m.user_id AND lr.leave_type IN ('annual', 'medical')
              AND lr.status IN ('pending_manager', 'pending_owner', 'approved')
            GROUP BY 1, 2) u) AS usage`;

interface FigureInputsSql {
  role: string; start_date: string | null; annual_override: number | null; medical_override: number | null;
  default_annual_entitlement: number; default_medical_entitlement: number; carry_forward_months: number;
  year_records: YearRecordSql[]; usage: UsageSql[];
}

function inputsOf(r: FigureInputsSql) {
  return {
    terms: { role: r.role, startDate: r.start_date, annualEntitlement: r.annual_override, medicalEntitlement: r.medical_override } as MemberTerms,
    rules: toRules(r),
    ledger: buildLedger(r.year_records, r.usage),
  };
}

/** What a person's leave looks like on a given date: the numbers the staff list and the apply form show. */
export interface LeaveSummary {
  /** The date the figures are for (today for the staff list). */
  date: string;
  year: number;
  annual: Figures;
  medical: Figures;
  annualNotSet: boolean;
  carryMonths: number;
}

function summaryFor(inputs: ReturnType<typeof inputsOf>, date: string): LeaveSummary {
  const { terms, rules, ledger } = inputs;
  const annual = figuresFor('annual', date, ledger, terms, rules);
  return {
    date,
    year: yearOf(date),
    annual,
    medical: figuresFor('medical', date, ledger, terms, rules),
    annualNotSet: annualNotSetFor(terms, annual),
    carryMonths: rules.carryMonths,
  };
}

/** One member's leave summary for a date (their own screens). undefined when they are not a member of the café. */
export async function readOwnSummary(cafeId: string, userId: string, date: string, today = todayInSingapore()) {
  const { rows } = await query<FigureInputsSql>(
    `SELECT ${FIGURE_INPUTS} FROM cafe_memberships m JOIN cafes c ON c.id = m.cafe_id WHERE m.cafe_id = $1 AND m.user_id = $2`,
    [cafeId, userId],
  );
  if (rows.length === 0) return undefined;
  return { summary: summaryFor(inputsOf(rows[0]), date), range: allowedLeaveRange(today), today };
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
                   m.role AS profile_role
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
                   m.role AS profile_role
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
                   m.role AS profile_role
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
                   m.role AS profile_role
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
               m.role AS profile_role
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
  medical_claim_balance: string;
  hourly_rate: string | null;
  is_active: boolean;
  email: string | null;
  created_at: string;
  /** Days of this person's special leave (pending or approved) that start in the current Singapore calendar year. */
  special_leave_days_this_year: number;
  /** Start date (YYYY-MM-DD) or null = joined before 2026. */
  start_date: string | null;
  /** The person's typed entitlements; null = use the café default. */
  annual_entitlement: number | null;
  medical_entitlement: number | null;
  /** The café default these overrides fall back to. */
  default_annual_entitlement: number;
  default_medical_entitlement: number;
  /** Figures for today. */
  leave: LeaveSummary;
}

interface MemberRosterSql extends FigureInputsSql {
  id: string; phone_e164: string; full_name: string; job_title: string | null;
  medical_claim_balance: string; hourly_rate: string | null; is_active: boolean; email: string | null; created_at: string;
  special_leave_days_this_year: number;
}

function toRosterRow(r: MemberRosterSql, today: string): MemberRosterRow {
  return {
    id: r.id, phone_e164: r.phone_e164, full_name: r.full_name, job_title: r.job_title,
    role: r.role as MemberRosterRow['role'],
    medical_claim_balance: r.medical_claim_balance, hourly_rate: r.hourly_rate, is_active: r.is_active,
    email: r.email, created_at: r.created_at, special_leave_days_this_year: r.special_leave_days_this_year,
    start_date: r.start_date, annual_entitlement: r.annual_override, medical_entitlement: r.medical_override,
    default_annual_entitlement: r.default_annual_entitlement, default_medical_entitlement: r.default_medical_entitlement,
    leave: summaryFor(inputsOf(r), today),
  };
}

const ROSTER_SELECT = (specialFrom: string, specialTo: string) => `
      SELECT p.id, p.phone_e164, p.full_name, m.job_title, m.medical_claim_balance, m.hourly_rate,
             (SELECT COALESCE(SUM(lr.days_requested), 0)::int
                FROM leave_requests lr
               WHERE lr.cafe_id = m.cafe_id AND lr.user_id = m.user_id
                 AND lr.leave_type = 'special'
                 AND lr.status IN ('pending_manager', 'pending_owner', 'approved')
                 AND lr.start_date BETWEEN '${specialFrom}'::date AND '${specialTo}'::date) AS special_leave_days_this_year,
             m.employment_active AS is_active, p.email, p.created_at::text AS created_at,
             ${FIGURE_INPUTS}
        FROM profiles p
        JOIN cafe_memberships m ON m.user_id = p.id
        JOIN cafes c ON c.id = m.cafe_id`;

/** Owner's team list: every active member of the cafe, with leave figures for today. */
export async function listRosterWithBalances(cafeId: string, today = todayInSingapore()) {
  const year = today.slice(0, 4);
  const { rows } = await query<MemberRosterSql>(
    `${ROSTER_SELECT(`${year}-01-01`, `${year}-12-31`)}
       WHERE m.cafe_id = $1 AND m.status = 'active'
       ORDER BY p.full_name ASC`,
    [cafeId],
  );
  return rows.map((r) => toRosterRow(r, today));
}

/** One active member of the cafe, merged identity + employment, after an owner edit. */
export async function readMemberWithBalances(cafeId: string, userId: string, today = todayInSingapore()) {
  const year = today.slice(0, 4);
  const { rows } = await query<MemberRosterSql>(
    `${ROSTER_SELECT(`${year}-01-01`, `${year}-12-31`)}
       WHERE p.id = $1 AND m.cafe_id = $2 AND m.status = 'active'
       LIMIT 1`,
    [userId, cafeId],
  );
  return rows.map((r) => toRosterRow(r, today));
}

export interface ProfileListRow {
  id: string;
  phone_e164: string;
  full_name: string;
  job_title: string | null;
  role: 'staff' | 'manager' | 'owner' | 'part_timer';
  /** Remaining annual / medical leave in the current year (own year only, as the old balances were). */
  annual_leave_balance: number;
  medical_leave_balance: number;
  hourly_rate: string | null;
  is_active: boolean;
  email: string | null;
  created_at: string;
}

/** Roster for the profiles endpoint. Owners also see inactive members. */
export async function listProfilesWithBalances(cafeId: string, includeInactive: boolean, today = todayInSingapore()) {
  const { rows } = await query<FigureInputsSql & {
    id: string; phone_e164: string; full_name: string; job_title: string | null; hourly_rate: string | null;
    is_active: boolean; email: string | null; created_at: string;
  }>(
    `SELECT p.id, p.phone_e164, p.full_name, m.job_title, m.hourly_rate,
            m.employment_active AS is_active, p.email, p.created_at::text AS created_at,
            ${FIGURE_INPUTS}
       FROM profiles p
       JOIN cafe_memberships m ON m.user_id = p.id AND m.cafe_id = $1
       JOIN cafes c ON c.id = m.cafe_id
      ${includeInactive ? '' : `WHERE m.employment_active = TRUE AND m.status = 'active'`}
      ORDER BY p.full_name ASC`,
    [cafeId],
  );
  return rows.map((r): ProfileListRow => {
    const s = summaryFor(inputsOf(r), today);
    return {
      id: r.id, phone_e164: r.phone_e164, full_name: r.full_name, job_title: r.job_title,
      role: r.role as ProfileListRow['role'],
      annual_leave_balance: s.annual.remaining, medical_leave_balance: s.medical.remaining,
      hourly_rate: r.hourly_rate, is_active: r.is_active, email: r.email, created_at: r.created_at,
    };
  });
}
