/**
 * The leave rules, one phrase per rule from the plan (tasks/todo.md, PR C "Definitions") and the design's worked
 * examples (tasks/2026-12-18-leave-entitlement-design.md). Pure functions with an injected date: no database, no clock.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  entitlementFor, proRate, proRatedMonths, remainingIn, carriedAvailable, cutoffDate, figuresFor, carriedToUse,
  allowedLeaveRange, annualNotSet, closedYearRefusal, entitlementNotOpenYet, emptyLedger, ledgerKey, parseEntitlement, parseEntitlementOverride,
  parseCarryMonths, parseStartDate, parseAdjustment, isRealDate, annualNotSetFor,
  type CafeRules, type Ledger, type MemberTerms,
} from '../src/lib/leaveRules';

const RULES: CafeRules = { defaultAnnual: 14, defaultMedical: 14, carryMonths: 3 };
const staff = (over: Partial<MemberTerms> = {}): MemberTerms => ({ role: 'staff', startDate: null, annualEntitlement: null, medicalEntitlement: null, ...over });

function ledger(parts: { records?: [string, number, number, number][]; usage?: [string, number, number, number][] }): Ledger {
  const l = emptyLedger();
  for (const [kind, year, entitlement, adjustment] of parts.records ?? []) l.records[ledgerKey(kind as 'annual', year)] = { entitlement, adjustment };
  for (const [kind, year, days, carried] of parts.usage ?? []) l.usage[ledgerKey(kind as 'annual', year)] = { days, carried };
  return l;
}

describe('entitlement', () => {
  test('café default is 14 annual and 14 medical, editable per person', () => {
    assert.equal(entitlementFor('annual', 2026, staff(), RULES), 14);
    assert.equal(entitlementFor('medical', 2026, staff(), RULES), 14);
    assert.equal(entitlementFor('annual', 2026, staff({ annualEntitlement: 18 }), RULES), 18);
    assert.equal(entitlementFor('medical', 2026, staff({ medicalEntitlement: 10 }), RULES), 10);
  });

  test('an explicit 0 is a value; only clearing (null) means use the café default', () => {
    assert.equal(entitlementFor('annual', 2026, staff({ annualEntitlement: 0 }), RULES), 0);
    assert.equal(entitlementFor('annual', 2026, staff({ annualEntitlement: null }), RULES), 14);
  });

  test('full-timers are pro-rated in the joining year: from the joining month on the 1st, else from the next month, half up', () => {
    assert.equal(proRatedMonths('2026-01-01'), 12);
    assert.equal(proRatedMonths('2026-07-01'), 6);
    assert.equal(proRatedMonths('2026-07-02'), 5);
    assert.equal(proRatedMonths('2026-12-31'), 0);
    assert.equal(proRate(14, '2026-01-01'), 14);
    assert.equal(proRate(14, '2026-07-01'), 7);
    assert.equal(proRate(14, '2026-03-15'), 11); // 9 months = 10.5, rounds up
    assert.equal(proRate(14, '2026-03-01'), 12); // 10 months = 11.67
    assert.equal(proRate(14, '2026-07-15'), 6); // 5 months = 5.83
    assert.equal(proRate(14, '2026-12-20'), 0);
    assert.equal(entitlementFor('annual', 2026, staff({ startDate: '2026-03-15' }), RULES), 11);
    assert.equal(entitlementFor('annual', 2026, staff({ role: 'manager', startDate: '2026-07-01' }), RULES), 7);
    assert.equal(entitlementFor('annual', 2026, staff({ role: 'owner', startDate: '2026-07-01' }), RULES), 7);
  });

  test('the next 1 January the full entitlement applies; an empty start date is never pro-rated', () => {
    assert.equal(entitlementFor('annual', 2027, staff({ startDate: '2026-03-15' }), RULES), 14);
    assert.equal(entitlementFor('annual', 2026, staff({ startDate: null }), RULES), 14);
    assert.equal(entitlementFor('annual', 2026, staff({ startDate: '2019-05-05' }), RULES), 14);
  });

  test("a person's own typed entitlement is used as typed, without pro-rating", () => {
    assert.equal(entitlementFor('annual', 2026, staff({ startDate: '2026-07-15', annualEntitlement: 20 }), RULES), 20);
  });

  test('part-timers have no annual default ("Not set", 0 days) until the owner types one', () => {
    const pt = staff({ role: 'part_timer' });
    assert.equal(entitlementFor('annual', 2026, pt, RULES), 0);
    assert.equal(annualNotSet(pt), true);
    assert.equal(annualNotSet({ ...pt, annualEntitlement: 0 }), false); // explicit 0 is a value
    assert.equal(annualNotSet(staff()), false);
    assert.equal(entitlementFor('annual', 2026, { ...pt, annualEntitlement: 5, startDate: '2026-07-15' }, RULES), 5);
  });

  test('medical is always the full default (or override): never pro-rated, also for part-timers and mid-year joiners', () => {
    assert.equal(entitlementFor('medical', 2026, staff({ startDate: '2026-12-15' }), RULES), 14);
    assert.equal(entitlementFor('medical', 2026, staff({ role: 'part_timer' }), RULES), 14);
  });

  test('0 for a year before the start date (not yet employed), both kinds, even with an override', () => {
    const t = staff({ startDate: '2027-02-01', annualEntitlement: 20 });
    assert.equal(entitlementFor('annual', 2026, t, RULES), 0);
    assert.equal(entitlementFor('medical', 2026, t, RULES), 0);
    assert.equal(entitlementFor('annual', 2027, t, RULES), 20);
  });
});

describe('cutoff and carry-forward', () => {
  test('cutoff is the last day of month N of the next year (3 months: unused 2026 leave usable until 31 March 2027)', () => {
    assert.equal(cutoffDate(2027, 3), '2027-03-31');
    assert.equal(cutoffDate(2027, 2), '2027-02-28');
    assert.equal(cutoffDate(2028, 2), '2028-02-29');
    assert.equal(cutoffDate(2027, 12), '2027-12-31');
    assert.equal(cutoffDate(2027, 0), null);
  });

  test('unused days carry for leave starting on or before the cutoff, and are forfeited after it', () => {
    const l = ledger({ usage: [['annual', 2026, 9, 0]] }); // 14 - 9 = 5 unused
    assert.equal(remainingIn('annual', 2026, l, staff(), RULES), 5);
    assert.equal(carriedAvailable('2027-03-31', l, staff(), RULES), 5);
    assert.equal(carriedAvailable('2027-04-01', l, staff(), RULES), 0);
    assert.equal(carriedAvailable('2027-01-01', l, staff(), { ...RULES, carryMonths: 0 }), 0); // 0 = off
  });

  test('carry applies to annual leave only; medical never carries', () => {
    const l = ledger({ usage: [['medical', 2026, 2, 0]] });
    assert.equal(figuresFor('medical', '2027-01-10', l, staff(), RULES).carried, 0);
    assert.equal(figuresFor('medical', '2027-01-10', l, staff(), RULES).available, 14);
  });

  test('a negative remaining at year end carries as zero: nothing over-taken is owed into the new year', () => {
    const l = ledger({ usage: [['annual', 2026, 16, 0]] }); // 14 - 16 = -2
    assert.equal(remainingIn('annual', 2026, l, staff(), RULES), -2);
    assert.equal(carriedAvailable('2027-02-01', l, staff(), RULES), 0);
    assert.equal(figuresFor('annual', '2027-02-01', l, staff(), RULES).available, 14);
  });

  test('carried days are used first, before the new year entitlement', () => {
    assert.equal(carriedToUse(4, 5), 4);
    assert.equal(carriedToUse(7, 5), 5);
    assert.equal(carriedToUse(3, 0), 0);
  });

  test('a day is never spent twice: carried days already drawn by this year lower last year Remaining', () => {
    // 2026: 14 entitlement, 9 taken => 5 unused. A 2027 request has already drawn 3 of them.
    const l = ledger({ usage: [['annual', 2026, 9, 0], ['annual', 2027, 3, 3]] });
    assert.equal(remainingIn('annual', 2026, l, staff(), RULES), 2);
    assert.equal(carriedAvailable('2027-02-01', l, staff(), RULES), 2);
    assert.equal(remainingIn('annual', 2027, l, staff(), RULES), 14); // the 3 days came from carried, not from 2027's own
    assert.equal(figuresFor('annual', '2027-02-01', l, staff(), RULES).available, 14 + 2);
  });

  test('over-reserved carry after an owner -1: last year shows negative, nothing more can be drawn, bookings stand', () => {
    const l = ledger({
      records: [['annual', 2026, 14, -1]],
      usage: [['annual', 2026, 9, 0], ['annual', 2027, 5, 5]], // all 5 unused days already drawn
    });
    assert.equal(remainingIn('annual', 2026, l, staff(), RULES), 14 - 1 - 9 - 5);
    assert.equal(remainingIn('annual', 2026, l, staff(), RULES), -1);
    assert.equal(carriedAvailable('2027-02-01', l, staff(), RULES), 0);
    assert.equal(remainingIn('annual', 2027, l, staff(), RULES), 14);
  });

  test('changing carry months never revives or removes days already booked (they are stored on the request)', () => {
    const l = ledger({ usage: [['annual', 2026, 9, 0], ['annual', 2027, 2, 2]] });
    const off = { ...RULES, carryMonths: 0 };
    assert.equal(remainingIn('annual', 2026, l, staff(), off), 3); // the booked 2 stay drawn
    assert.equal(carriedAvailable('2027-02-01', l, staff(), off), 0);
  });

  test('2026 has no carry in (no year before 2026 exists)', () => {
    assert.equal(carriedAvailable('2026-02-01', emptyLedger(), staff(), RULES), 0);
  });

  test('a stored record wins; a year with none is computed from current values', () => {
    const l = ledger({ records: [['annual', 2026, 10, 2]] });
    assert.equal(remainingIn('annual', 2026, l, staff(), RULES), 12);
    assert.equal(remainingIn('annual', 2027, l, staff(), RULES), 14);
  });

  test('worked example: 3 months, 14 days, 9 taken in 2026; 6-day booking on 2 Feb 2027 uses 5 carried and 1 of 2027', () => {
    const l = ledger({ usage: [['annual', 2026, 9, 0]] });
    const f = figuresFor('annual', '2027-02-02', l, staff(), RULES);
    assert.deepEqual([f.year, f.entitlement, f.remaining, f.carried, f.carriedExpiresOn, f.available], [2027, 14, 14, 5, '2027-03-31', 19]);
    assert.equal(carriedToUse(6, f.carried), 5);
  });
});

describe('dates and input', () => {
  test('the range is 1 January of last year (back-dating) to 31 December of next year, never before 2026', () => {
    assert.deepEqual(allowedLeaveRange('2026-12-19'), { min: '2026-01-01', max: '2027-12-31' });
    assert.equal(entitlementNotOpenYet('2027-01-01', '2026-12-31'), '2027 leave entitlement opens on 1 January 2027.');
    assert.equal(entitlementNotOpenYet('2027-01-01', '2027-01-01'), null);
    assert.equal(entitlementNotOpenYet('2026-12-31', '2026-12-20'), null);
    assert.equal(entitlementNotOpenYet('2026-03-01', '2027-01-10'), null);
    assert.deepEqual(allowedLeaveRange('2027-01-01'), { min: '2026-01-01', max: '2028-12-31' });
    assert.deepEqual(allowedLeaveRange('2028-06-30'), { min: '2027-01-01', max: '2029-12-31' });
  });

  test('before 1 January only carried days can be booked for next year', () => {
    const closed = '2027 leave entitlement opens on 1 January 2027.';
    assert.equal(closedYearRefusal('2027-02-03', '2026-12-23', 3, 3), null);
    assert.equal(closedYearRefusal('2027-02-03', '2026-12-23', 4, 3), 'Only 3 days carried from 2026 can be used before 1 January 2027. Requested 4.');
    assert.equal(closedYearRefusal('2027-02-03', '2026-12-23', 2, 1), 'Only 1 day carried from 2026 can be used before 1 January 2027. Requested 2.');
    assert.equal(closedYearRefusal('2027-02-03', '2026-12-23', 1, 0), closed);
    assert.equal(closedYearRefusal('2027-02-03', '2027-01-01', 9, 3), null, 'open: the balance check decides');
  });

  test('bounds: entitlements 0 to 365, carry months 0 to 12, whole numbers only', () => {
    assert.equal(parseEntitlement(0, 'x'), 0);
    assert.equal(parseEntitlement('365', 'x'), 365);
    for (const bad of [-1, 366, 1.5, 'abc', NaN, null, undefined, '']) assert.throws(() => parseEntitlement(bad, 'x'), /x must be/);
    assert.equal(parseEntitlementOverride(null, 'x'), null);
    assert.equal(parseEntitlementOverride('', 'x'), null);
    assert.equal(parseEntitlementOverride(0, 'x'), 0);
    assert.equal(parseCarryMonths(0), 0);
    assert.equal(parseCarryMonths(12), 12);
    for (const bad of [-1, 13, 2.5, 'x', null]) assert.throws(() => parseCarryMonths(bad), /Carry-forward months/);
  });

  test('start dates: real calendar days only', () => {
    assert.equal(parseStartDate('2026-02-28'), '2026-02-28');
    assert.equal(parseStartDate(null), null);
    for (const bad of ['2026-02-30', '2026-13-01', 'soon', 20260101, '1999-12-31', '2101-01-01']) assert.throws(() => parseStartDate(bad));
  });

  test('adjustments: a non-zero whole number, at most 365 either way', () => {
    assert.equal(parseAdjustment(-3, 'x'), -3);
    assert.equal(parseAdjustment('2', 'x'), 2);
    for (const bad of [0, 366, -366, 1.5, 'a', null]) assert.throws(() => parseAdjustment(bad, 'x'));
  });
});

describe('review findings', () => {
  test('isRealDate: a real calendar day only, never a date JavaScript would roll over', () => {
    assert.equal(isRealDate('2026-02-28'), true);
    assert.equal(isRealDate('2028-02-29'), true);
    for (const bad of ['2026-02-30', '2026-02-29', '2026-13-01', '2026-00-10', '2026-04-31', 'soon', '2026-2-3']) assert.equal(isRealDate(bad), false, bad);
  });

  test('"Not set" shows only when a part-timer with no typed entitlement has nothing usable; stored or adjusted days show as they are', () => {
    const rules = RULES;
    const part = staff({ role: 'part_timer' });
    const figs = (l: Ledger) => figuresFor('annual', '2027-05-01', l, part, rules);
    // Nothing stored, nothing taken: "Not set".
    assert.equal(annualNotSetFor(part, figs(emptyLedger())), true);
    // Switched from full-time mid-year: the stored 14 days stay and the person can use them.
    assert.equal(annualNotSetFor(part, figs(ledger({ records: [['annual', 2027, 14, 0]] }))), false);
    // An owner adjustment or a migration snapshot on a zero entitlement is a usable balance too.
    assert.equal(annualNotSetFor(part, figs(ledger({ records: [['annual', 2027, 0, 5]] }))), false);
    // A typed value, or a full-timer, is never "Not set".
    assert.equal(annualNotSetFor(staff({ role: 'part_timer', annualEntitlement: 0 }), figuresFor('annual', '2027-05-01', emptyLedger(), staff({ role: 'part_timer', annualEntitlement: 0 }), rules)), false);
    assert.equal(annualNotSetFor(staff(), figuresFor('annual', '2027-05-01', emptyLedger(), staff(), rules)), false);
  });
});
