/** Special Leave: café-defined types, the document rule, the approval chain, and that no balance ever moves. */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { api, env, newMember, row, rows, fakePhone, nextYear, leaveYear, thisYear, remainingOf, type Person } from '../harness';
import { byId, expectStatus } from './util';
import { todayInSingapore } from '../../../src/lib/dateUtils';

const ANNUAL = 9; // distinctive start balances, so any write to either column shows up
const MEDICAL = 5;

const docFor = (who: Person, kind = 'special-leave-documents', cafeId = env.cafe1) =>
  `https://test.public.blob.vercel-storage.com/${kind}/${cafeId}/${who.id}/1-doc.pdf`;

/** A type in the given café, made straight in the database. */
async function makeType(cafeId: string, name: string, active = true): Promise<string> {
  const r = await row<{ id: string }>(`INSERT INTO special_leave_types (cafe_id, name, active) VALUES ($1, $2, $3) RETURNING id`, [cafeId, name, active]);
  return r!.id;
}

/** A fresh member with known entitlements (typed on the person), so Remaining starts at ANNUAL and MEDICAL. */
async function member(role: 'staff' | 'manager' | 'owner' | 'part_timer' = 'staff'): Promise<Person> {
  const who = await newMember(role);
  await row(`UPDATE cafe_memberships SET annual_entitlement = $1, medical_entitlement = $2 WHERE user_id = $3 AND cafe_id = $4`,
    [ANNUAL, MEDICAL, who.id, env.cafe1]);
  return who;
}

async function balances(who: Person): Promise<[number, number]> {
  return [await remainingOf(who.id, 'annual'), await remainingOf(who.id, 'medical')];
}

function apply(who: Person, typeId: string | null, extra: Record<string, unknown> = {}, y = leaveYear()) {
  return api('POST', '/api/leave-requests', {
    as: who,
    body: { leave_type: 'special', special_leave_type_id: typeId, start_date: `${y}-06-01`, end_date: `${y}-06-03`, attachment_url: docFor(who), ...extra },
  });
}

