/**
 * The leave rules as pure functions: no database, no clock. Every caller passes in the data it read and
 * the date it means by "today", so the same function decides what a screen shows and what a write checks.
 * The one other copy of the entitlement rule is public.leave_entitlement() in db/schema.sql (used by the
 * cut-over migration); tests/db/leave-entitlement-rule.test.ts checks the two agree.
 *
 * Words used here: a "leave year" is a calendar year in Singapore time. A request "counts to" the year of its
 * start date. "Taken in a year" is the days of pending or approved requests counting to it.
 */
import { ValidationError } from '@/lib/validators';

/** No leave year before this exists. */
export const FIRST_LEAVE_YEAR = 2026;
export const ENTITLEMENT_MAX = 365;
export const CARRY_MONTHS_MAX = 12;
/** One owner -/+ click or manifest entry may move a balance by at most this many days. */
export const ADJUSTMENT_MAX = 365;

export type LeaveKind = 'annual' | 'medical';

export interface MemberTerms {
  role: string;
  /** YYYY-MM-DD, or null = joined before 2026 (never pro-rated). */
  startDate: string | null;
  /** null = use the café default (for a part-timer's annual leave: "Not set"). */
  annualEntitlement: number | null;
  medicalEntitlement: number | null;
}

export interface CafeRules {
  defaultAnnual: number;
  defaultMedical: number;
  /** 0 = no carry-forward. */
  carryMonths: number;
}

export interface YearRecord {
  entitlement: number;
  adjustment: number;
}

/** Days of the active requests of one kind that count to one year, and how many of them were taken from carried days. */
export interface Usage {
  days: number;
  carried: number;
}

/** Everything stored about one person's leave, keyed by ledgerKey(kind, year). */
export interface Ledger {
  records: Record<string, YearRecord>;
  usage: Record<string, Usage>;
}

export const ledgerKey = (kind: LeaveKind, year: number): string => `${kind}:${year}`;

export function emptyLedger(): Ledger {
  return { records: {}, usage: {} };
}

export const yearOf = (isoDate: string): number => Number(isoDate.slice(0, 4));

/** Full months a mid-year joiner is entitled to: from the joining month if they join on the 1st, else from the next month. */
export function proRatedMonths(startDate: string): number {
  const month = Number(startDate.slice(5, 7));
  const day = Number(startDate.slice(8, 10));
  return day === 1 ? 13 - month : 12 - month;
}

/** Café default x months / 12, rounded half up to a whole day. */
export function proRate(defaultDays: number, startDate: string): number {
  return Math.floor((defaultDays * proRatedMonths(startDate) + 6) / 12);
}

/**
 * Entitlement for one kind in one year, from the person's terms and the café's rules as they are now.
 * 0 before the start year; a typed override is used as typed; medical is never pro-rated; a part-timer with no
 * annual override has none ("Not set"); a full-timer on the café default is pro-rated in the joining year.
 */
export function entitlementFor(kind: LeaveKind, year: number, terms: MemberTerms, rules: CafeRules): number {
  const start = terms.startDate;
  if (start !== null && yearOf(start) > year) return 0;
  const override = kind === 'annual' ? terms.annualEntitlement : terms.medicalEntitlement;
  if (override !== null) return override;
  if (kind === 'medical') return rules.defaultMedical;
  if (terms.role === 'part_timer') return 0;
  if (start !== null && yearOf(start) === year) return proRate(rules.defaultAnnual, start);
  return rules.defaultAnnual;
}

/** True when a part-timer has no annual entitlement typed yet (shown as "Not set"). */
export function annualNotSet(terms: MemberTerms): boolean {
  return terms.role === 'part_timer' && terms.annualEntitlement === null;
}

/** True when a part-timer has no annual entitlement typed AND nothing usable (no stored days, adjustment, carried days or taken days): shown as "Not set". */
export function annualNotSetFor(terms: MemberTerms, annual: { entitlement: number; adjustment: number; taken: number; remaining: number; carried: number }): boolean {
  return annualNotSet(terms) && annual.entitlement === 0 && annual.adjustment === 0 && annual.taken === 0 && annual.remaining === 0 && annual.carried === 0;
}

