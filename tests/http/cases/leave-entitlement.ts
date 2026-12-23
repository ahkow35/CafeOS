/** Leave entitlement over HTTP: the café's leave rules, per-person terms, owner -/+, start dates, carry-forward and the apply figures. */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { api, env, newMember, newCafeWithOwner, row, rows, fakePhone, leaveYear, thisYear, remainingOf, type Person } from '../harness';
import { expectStatus, refuse } from './util';
import { todayInSingapore } from '../../../src/lib/dateUtils';

const patchUser = (owner: Person, userId: string, body: Record<string, unknown>) => api('PATCH', `/api/admin/users/${userId}`, { as: owner, body });
const patchRules = (owner: Person, body: Record<string, unknown>) => api('PATCH', '/api/admin/leave-rules', { as: owner, body });

/** A café of its own (so a rule change never touches the shared fixtures) with the given rules, set through the owner endpoint. */
async function cafeWithRules(rules: Record<string, number>) {
  const { cafeId, owner } = await newCafeWithOwner('active');
  if (Object.keys(rules).length > 0) expectStatus(await patchRules(owner, rules), 200);
  return { cafeId, owner };
}

/**
 * Carried days come from the year before this one. Until 1 January 2027 that is 2025, before the first leave year, so
 * these four run from then on; until then the same rules are covered with a set date in tests/db/leave-entitlement.test.ts.
 */
const NO_YEAR_BEFORE = { skip: thisYear() - 1 < 2026 ? 'needs a leave year before this one: runs from 1 January 2027' : false };