export function specialLeaveCases(): void {
  describe('special leave: apply', () => {
    test('staff applies with a type and a document -> pending_manager, both balances untouched', async () => {
      const who = await member();
      const type = await makeType(env.cafe1, `Marriage ${nextYear()}`);
      const r = await apply(who, type);
      expectStatus(r, 201);
      assert.equal(r.json.request.leave_type, 'special');
      const stored = await byId('leave_requests', r.json.request.id);
      assert.deepEqual([stored?.status, stored?.days_requested, stored?.special_leave_type_id, stored?.reason], ['pending_manager', 3, type, null]);
      assert.deepEqual(await balances(who), [ANNUAL, MEDICAL]);
    });

    test('a long special leave has no cap', async () => {
      const who = await member();
      const type = await makeType(env.cafe1, `Long ${nextYear()}`);
      const y = leaveYear();
      expectStatus(await apply(who, type, { start_date: `${y}-01-01`, end_date: `${y}-03-31` }), 201); // 90 days, balances are 9 and 5
      assert.deepEqual(await balances(who), [ANNUAL, MEDICAL]);
    });

    test('refusals: no document, wrong document path, no type, bad type id, unknown type, another café, retired type', async () => {
      const who = await member();
      const mine = await makeType(env.cafe1, `Mine ${nextYear()}`);
      const theirs = await makeType(env.cafe2, `Theirs ${nextYear()}`);
      const retired = await makeType(env.cafe1, `Retired ${nextYear()}`, false);
      const before = await row<{ n: string }>(`SELECT COUNT(*) AS n FROM leave_requests WHERE user_id = $1`, [who.id]);

      const noDoc = await apply(who, mine, { attachment_url: null });
      expectStatus(noDoc, 400);
      assert.match(noDoc.json.error, /Supporting document required/);
      const medicalPath = await apply(who, mine, { attachment_url: docFor(who, 'medical-certificates') });
      expectStatus(medicalPath, 400);
      assert.equal(medicalPath.json.error, 'Invalid attachment URL');
      expectStatus(await apply(who, mine, { attachment_url: docFor(who, 'special-leave-documents', env.cafe2) }), 400);

      const noType = await apply(who, null);
      expectStatus(noType, 400);
      assert.equal(noType.json.error, 'Choose a special leave type');
      expectStatus(await apply(who, 'not-a-uuid'), 400);

      const unknown = await apply(who, '00000000-0000-4000-8000-000000000000');
      expectStatus(unknown, 400);
      assert.equal(unknown.json.error, 'Unknown special leave type');
      const other = await apply(who, theirs);
      expectStatus(other, 400);
      assert.equal(other.json.error, 'Unknown special leave type');
      const gone = await apply(who, retired);
      expectStatus(gone, 400);
      assert.equal(gone.json.error, 'This special leave type has been retired');

      // A type id on annual or medical leave is refused too.
      const y = leaveYear();
      expectStatus(await api('POST', '/api/leave-requests', { as: who, body: { leave_type: 'annual', special_leave_type_id: mine, start_date: `${y}-05-01`, end_date: `${y}-05-01` } }), 400);

      const after = await row<{ n: string }>(`SELECT COUNT(*) AS n FROM leave_requests WHERE user_id = $1`, [who.id]);
      assert.equal(after!.n, before!.n, 'no refused request may leave a row behind');
      assert.deepEqual(await balances(who), [ANNUAL, MEDICAL]);
    });

    test('overlap with an existing request is still refused', async () => {
      const who = await member();
      const type = await makeType(env.cafe1, `Overlap ${nextYear()}`);
      const y = leaveYear();
      expectStatus(await apply(who, type, {}, y), 201);
      expectStatus(await apply(who, type, { start_date: `${y}-06-03`, end_date: `${y}-06-04` }, y), 400);
    });
  });

  describe('special leave: approval chain and balances', () => {
    const START: [Parameters<typeof member>[0], string][] = [['staff', 'pending_manager'], ['part_timer', 'pending_manager'], ['manager', 'pending_owner'], ['owner', 'approved']];
    for (const [role, status] of START) {
      test(`${role} applies -> ${status}`, async () => {
        const who = await member(role);
        const type = await makeType(env.cafe1, `Chain ${role} ${nextYear()}`);
        const r = await apply(who, type);
        expectStatus(r, 201);
        assert.equal(r.json.request.status, status);
        const stored = await byId('leave_requests', r.json.request.id);
        assert.equal(stored?.owner_action_by ?? null, role === 'owner' ? who.id : null);
        assert.deepEqual(await balances(who), [ANNUAL, MEDICAL]);
      });
    }

    test('staff -> manager -> owner approves; nobody else can; balances never move', async () => {
      const who = await member();
      const type = await makeType(env.cafe1, `Approve ${nextYear()}`);
      const id = (await apply(who, type)).json.request.id as string;
      expectStatus(await api('PATCH', `/api/leave-requests/${id}`, { as: env.people.staff, body: { action: 'approve' } }), 403);
      const m = await api('PATCH', `/api/leave-requests/${id}`, { as: env.people.manager, body: { action: 'approve' } });
      expectStatus(m, 200);
      assert.equal(m.json.request.status, 'pending_owner');
      expectStatus(await api('PATCH', `/api/leave-requests/${id}`, { as: env.people.manager, body: { action: 'approve' } }), 403); // past the manager stage
      const o = await api('PATCH', `/api/leave-requests/${id}`, { as: env.people.owner, body: { action: 'approve' } });
      expectStatus(o, 200);
      assert.equal(o.json.request.status, 'approved');
      assert.deepEqual(await balances(who), [ANNUAL, MEDICAL]);
      const audit = await row(`SELECT diff FROM audit_log WHERE entity = 'leave_request' AND entity_id = $1 AND action = 'approve'`, [id]);
      assert.ok(audit, 'approval is audited like any other leave');
    });

    for (const [by, stage] of [['manager', 'pending_manager'], ['owner', 'pending_owner']] as const) {
      test(`${by} rejects at ${stage}: both balances untouched`, async () => {
        const who = await member(stage === 'pending_owner' ? 'manager' : 'staff');
        const type = await makeType(env.cafe1, `Reject ${by} ${nextYear()}`);
        const id = (await apply(who, type)).json.request.id as string;
        assert.equal((await byId('leave_requests', id))?.status, stage);
        const r = await api('PATCH', `/api/leave-requests/${id}`, { as: env.people[by], body: { action: 'reject' } });
        expectStatus(r, 200);
        assert.equal(r.json.request.status, 'rejected');
        assert.deepEqual(await balances(who), [ANNUAL, MEDICAL]);
      });
    }

    test('the requester cancels a pending request: both balances untouched', async () => {
      const who = await member();
      const type = await makeType(env.cafe1, `Cancel ${nextYear()}`);
      const id = (await apply(who, type)).json.request.id as string;
      expectStatus(await api('DELETE', `/api/leave-requests/${id}`, { as: who }), 200);
      assert.equal(await byId('leave_requests', id), undefined);
      assert.deepEqual(await balances(who), [ANNUAL, MEDICAL]);
    });

    test('the owner purges an approved request: both balances untouched, audit says nothing was refunded', async () => {
      const who = await member();
      const type = await makeType(env.cafe1, `Delete ${nextYear()}`);
      const id = (await apply(who, type)).json.request.id as string;
      expectStatus(await api('PATCH', `/api/leave-requests/${id}`, { as: env.people.owner, body: { action: 'approve' } }), 200);
      expectStatus(await api('DELETE', `/api/leave-requests/${id}`, { as: env.people.owner }), 200);
      assert.deepEqual(await balances(who), [ANNUAL, MEDICAL]);
      const audit = await row<{ diff: Record<string, unknown> }>(`SELECT diff FROM audit_log WHERE entity = 'leave_request' AND entity_id = $1 AND action = 'delete'`, [id]);
      assert.equal(audit?.diff.leave_type, 'special');
      assert.equal(audit?.diff.refunded, false);
    });

    test('a decision or a deletion of special leave touches no leave record of any year', async () => {
      const who = await member();
      const type = await makeType(env.cafe1, `Isolation ${nextYear()}`);
      const years = [thisYear(), thisYear() + 1];
      await api('PATCH', `/api/admin/users/${who.id}`, { as: env.people.owner, body: { annual_leave_adjustment: 1 } }); // writes this year's records
      const snapshot = async () => ({
        records: await rows(`SELECT year, kind, entitlement, adjustment FROM leave_years WHERE user_id = $1 ORDER BY year, kind`, [who.id]),
        remaining: await Promise.all(years.flatMap((y) => [remainingOf(who.id, 'annual', y), remainingOf(who.id, 'medical', y)])),
      });
      const before = await snapshot();
      for (const y of years) {
        const reject = (await apply(who, type, {}, y)).json.request.id as string;
        expectStatus(await api('PATCH', `/api/leave-requests/${reject}`, { as: env.people.manager, body: { action: 'reject' } }), 200);
        const approved = (await apply(who, type, { start_date: `${y}-07-01`, end_date: `${y}-07-02` }, y)).json.request.id as string;
        expectStatus(await api('PATCH', `/api/leave-requests/${approved}`, { as: env.people.owner, body: { action: 'approve' } }), 200);
        expectStatus(await api('DELETE', `/api/leave-requests/${approved}`, { as: env.people.owner }), 200);
        const cancelled = (await apply(who, type, { start_date: `${y}-08-01`, end_date: `${y}-08-02` }, y)).json.request.id as string;
        expectStatus(await api('DELETE', `/api/leave-requests/${cancelled}`, { as: who }), 200);
        assert.deepEqual(await snapshot(), before, `year ${y}`);
      }
    });

    test('annual leave still takes days off and gives them back', async () => {
      const who = await member();
      const y = leaveYear();
      const r = await api('POST', '/api/leave-requests', { as: who, body: { leave_type: 'annual', start_date: `${y}-05-01`, end_date: `${y}-05-02` } });
      expectStatus(r, 201);
      assert.deepEqual(await balances(who), [ANNUAL - 2, MEDICAL]);
      expectStatus(await api('DELETE', `/api/leave-requests/${r.json.request.id}`, { as: who }), 200);
      assert.deepEqual(await balances(who), [ANNUAL, MEDICAL]);
    });
  });

  describe('special leave: lists and the staff details line', () => {
    test('the leave lists carry the type name, also after the type is retired', async () => {
      const who = await member();
      const type = await makeType(env.cafe1, `Listed ${nextYear()}`);
      const id = (await apply(who, type)).json.request.id as string;
      await row(`UPDATE special_leave_types SET active = FALSE WHERE id = $1`, [type]);
      const name = (await row<{ name: string }>(`SELECT name FROM special_leave_types WHERE id = $1`, [type]))!.name;
      const mine = await api('GET', '/api/leave-requests?scope=mine', { as: who });
      assert.equal(mine.json.requests.find((x: { id: string }) => x.id === id).special_leave_type_name, name);
      const pending = await api('GET', '/api/leave-requests?scope=pending', { as: env.people.owner });
      assert.equal(pending.json.requests.find((x: { id: string }) => x.id === id).special_leave_type_name, name);
    });

    test('"taken this year" counts pending and approved special leave that starts this year, in Singapore time', async () => {
      const who = await member();
      const type = await makeType(env.cafe1, `Count ${nextYear()}`);
      const year = Number(todayInSingapore().slice(0, 4));
      const add = (start: string, end: string, days: number, status: string, kind = 'special') =>
        row(`INSERT INTO leave_requests (cafe_id, user_id, leave_type, special_leave_type_id, start_date, end_date, days_requested, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [env.cafe1, who.id, kind, kind === 'special' ? type : null, start, end, days, status]);
      await add(`${year}-02-01`, `${year}-02-03`, 3, 'pending_manager');   // counts
      await add(`${year}-03-01`, `${year}-03-02`, 2, 'pending_owner');     // counts
      await add(`${year}-04-01`, `${year}-04-04`, 4, 'approved');          // counts
      await add(`${year}-12-31`, `${year}-12-31`, 1, 'approved');          // counts: starts on the last day
      await add(`${year}-05-01`, `${year}-05-05`, 5, 'rejected');          // not counted
      await add(`${year - 1}-12-31`, `${year}-01-02`, 3, 'approved');      // starts last year
      await add(`${year + 1}-01-01`, `${year + 1}-01-02`, 2, 'approved');  // starts next year
      await add(`${year}-07-01`, `${year}-07-07`, 7, 'approved', 'annual'); // not special
      const list = await api('GET', '/api/admin/users', { as: env.people.owner });
      expectStatus(list, 200);
      assert.equal(list.json.users.find((u: { id: string }) => u.id === who.id).special_leave_days_this_year, 3 + 2 + 4 + 1);
      const other = await member();
      const list2 = await api('GET', '/api/admin/users', { as: env.people.owner });
      assert.equal(list2.json.users.find((u: { id: string }) => u.id === other.id).special_leave_days_this_year, 0);
    });
  });

  describe('special leave: owner manages the types', () => {
    test('owner adds, renames and retires; a retired type stays listed for the owner but not on the staff list', async () => {
      const name = `Owner type ${nextYear()}`;
      const add = await api('POST', '/api/admin/special-leave-types', { as: env.people.owner, body: { name: `  ${name}  ` } });
      expectStatus(add, 201);
      assert.equal(add.json.type.name, name);
      assert.equal(add.json.type.active, true);
      const id = add.json.type.id as string;
      expectStatus(await api('POST', '/api/admin/special-leave-types', { as: env.people.owner, body: { name } }), 409); // same active name
      expectStatus(await api('POST', '/api/admin/special-leave-types', { as: env.people.owner, body: { name: '  ' } }), 400);

      const renamed = await api('PATCH', `/api/admin/special-leave-types/${id}`, { as: env.people.owner, body: { name: `${name} 2` } });
      expectStatus(renamed, 200);
      assert.equal(renamed.json.type.name, `${name} 2`);

      const staffList = await api('GET', '/api/special-leave-types', { as: env.people.staff });
      expectStatus(staffList, 200);
      assert.ok(staffList.json.types.some((t: { id: string }) => t.id === id));

      expectStatus(await api('PATCH', `/api/admin/special-leave-types/${id}`, { as: env.people.owner, body: { active: true } }), 400);
      expectStatus(await api('PATCH', `/api/admin/special-leave-types/${id}`, { as: env.people.owner, body: { name: 'x', active: false } }), 400);
      const retired = await api('PATCH', `/api/admin/special-leave-types/${id}`, { as: env.people.owner, body: { active: false } });
      expectStatus(retired, 200);
      assert.equal(retired.json.type.active, false);
      expectStatus(await api('PATCH', `/api/admin/special-leave-types/${id}`, { as: env.people.owner, body: { name: 'again' } }), 400); // retired: read-only

      const staffAfter = await api('GET', '/api/special-leave-types', { as: env.people.staff });
      assert.ok(!staffAfter.json.types.some((t: { id: string }) => t.id === id));
      const ownerList = await api('GET', '/api/admin/special-leave-types', { as: env.people.owner });
      assert.equal(ownerList.json.types.find((t: { id: string }) => t.id === id).active, false);

      // The name is free again once the old holder is retired.
      expectStatus(await api('POST', '/api/admin/special-leave-types', { as: env.people.owner, body: { name: `${name} 2` } }), 201);
    });

    test('managers and staff cannot add, rename, retire or list the full set; nothing changes', async () => {
      const type = await makeType(env.cafe1, `Guarded ${nextYear()}`);
      for (const [label, who] of [['manager', env.people.manager], ['staff', env.people.staff], ['part-timer', env.people.partTimer]] as const) {
        expectStatus(await api('POST', '/api/admin/special-leave-types', { as: who, body: { name: `By ${label} ${nextYear()}` } }), 403);
        expectStatus(await api('PATCH', `/api/admin/special-leave-types/${type}`, { as: who, body: { name: `Renamed by ${label}` } }), 403);
        expectStatus(await api('PATCH', `/api/admin/special-leave-types/${type}`, { as: who, body: { active: false } }), 403);
        expectStatus(await api('GET', '/api/admin/special-leave-types', { as: who }), 403);
      }
      expectStatus(await api('POST', '/api/admin/special-leave-types', { body: { name: 'Anon' } }), 401);
      const t = await row(`SELECT name, active FROM special_leave_types WHERE id = $1`, [type]);
      assert.equal(t?.active, true);
      assert.ok(String(t?.name).startsWith('Guarded'));
      assert.equal((await row<{ n: string }>(`SELECT COUNT(*) AS n FROM special_leave_types WHERE name LIKE 'By %'`))!.n, '0');
    });

    test("an owner cannot see or change another café's types", async () => {
      const theirs = await makeType(env.cafe2, `Cafe two ${nextYear()}`);
      const list = await api('GET', '/api/admin/special-leave-types', { as: env.people.owner });
      assert.ok(!list.json.types.some((t: { id: string }) => t.id === theirs));
      expectStatus(await api('PATCH', `/api/admin/special-leave-types/${theirs}`, { as: env.people.owner, body: { name: 'Hijacked' } }), 404);
      expectStatus(await api('PATCH', `/api/admin/special-leave-types/${theirs}`, { as: env.people.owner, body: { active: false } }), 404);
      expectStatus(await api('PATCH', `/api/admin/special-leave-types/not-a-uuid`, { as: env.people.owner, body: { active: false } }), 400);
      const t = await row(`SELECT name, active FROM special_leave_types WHERE id = $1`, [theirs]);
      assert.equal(t?.active, true);
      assert.notEqual(t?.name, 'Hijacked');
    });
  });

  describe('special leave: new cafés and the database rules', () => {
    test('a café made by sign-up gets the two default types in the same transaction, and rejecting it removes them', async () => {
      const ownerPhone = fakePhone();
      expectStatus(await api('POST', '/api/start', { body: { cafeName: 'Special Leave Seed Cafe', ownerName: 'Seed Owner', ownerPhone } }), 201);
      const c = await row<{ cafe_id: string }>(
        `SELECT m.cafe_id FROM cafe_memberships m JOIN profiles p ON p.id = m.user_id WHERE p.phone_e164 = $1`, [ownerPhone]);
      const types = await rows<{ name: string; active: boolean }>(`SELECT name, active FROM special_leave_types WHERE cafe_id = $1 ORDER BY name`, [c!.cafe_id]);
      assert.deepEqual(types, [{ name: 'Compassionate', active: true }, { name: 'Hospitalisation', active: true }]);
      // The pending café can still be rejected: its types go with it.
      expectStatus(await api('DELETE', `/api/super/cafes/${c!.cafe_id}/reject`, { as: env.people.super }), 200);
      assert.equal((await row<{ n: string }>(`SELECT COUNT(*) AS n FROM special_leave_types WHERE cafe_id = $1`, [c!.cafe_id]))!.n, '0');
    });

    test('the database refuses a bad kind, a missing or stray type id, another café\'s type, and a type used by a mismatched café', async () => {
      const who = await member();
      const mine = await makeType(env.cafe1, `DB ${nextYear()}`);
      const theirs = await makeType(env.cafe2, `DB other ${nextYear()}`);
      const insert = (kind: string, typeId: string | null) =>
        env.pool.query(
          `INSERT INTO leave_requests (cafe_id, user_id, leave_type, special_leave_type_id, start_date, end_date, days_requested)
           VALUES ($1, $2, $3, $4, '2031-01-01', '2031-01-01', 1)`, [env.cafe1, who.id, kind, typeId]);
      await assert.rejects(insert('bogus', null), /leave_requests_leave_type_check/);
      await assert.rejects(insert('special', null), /leave_requests_special_type_consistent/);
      await assert.rejects(insert('annual', mine), /leave_requests_special_type_consistent/);
      await assert.rejects(insert('special', theirs), /leave_requests_special_type_fk/);
      await insert('special', mine); // the one valid shape
    });

    test('the café-match trigger stops a write that names a different café than the session', async () => {
      const client = await env.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.cafe_id', $1, TRUE)`, [env.cafe1]);
        await assert.rejects(
          client.query(`INSERT INTO special_leave_types (cafe_id, name) VALUES ($1, 'Tripwire')`, [env.cafe2]),
          /cafe_id mismatch/,
        );
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    });
  });
}