/** The record for a year: the stored one, or what it would be created as (nothing has changed since the year began). */
export function recordFor(kind: LeaveKind, year: number, ledger: Ledger, terms: MemberTerms, rules: CafeRules): YearRecord {
  return ledger.records[ledgerKey(kind, year)] ?? { entitlement: entitlementFor(kind, year, terms, rules), adjustment: 0 };
}

const usageOf = (kind: LeaveKind, year: number, ledger: Ledger): Usage => ledger.usage[ledgerKey(kind, year)] ?? { days: 0, carried: 0 };

/** Days taken in a year from its own entitlement: its active requests, minus the days they took from last year's carried days. */
export function ownDaysTaken(kind: LeaveKind, year: number, ledger: Ledger): number {
  const u = usageOf(kind, year, ledger);
  return u.days - u.carried;
}

/**
 * Remaining in a year: entitlement + adjustment - own days taken - the carried days next year's requests have
 * already drawn from this year. Can be negative.
 */
export function remainingIn(kind: LeaveKind, year: number, ledger: Ledger, terms: MemberTerms, rules: CafeRules): number {
  const rec = recordFor(kind, year, ledger, terms, rules);
  return rec.entitlement + rec.adjustment - ownDaysTaken(kind, year, ledger) - usageOf(kind, year + 1, ledger).carried;
}