export function leaveEntitlementCases(): void {
  describe('leave rules: the café defaults and carry-forward period', () => {
    test('a new café starts at 14, 14 and no carry-forward; only its owner can read or change them', async () => {
      const { cafeId, owner } = await newCafeWithOwner('active');
      const r = await api('GET', '/api/admin/leave-rules', { as: owner });
      expectStatus(r, 200);
      assert.deepEqual(r.json.rules, { default_annual_entitlement: 14, default_medical_entitlement: 14, carry_forward_months: 0 });
      const staff = await newMember('staff', cafeId);
      const manager = await newMember('manager', cafeId);
      for (const [label, who] of [['staff', staff], ['mgr', manager]] as const) {
        refuse(`leave rules GET | by ${label}`, await api('GET', '/api/admin/leave-rules', { as: who }), 403);
        refuse(`leave rules PATCH | by ${label}`, await patchRules(who, { carry_forward_months: 3 }), 403);
      }
      refuse('leave rules PATCH | signed out', await api('PATCH', '/api/admin/leave-rules', { body: { carry_forward_months: 3 } }), 401);
      assert.equal((await row<{ c: number }>(`SELECT carry_forward_months AS c FROM cafes WHERE id = $1`, [cafeId]))!.c, 0);
    });

    test('the owner changes the rules; bad values are refused and change nothing', async () => {
      const { cafeId, owner } = await newCafeWithOwner('active');
      const ok = await patchRules(owner, { default_annual_entitlement: 18, default_medical_entitlement: 10, carry_forward_months: 6 });
      expectStatus(ok, 200);
      assert.deepEqual(ok.json.rules, { default_annual_entitlement: 18, default_medical_entitlement: 10, carry_forward_months: 6 });
      refuse('leave rules PATCH | annual over 365 | by owner', await patchRules(owner, { default_annual_entitlement: 366 }), 400);
      refuse('leave rules PATCH | annual negative | by owner', await patchRules(owner, { default_annual_entitlement: -1 }), 400);
      refuse('leave rules PATCH | medical not a number | by owner', await patchRules(owner, { default_medical_entitlement: 'lots' }), 400);
      refuse('leave rules PATCH | carry over 12 | by owner', await patchRules(owner, { carry_forward_months: 13 }), 400);
      refuse('leave rules PATCH | carry fraction | by owner', await patchRules(owner, { carry_forward_months: 2.5 }), 400);
      refuse('leave rules PATCH | nothing to change | by owner', await patchRules(owner, {}), 400);
      const kept = await row(`SELECT default_annual_entitlement AS a, default_medical_entitlement AS m, carry_forward_months AS c FROM cafes WHERE id = $1`, [cafeId]);
      assert.deepEqual(kept, { a: 18, m: 10, c: 6 });
      // 0 is a real value on all three.
      expectStatus(await patchRules(owner, { default_annual_entitlement: 0, default_medical_entitlement: 0, carry_forward_months: 0 }), 200);
    });

    test('the rules endpoint refuses a body that is not an object, with 400 and no change', async () => {
      const { cafeId, owner } = await newCafeWithOwner('active');
      for (const raw of ['null', '[]', '5', '"text"', 'true']) {
        refuse(`leave rules PATCH | body ${raw} | by owner`, await api('PATCH', '/api/admin/leave-rules', { as: owner, raw }), 400);
      }
      assert.deepEqual(await row(`SELECT default_annual_entitlement AS a, default_medical_entitlement AS m, carry_forward_months AS c FROM cafes WHERE id = $1`, [cafeId]), { a: 14, m: 14, c: 0 });
    });

    test('a changed default reaches people with no typed entitlement and not people who have one', async () => {
      const { cafeId, owner } = await cafeWithRules({});
      const plain = await newMember('staff', cafeId);
      const typed = await newMember('staff', cafeId);
      expectStatus(await patchUser(owner, typed.id, { annual_entitlement: 10 }), 200);
      expectStatus(await patchRules(owner, { default_annual_entitlement: 20 }), 200);
      assert.equal(await remainingOf(plain.id, 'annual', leaveYear(), cafeId), 20);
      assert.equal(await remainingOf(typed.id, 'annual', leaveYear(), cafeId), 10);
      assert.equal(await remainingOf(plain.id, 'annual', thisYear(), cafeId), 20, 'this year follows the new default too');
    });
  });

  describe('leave entitlement: per person', () => {
    test('typed entitlements and a start date: explicit 0 is a value, clearing means the café default', async () => {
      const who = await newMember('staff');
      const owner = env.people.owner;
      expectStatus(await patchUser(owner, who.id, { annual_entitlement: 0, medical_entitlement: 3 }), 200);
      assert.deepEqual([await remainingOf(who.id, 'annual'), await remainingOf(who.id, 'medical')], [0, 3]);
      const cleared = await patchUser(owner, who.id, { annual_entitlement: null, medical_entitlement: null });
      expectStatus(cleared, 200);
      assert.deepEqual([await remainingOf(who.id, 'annual'), await remainingOf(who.id, 'medical')], [14, 14]);
      assert.equal(cleared.json.user.annual_entitlement, null);
      // a start date in the year the tests book into: pro-rated 15 March = 9 months = 10.5 -> 11
      const y = leaveYear();
      const joined = await patchUser(owner, who.id, { start_date: `${y}-03-15` });
      expectStatus(joined, 200);
      assert.equal(joined.json.user.start_date, `${y}-03-15`);
      assert.equal(await remainingOf(who.id, 'annual', y), 11);
      assert.equal(await remainingOf(who.id, 'annual', y - 1), 0, 'not employed yet in an earlier year');
      assert.equal(await remainingOf(who.id, 'medical', y), 14, 'medical is never pro-rated');
    });

    test('bounds are refused: entitlement 0 to 365, whole numbers, real start dates', async () => {
      const who = await newMember('staff');
      const owner = env.people.owner;
      refuse('admin users PATCH | annual entitlement over 365 | by owner', await patchUser(owner, who.id, { annual_entitlement: 366 }), 400);
      refuse('admin users PATCH | medical entitlement negative | by owner', await patchUser(owner, who.id, { medical_entitlement: -1 }), 400);
      refuse('admin users PATCH | entitlement fraction | by owner', await patchUser(owner, who.id, { annual_entitlement: 7.5 }), 400);
      refuse('admin users PATCH | start date not real | by owner', await patchUser(owner, who.id, { start_date: '2026-02-30' }), 400);
      assert.deepEqual([await remainingOf(who.id, 'annual'), await remainingOf(who.id, 'medical')], [14, 14]);
    });

    test('owner -/+ adds or subtracts days for the current year, may go negative, and leaves an audit row', async () => {
      const who = await newMember('staff');
      const owner = env.people.owner;
      const y = thisYear();
      expectStatus(await patchUser(owner, who.id, { annual_leave_adjustment: -3 }), 200);
      expectStatus(await patchUser(owner, who.id, { annual_leave_adjustment: -20, medical_leave_adjustment: 2 }), 200);
      assert.equal(await remainingOf(who.id, 'annual', y), 14 - 3 - 20);
      assert.equal(await remainingOf(who.id, 'medical', y), 16);
      assert.equal(await remainingOf(who.id, 'annual', y + 1), 14, 'next year is untouched');
      const audit = await rows<{ diff: Record<string, unknown>; actor_id: string; cafe_id: string }>(
        `SELECT diff, actor_id, cafe_id FROM audit_log WHERE action = 'adjust_leave' AND diff->>'user_id' = $1 ORDER BY created_at, diff->>'kind'`, [who.id]);
      assert.deepEqual(audit.map((a) => a.diff), [
        { user_id: who.id, year: y, kind: 'annual', change: -3 },
        { user_id: who.id, year: y, kind: 'annual', change: -20 },
        { user_id: who.id, year: y, kind: 'medical', change: 2 },
      ]);
      assert.ok(audit.every((a) => a.actor_id === owner.id && a.cafe_id === env.cafe1));
    });

    test('the old absolute balance fields and bad adjustments are refused and change nothing', async () => {
      const who = await newMember('staff');
      const owner = env.people.owner;
      refuse('admin users PATCH | absolute annual balance | by owner', await patchUser(owner, who.id, { annual_leave_balance: 5 }), 400);
      refuse('admin users PATCH | absolute medical balance | by owner', await patchUser(owner, who.id, { medical_leave_balance: 5 }), 400);
      refuse('admin users PATCH | adjustment of zero | by owner', await patchUser(owner, who.id, { annual_leave_adjustment: 0 }), 400);
      refuse('admin users PATCH | adjustment over 365 | by owner', await patchUser(owner, who.id, { medical_leave_adjustment: 366 }), 400);
      refuse('admin users PATCH | adjustment fraction | by owner', await patchUser(owner, who.id, { annual_leave_adjustment: 1.5 }), 400);
      assert.deepEqual([await remainingOf(who.id, 'annual'), await remainingOf(who.id, 'medical')], [14, 14]);
      assert.equal((await row<{ n: string }>(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'adjust_leave' AND diff->>'user_id' = $1`, [who.id]))!.n, '0');
    });

    test('only the owner of the café can adjust, and only for its own people', async () => {
      const who = await newMember('staff');
      refuse('admin users PATCH | adjustment | by mgr', await patchUser(env.people.manager, who.id, { annual_leave_adjustment: 1 }), 403);
      refuse('admin users PATCH | adjustment | other cafe owner', await patchUser(env.people.owner2, who.id, { annual_leave_adjustment: 1 }), 404);
      assert.equal(await remainingOf(who.id, 'annual'), 14);
    });

    test('a role change to part-timer: this year keeps its figure, a year with no record follows "Not set"', async () => {
      const who = await newMember('staff');
      expectStatus(await patchUser(env.people.owner, who.id, { role: 'part_timer' }), 200);
      assert.equal(await remainingOf(who.id, 'annual', thisYear()), 14);
      assert.equal(await remainingOf(who.id, 'annual', thisYear() + 3), 0);
      expectStatus(await patchUser(env.people.owner, who.id, { annual_entitlement: 6 }), 200);
      assert.equal(await remainingOf(who.id, 'annual', thisYear()), 6);
    });

    test('a start date cleared on someone hired after the cut-over is refused; the date stays', async () => {
      const who = await newMember('staff');
      const y = leaveYear();
      expectStatus(await patchUser(env.people.owner, who.id, { start_date: `${y}-07-15` }), 200);
      for (const [label, blank] of [['null', null], ['empty text', '']] as const) {
        refuse(`admin users PATCH | clear a post-cut-over start date with ${label} | by owner`, await patchUser(env.people.owner, who.id, { start_date: blank }), 400);
      }
      assert.equal((await row<{ d: string }>(`SELECT start_date::text AS d FROM cafe_memberships WHERE user_id = $1`, [who.id]))!.d, `${y}-07-15`);
      assert.equal(await remainingOf(who.id, 'annual', y), 6, 'still pro-rated');
    });

    test('a part-timer who still has stored or adjusted annual days is not shown as "Not set"', async () => {
      const { cafeId, owner } = await cafeWithRules({});
      const who = await newMember('staff', cafeId);
      expectStatus(await patchUser(owner, who.id, { role: 'part_timer' }), 200); // this year's 14 days stay
      const none = await newMember('part_timer', cafeId);
      await row(`UPDATE cafe_memberships SET annual_entitlement = NULL WHERE user_id = $1`, [none.id]);
      const list = await api('GET', '/api/admin/users', { as: owner });
      expectStatus(list, 200);
      const of = (id: string) => list.json.users.find((u: { id: string }) => u.id === id).leave;
      assert.equal(of(who.id).annualNotSet, false);
      assert.equal(of(who.id).annual.remaining, 14);
      assert.equal(of(none.id).annualNotSet, true);
      expectStatus(await patchUser(owner, none.id, { annual_leave_adjustment: 3 }), 200);
      const again = await api('GET', '/api/admin/users', { as: owner });
      const after = again.json.users.find((u: { id: string }) => u.id === none.id).leave;
      assert.deepEqual([after.annualNotSet, after.annual.remaining], [false, 3]);
    });

    test('a person with no start date is never pro-rated; the roster shows entitlement, taken, carried and "Not set"', async () => {
      const { cafeId, owner } = await cafeWithRules({ carry_forward_months: 3 });
      const pt = await newMember('part_timer', cafeId);
      await row(`UPDATE cafe_memberships SET annual_entitlement = NULL WHERE user_id = $1`, [pt.id]);
      const staff = await newMember('staff', cafeId);
      const list = await api('GET', '/api/admin/users', { as: owner });
      expectStatus(list, 200);
      const byId = (id: string) => list.json.users.find((u: { id: string }) => u.id === id);
      assert.equal(byId(pt.id).leave.annualNotSet, true);
      assert.equal(byId(pt.id).leave.annual.entitlement, 0);
      assert.equal(byId(staff.id).leave.annualNotSet, false);
      assert.equal(byId(staff.id).leave.annual.entitlement, 14);
      assert.equal(byId(staff.id).leave.annual.remaining, 14);
      assert.equal(byId(staff.id).leave.carryMonths, 3);
    });
  });

  describe('leave entitlement: start dates of new people', () => {
    test('a staff member created without a start date starts today (Singapore); a typed one is kept; a bad one is refused', async () => {
      const owner = env.people.owner;
      const make = (extra: Record<string, unknown>) => api('POST', '/api/admin/users', { as: owner, body: { phone: fakePhone(), full_name: 'Starter', pin: '135790', role: 'staff', ...extra } });
      const a = await make({});
      expectStatus(a, 200);
      const b = await make({ start_date: '2026-02-02' });
      expectStatus(b, 200);
      const start = async (id: string) => (await row<{ d: string }>(`SELECT start_date::text AS d FROM cafe_memberships WHERE user_id = $1`, [id]))!.d;
      assert.equal(await start(a.json.id), todayInSingapore());
      assert.equal(await start(b.json.id), '2026-02-02');
      refuse('admin users POST | bad start date | by owner', await make({ start_date: 'yesterday' }), 400);
    });

    test('self-serve sign-up sets the owner membership start date to today (Singapore)', async () => {
      const phone = fakePhone();
      expectStatus(await api('POST', '/api/start', { body: { cafeName: 'Start Date Cafe', ownerName: 'Start Owner', ownerPhone: phone } }), 201);
      const m = await row<{ d: string; status: string }>(
        `SELECT m.start_date::text AS d, m.status FROM cafe_memberships m JOIN profiles p ON p.id = m.user_id WHERE p.phone_e164 = $1`, [phone]);
      assert.deepEqual(m, { d: todayInSingapore(), status: 'pending' });
    });
  });

  describe('leave entitlement: applying, carried days and the figures shown', () => {
    /**
     * A member of a café with 3 months of carry-forward who took `taken` days LAST year, so `14 - taken` carry into
     * this year (`next`). Bookings go into this year: next year's leave opens only on its 1 January.
     */
    async function carrier(taken: number) {
      const { cafeId, owner } = await cafeWithRules({ carry_forward_months: 3 });
      const who = await newMember('staff', cafeId);
      const y = thisYear() - 1;
      await row(`INSERT INTO leave_requests (cafe_id, user_id, leave_type, start_date, end_date, days_requested, status, counted_year)
                 VALUES ($1, $2, 'annual', $3, $4, $5, 'approved', $6)`, [cafeId, who.id, `${y}-01-05`, `${y}-01-${String(4 + taken).padStart(2, '0')}`, taken, y]);
      return { cafeId, owner, who, y };
    }
    const ask = (who: Person, start: string, end: string) => api('POST', '/api/leave-requests', { as: who, body: { leave_type: 'annual', start_date: start, end_date: end } });

    test('unused days carry into the next year up to the cutoff, are used first, and the figure the form shows matches', NO_YEAR_BEFORE, async () => {
      const { cafeId, who, y } = await carrier(9); // 5 unused
      const next = y + 1;
      const f = await api('GET', `/api/leave-figures?date=${next}-02-02`, { as: who });
      expectStatus(f, 200);
      assert.deepEqual([f.json.figures.annual.carried, f.json.figures.annual.carriedExpiresOn, f.json.figures.annual.remaining, f.json.figures.annual.available],
        [5, `${next}-03-31`, 14, 19]);
      const after = await api('GET', `/api/leave-figures?date=${next}-04-01`, { as: who });
      assert.equal(after.json.figures.annual.carried, 0, 'after the cutoff the old days are gone');
      const r = await ask(who, `${next}-02-02`, `${next}-02-07`); // 6 days: 5 carried + 1 of next year
      expectStatus(r, 201);
      assert.deepEqual([r.json.request.counted_year, r.json.request.carried_days], [next, 5]);
      assert.equal(await remainingOf(who.id, 'annual', y, cafeId), 0);
      assert.equal(await remainingOf(who.id, 'annual', next, cafeId), 13);
    });

    test("before 1 January, this year's unused days can be booked for next year, and no more than those", async () => {
      const { cafeId } = await cafeWithRules({ carry_forward_months: 3 });
      const who = await newMember('staff', cafeId);
      const y = thisYear();
      const next = y + 1;
      await row(`INSERT INTO leave_requests (cafe_id, user_id, leave_type, start_date, end_date, days_requested, status, counted_year)
                 VALUES ($1, $2, 'annual', $3, $4, 11, 'approved', $5)`, [cafeId, who.id, `${y}-01-05`, `${y}-01-15`, y]);
      const over = await ask(who, `${next}-02-01`, `${next}-02-04`);
      expectStatus(over, 400);
      assert.equal(over.json.error, `Only 3 days carried from ${y} can be used before 1 January ${next}. Requested 4.`);
      const r = await ask(who, `${next}-02-03`, `${next}-02-05`);
      expectStatus(r, 201);
      assert.deepEqual([r.json.request.counted_year, r.json.request.carried_days], [next, 3]);
      assert.equal(await remainingOf(who.id, 'annual', y, cafeId), 0);
      assert.equal(await remainingOf(who.id, 'annual', next, cafeId), 14);
    });

    test('double spend: two requests sent at once cannot both take the same carried days', NO_YEAR_BEFORE, async () => {
      const { who, y, cafeId } = await carrier(9);
      const next = y + 1;
      const [a, b] = await Promise.all([ask(who, `${next}-02-02`, `${next}-02-06`), ask(who, `${next}-03-02`, `${next}-03-06`)]);
      expectStatus(a, 201);
      expectStatus(b, 201);
      assert.equal(a.json.request.carried_days + b.json.request.carried_days, 5);
      assert.equal(await remainingOf(who.id, 'annual', y, cafeId), 0);
      assert.equal(await remainingOf(who.id, 'annual', next, cafeId), 14 - 5);
    });

    test('over the combined figure is refused with the usual message; carried days never cover medical leave', NO_YEAR_BEFORE, async () => {
      const { who, y } = await carrier(9);
      const next = y + 1;
      const r = await ask(who, `${next}-02-02`, `${next}-02-21`); // 20 days > 14 + 5
      expectStatus(r, 400);
      assert.equal(r.json.error, 'Insufficient annual leave balance. Requested 20, available 19.');
      const m = await api('GET', `/api/leave-figures?date=${next}-02-02`, { as: who });
      assert.equal(m.json.figures.medical.carried, 0);
    });

    test('with carry-forward off, last year\'s unused days do not carry', async () => {
      const { cafeId } = await newCafeWithOwner('active');
      const who = await newMember('staff', cafeId);
      const f = await api('GET', `/api/leave-figures?date=${leaveYear()}-02-02`, { as: who });
      expectStatus(f, 200);
      assert.deepEqual([f.json.figures.annual.carried, f.json.figures.annual.carriedExpiresOn], [0, null]);
    });

    test('the figures endpoint refuses dates outside the allowed range and bad dates', async () => {
      const who = await newMember('staff');
      expectStatus(await api('GET', `/api/leave-figures?date=${thisYear() + 2}-01-01`, { as: who }), 400);
      expectStatus(await api('GET', `/api/leave-figures?date=2025-12-31`, { as: who }), 400);
      expectStatus(await api('GET', `/api/leave-figures?date=tomorrow`, { as: who }), 400);
      expectStatus(await api('GET', `/api/leave-figures`, { as: who }), 200);
      refuse('leave figures GET | signed out', await api('GET', '/api/leave-figures'), 401);
    });

    test('impossible calendar dates are refused with 400 by the figures endpoint and the submit route', async () => {
      const who = await newMember('staff');
      const y = leaveYear();
      for (const [label, d] of [['30 February', `${y}-02-30`], ['31 April', `${y}-04-31`], ['month 13', `${y}-13-01`]]) {
        refuse(`leave figures GET | impossible date ${label}`, await api('GET', `/api/leave-figures?date=${d}`, { as: who }), 400);
        refuse(`leave POST | start date ${label}`, await ask(who, d, `${y}-12-30`), 400);
        refuse(`leave POST | end date ${label}`, await ask(who, `${y}-02-01`, d), 400);
      }
      assert.equal((await row<{ n: string }>(`SELECT COUNT(*) AS n FROM leave_requests WHERE user_id = $1`, [who.id]))!.n, '0');
    });

    test('rejecting or cancelling gives the carried days back with no refund step', NO_YEAR_BEFORE, async () => {
      const { who, y, cafeId, owner } = await carrier(9);
      const next = y + 1;
      const r = await ask(who, `${next}-02-02`, `${next}-02-06`);
      expectStatus(r, 201);
      assert.equal(await remainingOf(who.id, 'annual', y, cafeId), 0);
      expectStatus(await api('PATCH', `/api/leave-requests/${r.json.request.id}`, { as: owner, body: { action: 'reject' } }), 200);
      assert.equal(await remainingOf(who.id, 'annual', y, cafeId), 5);
      const again = await ask(who, `${next}-02-02`, `${next}-02-06`);
      expectStatus(again, 201);
      assert.equal(again.json.request.carried_days, 5);
      expectStatus(await api('DELETE', `/api/leave-requests/${again.json.request.id}`, { as: who }), 200);
      assert.equal(await remainingOf(who.id, 'annual', y, cafeId), 5);
    });
  });
}