/** Last day (YYYY-MM-DD) of month `months` of `year`: the last day carried days can be used. null when carry-forward is off. */
export function cutoffDate(year: number, months: number): string | null {
  if (months <= 0) return null;
  const last = new Date(Date.UTC(year, months, 0)).getUTCDate();
  return `${year}-${String(months).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
}

/**
 * Carried days a request starting on `startDate` could draw from the previous year: the previous year's Remaining
 * (never negative), only while carry-forward is on, the previous year exists, and the start is on or before the cutoff.
 * Annual leave only. Because the previous year's Remaining already subtracts what this year has drawn, a day is never spent twice.
 */
export function carriedAvailable(startDate: string, ledger: Ledger, terms: MemberTerms, rules: CafeRules): number {
  const year = yearOf(startDate);
  const cutoff = cutoffDate(year, rules.carryMonths);
  if (cutoff === null || year - 1 < FIRST_LEAVE_YEAR || startDate > cutoff) return 0;
  return Math.max(0, remainingIn('annual', year - 1, ledger, terms, rules));
}

export interface Figures {
  year: number;
  entitlement: number;
  adjustment: number;
  /** Days taken from this year's own entitlement. */
  taken: number;
  /** This year's own Remaining (can be negative). */
  remaining: number;
  /** Carried days usable by a request starting on the given date (annual only; 0 for medical). */
  carried: number;
  /** Last day those carried days can be used, or null when carry-forward is off. */
  carriedExpiresOn: string | null;
  /** What a request starting on the given date can draw on: own Remaining plus carried. */
  available: number;
}

/** The figures a person sees (and the server checks) for a request starting on `startDate`. */
export function figuresFor(kind: LeaveKind, startDate: string, ledger: Ledger, terms: MemberTerms, rules: CafeRules): Figures {
  const year = yearOf(startDate);
  const rec = recordFor(kind, year, ledger, terms, rules);
  const remaining = remainingIn(kind, year, ledger, terms, rules);
  const carried = kind === 'annual' ? carriedAvailable(startDate, ledger, terms, rules) : 0;
  return {
    year,
    entitlement: rec.entitlement,
    adjustment: rec.adjustment,
    taken: ownDaysTaken(kind, year, ledger),
    remaining,
    carried,
    carriedExpiresOn: kind === 'annual' ? cutoffDate(year, rules.carryMonths) : null,
    available: remaining + carried,
  };
}

/** What a new request of `days` takes from carried days: carried days are used first. */
export function carriedToUse(days: number, carriedAvail: number): number {
  return Math.min(days, carriedAvail);
}

/**
 * Annual and medical leave starting in a later year than today draws on that year's entitlement, which opens only on
 * its 1 January (Nyan, 2026-12-20); until then annual leave can use only carried days
 * (closedYearRefusal). Returns the message for the person, or null when the start date's year is open.
 * Special Leave has no entitlement and is not limited by this.
 */
export function entitlementNotOpenYet(startDate: string, today: string): string | null {
  const year = yearOf(startDate);
  return year > yearOf(today) ? `${year} leave entitlement opens on 1 January ${year}.` : null;
}

/**
 * Annual leave for a year that is not open yet can use only the days carried from the year before (Nyan, 2026-12-23).
 * Returns why a request of `days` is refused, or null when the carried days cover it (or the year is open).
 */
export function closedYearRefusal(startDate: string, today: string, days: number, carried: number): string | null {
  const notOpen = entitlementNotOpenYet(startDate, today);
  if (!notOpen || (carried > 0 && days <= carried)) return null;
  if (carried <= 0) return notOpen;
  const year = yearOf(startDate);
  return `Only ${carried} day${carried === 1 ? '' : 's'} carried from ${year - 1} can be used before 1 January ${year}. Requested ${days}.`;
}

/** The dates a new request may use: from 1 January of last year (back-dating) to 31 December of next year, never before 2026. */
export function allowedLeaveRange(today: string): { min: string; max: string } {
  const year = yearOf(today);
  return { min: `${Math.max(FIRST_LEAVE_YEAR, year - 1)}-01-01`, max: `${year + 1}-12-31` };
}

// ── input parsing (owner screens and the API share these) ───────────────────────────────────────────────

function wholeNumber(input: unknown, label: string): number {
  const n = typeof input === 'number' ? input : typeof input === 'string' && input.trim() !== '' ? Number(input) : NaN;
  if (!Number.isInteger(n)) throw new ValidationError(`${label} must be a whole number`);
  return n;
}

/** A yearly entitlement: a whole number of days, 0 to 365. */
export function parseEntitlement(input: unknown, label: string): number {
  const n = wholeNumber(input, label);
  if (n < 0 || n > ENTITLEMENT_MAX) throw new ValidationError(`${label} must be between 0 and ${ENTITLEMENT_MAX} days`);
  return n;
}

/** A person's entitlement override: a number, or null/'' to clear it back to the café default. */
export function parseEntitlementOverride(input: unknown, label: string): number | null {
  if (input === null || input === '') return null;
  return parseEntitlement(input, label);
}

/** Carry-forward period in whole months, 0 (off) to 12. */
export function parseCarryMonths(input: unknown): number {
  const n = wholeNumber(input, 'Carry-forward months');
  if (n < 0 || n > CARRY_MONTHS_MAX) throw new ValidationError(`Carry-forward months must be between 0 and ${CARRY_MONTHS_MAX}`);
  return n;
}

/** True for a YYYY-MM-DD string that is a real calendar day (never one JavaScript would roll over, like 2026-02-30). */
export function isRealDate(input: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) return false;
  const d = new Date(`${input}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === input;
}

/** A start date (YYYY-MM-DD, a real calendar day, 2000 to 2100), or null/'' to clear it. */
export function parseStartDate(input: unknown): string | null {
  if (input === null || input === '') return null;
  if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input)) throw new ValidationError('Start date must be YYYY-MM-DD');
  if (!isRealDate(input)) throw new ValidationError('Start date is not a real date');
  if (input < '2000-01-01' || input > '2100-12-31') throw new ValidationError('Start date must be between 2000 and 2100');
  return input;
}

/** An owner -/+ change: a non-zero whole number of days, at most 365 either way. */
export function parseAdjustment(input: unknown, label: string): number {
  const n = wholeNumber(input, label);
  if (n === 0) throw new ValidationError(`${label} must not be 0`);
  if (Math.abs(n) > ADJUSTMENT_MAX) throw new ValidationError(`${label} must be between -${ADJUSTMENT_MAX} and ${ADJUSTMENT_MAX} days`);
  return n;
}
