/** Leave: applying, the two-stage approval, cancel/delete, and the balance after each. */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { bookableDates, api, env, newMember, row, leaveYear, thisYear, remainingOf, type Person, type Role } from '../harness';
import { byId, expectStatus, refuse, stampIs, type Cell } from './util';
import { todayInSingapore } from '../../../src/lib/dateUtils';

type Status = 'pending_manager' | 'pending_owner' | 'approved' | 'rejected';
const STATUSES: Status[] = ['pending_manager', 'pending_owner', 'approved', 'rejected'];
const DAYS = 2;
const START_BALANCE = 14;

/** Remaining annual leave in the year these tests book into (see harness.remainingOf). */
export const annual = (userId: string): Promise<number> => remainingOf(userId, 'annual', leaveYear());

/** A leave request in the given status for a fresh requester. Remaining is derived, so a rejected request simply holds no days. */
export async function seedLeave(status: Status, role: Role = 'staff'): Promise<{ id: string; who: Person }> {
  const who = await newMember(role);
  const y = leaveYear();
  const r = await row<{ id: string }>(
    `INSERT INTO leave_requests (cafe_id, user_id, leave_type, start_date, end_date, days_requested, status,
                                 manager_action_by, owner_action_by, counted_year)
     VALUES ($1, $2, 'annual', $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [env.cafe1, who.id, `${y}-03-10`, `${y}-03-11`, DAYS, status,
      status === 'pending_owner' ? env.people.manager.id : null, status === 'approved' ? env.people.owner.id : null, y],
  );
  return { id: r!.id, who };
}

// PATCH {action} by [other staff, manager, owner] on a staff member's request.
const APPROVE: Record<Status, Cell[]> = {
  pending_manager: [403, 'ok:pending_owner', 'ok:approved'], pending_owner: [403, 403, 'ok:approved'],
  approved: [403, 409, 409], rejected: [403, 409, 409],
};
const REJECT: Record<Status, Cell[]> = {
  pending_manager: [403, 'ok:rejected', 'ok:rejected'], pending_owner: [403, 403, 'ok:rejected'],
  approved: [403, 409, 409], rejected: [403, 409, 409],
};
// DELETE by [the requester, other staff, manager, owner]; 200 removes the request.
const DELETE: Record<Status, number[]> = {
  pending_manager: [200, 403, 403, 200], pending_owner: [200, 403, 403, 200],
  approved: [403, 403, 403, 200], rejected: [403, 403, 403, 200],
};

export function leaveCases(): void {
  describe('leave: apply', () => {
    const START: [Role, string, string | null][] = [
      ['staff', 'pending_manager', null], ['part_timer', 'pending_manager', null],
      ['manager', 'pending_owner', null], ['owner', 'approved', 'self'],
    ];
    for (const [role, status, stamp] of START) {
      test(`${role} applies for 3 days -> ${status}, balance ${START_BALANCE} -> ${START_BALANCE - 3}`, async () => {
        const who = await newMember(role);
        const [start, end] = bookableDates(3);
        const r = await api('POST', '/api/leave-requests', { as: who, body: { leave_type: 'annual', start_date: start, end_date: end } });
        expectStatus(r, 201);
        const stored = await byId('leave_requests', r.json.request.id);
        assert.deepEqual([stored?.status, stored?.days_requested, stored?.is_retrospective], [status, 3, false]);
        stampIs(stored, 'owner_action_by', stamp === 'self' ? who.id : null);
        stampIs(stored, 'manager_action_by', null);
        assert.equal(await annual(who.id), START_BALANCE - 3);
      });
    }

    test('a start date in the past is flagged retrospective but still deducts, from the year it falls in', async () => {
      const who = await newMember('staff');
      // Yesterday (Singapore): in the past on every day of the year, including 1 to 6 January, and never before the allowed range.
      const yesterday = new Date(Date.parse(`${todayInSingapore()}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
      const y = Number(yesterday.slice(0, 4));
      const r = await api('POST', '/api/leave-requests', { as: who, body: { leave_type: 'annual', start_date: yesterday, end_date: yesterday } });
      expectStatus(r, 201);
      const stored = await byId('leave_requests', r.json.request.id);
      assert.deepEqual([stored?.is_retrospective, stored?.counted_year, stored?.carried_days], [true, y, 0]);
      assert.equal(await remainingOf(who.id, 'annual', y), START_BALANCE - 1);
      assert.equal(await remainingOf(who.id, 'annual', y + 1), START_BALANCE, 'the next year is untouched');
    });

    test('dates before 2026, before last year, or after next year are refused and leave nothing behind', async () => {
      const who = await newMember('staff');
      const y = thisYear();
      const ask = (start: string, end: string) => api('POST', '/api/leave-requests', { as: who, body: { leave_type: 'annual', start_date: start, end_date: end } });
      // The message names the allowed dates, which move with the calendar year, so it is checked by pattern, not pinned.
      for (const [start, end] of [['2025-12-30', '2026-01-02'], [`${y + 1}-12-30`, `${y + 2}-01-02`], ['2020-01-06', '2020-01-06']]) {
        const r = await ask(start, end);
        expectStatus(r, 400);
        assert.match(r.json.error, /^Leave dates must fall between \d{4}-01-01 and \d{4}-12-31$/);
      }
      assert.equal((await row<{ n: string }>(`SELECT COUNT(*) AS n FROM leave_requests WHERE user_id = $1`, [who.id]))!.n, '0');
    });

    // Medical leave gets the same refusal (tests/db/leave-entitlement.test.ts); over HTTP it first needs a certificate.
    test("next year's annual leave is refused until its 1 January, and leaves nothing behind", async () => {
      const who = await newMember('staff');
      const next = thisYear() + 1;
      const r = await api('POST', '/api/leave-requests', { as: who, body: { leave_type: 'annual', start_date: `${next}-04-06`, end_date: `${next}-04-07` } });
      expectStatus(r, 400);
      assert.equal(r.json.error, `${next} leave entitlement opens on 1 January ${next}.`);
      assert.equal((await row<{ n: string }>(`SELECT COUNT(*) AS n FROM leave_requests WHERE user_id = $1`, [who.id]))!.n, '0');
      assert.equal(await remainingOf(who.id, 'annual', next), START_BALANCE);
    });

    test('refusals leave the balance alone', async () => {
      const who = await newMember('staff');
      const y = leaveYear();
      const ask = (b: Record<string, unknown>) => api('POST', '/api/leave-requests', { as: who, body: { leave_type: 'annual', ...b } });
      refuse('leave POST | more days than the balance | by staff', await ask({ start_date: `${y}-05-01`, end_date: `${y}-05-20` }), 400); // 20 days > 14
      refuse('leave POST | end before start | by staff', await ask({ start_date: `${y}-05-05`, end_date: `${y}-05-01` }), 400);
      refuse('leave POST | bad start date | by staff', await ask({ start_date: 'soon', end_date: `${y}-05-01` }), 400);
      refuse('leave POST | unknown leave type | by staff', await api('POST', '/api/leave-requests', { as: who, body: { leave_type: 'sabbatical', start_date: `${y}-05-01`, end_date: `${y}-05-01` } }), 400);
      refuse('leave POST | medical leave type | by staff', await api('POST', '/api/leave-requests', { as: who, body: { leave_type: 'medical', start_date: `${y}-05-01`, end_date: `${y}-05-01` } }), 400);
      refuse('leave POST | signed out', await api('POST', '/api/leave-requests', { body: { leave_type: 'annual' } }), 401);
      assert.equal(await annual(who.id), START_BALANCE);
    });

    test('overlapping a pending or approved request is refused', async () => {
      const who = await newMember('staff');
      const y = leaveYear();
      const body = { leave_type: 'annual', start_date: `${y}-05-01`, end_date: `${y}-05-03` };
      expectStatus(await api('POST', '/api/leave-requests', { as: who, body }), 201);
      refuse('leave POST | overlaps an existing request | by staff', await api('POST', '/api/leave-requests', { as: who, body: { ...body, start_date: `${y}-05-03`, end_date: `${y}-05-04` } }), 400);
      assert.equal(await annual(who.id), START_BALANCE - 3);
    });
  });

  describe('leave: approve and reject', () => {
    for (const [action, table] of [['approve', APPROVE], ['reject', REJECT]] as const) {
      for (const from of STATUSES) {
        ['staff', 'manager', 'owner'].forEach((actor, i) => {
          const cell = table[from][i];
          test(`${action} from ${from} as ${actor} -> ${cell}`, async () => {
            const { id, who } = await seedLeave(from);
            const by = env.people[actor as 'staff' | 'manager' | 'owner'];
            const before = await annual(who.id);
            const r = await api('PATCH', `/api/leave-requests/${id}`, { as: by, body: { action } });
            const after = await byId('leave_requests', id);
            if (typeof cell === 'number') {
              refuse(`leave PATCH ${action} | from ${from} | by ${actor}`, r, cell);
              assert.equal(after?.status, from);
              assert.equal(await annual(who.id), before);
              return;
            }
            expectStatus(r, 200);
            const to = cell.slice(3);
            assert.equal(after?.status, to);
            assert.equal(r.json.request.status, to);
            const col = actor === 'manager' ? 'manager_action_by' : 'owner_action_by';
            stampIs(after, col, by.id);
            assert.ok(after?.[col.replace('_by', '_at')]);
            assert.equal(await annual(who.id), to === 'rejected' ? before + DAYS : before);
          });
        });
      }
    }

    test('a manager cannot act on their own request; an owner can', async () => {
      const own = await seedLeave('pending_manager', 'manager');
      for (const action of ['approve', 'reject']) {
        refuse(`leave PATCH ${action} | own pending_manager request | by mgr`, await api('PATCH', `/api/leave-requests/${own.id}`, { as: own.who, body: { action } }), 403);
      }
      assert.equal((await byId('leave_requests', own.id))?.status, 'pending_manager');
      const o = await seedLeave('pending_manager', 'owner');
      expectStatus(await api('PATCH', `/api/leave-requests/${o.id}`, { as: o.who, body: { action: 'approve' } }), 200);
      assert.equal((await byId('leave_requests', o.id))?.status, 'approved');
    });

    test('a manager cannot act on their own request at the owner stage', async () => {
      const own = await seedLeave('pending_owner', 'manager');
      const before = await annual(own.who.id);
      for (const action of ['approve', 'reject']) {
        refuse(`leave PATCH ${action} | own pending_owner request | by mgr`, await api('PATCH', `/api/leave-requests/${own.id}`, { as: own.who, body: { action } }), 403);
      }
      assert.equal((await byId('leave_requests', own.id))?.status, 'pending_owner');
      assert.equal(await annual(own.who.id), before);
    });

    test('bad action, unknown id, other cafe', async () => {
      const { id } = await seedLeave('pending_manager');
      refuse('leave PATCH | unknown action | by owner', await api('PATCH', `/api/leave-requests/${id}`, { as: env.people.owner, body: { action: 'maybe' } }), 400);
      refuse('leave PATCH | unknown id | by owner', await api('PATCH', `/api/leave-requests/00000000-0000-4000-8000-000000000000`, { as: env.people.owner, body: { action: 'approve' } }), 404);
      refuse('leave PATCH | other cafe | by owner2', await api('PATCH', `/api/leave-requests/${id}`, { as: env.people.owner2, body: { action: 'approve' } }), 404);
    });
  });

  describe('leave: cancel and delete', () => {
    for (const from of STATUSES) {
      ['requester', 'staff', 'manager', 'owner'].forEach((actor, i) => {
        const http = DELETE[from][i];
        test(`delete ${from} as ${actor} -> ${http}`, async () => {
          const { id, who } = await seedLeave(from);
          const by = actor === 'requester' ? who : env.people[actor as 'staff' | 'manager' | 'owner'];
          const before = await annual(who.id);
          const r = await api('DELETE', `/api/leave-requests/${id}`, { as: by });
          if (http === 200) expectStatus(r, http);
          else refuse(`leave DELETE | from ${from} | by ${actor}`, r, http);
          const gone = (await byId('leave_requests', id)) === undefined;
          assert.equal(gone, http === 200);
          // pending and approved requests hold days, so deleting one gives them back; a rejected one already did
          const refund = http === 200 && from !== 'rejected' ? DAYS : 0;
          assert.equal(await annual(who.id), before + refund);
        });
      });
    }

    test('unknown id is 404 and another cafe sees 404', async () => {
      const { id } = await seedLeave('pending_manager');
      refuse('leave DELETE | unknown id | by owner', await api('DELETE', `/api/leave-requests/00000000-0000-4000-8000-000000000000`, { as: env.people.owner }), 404);
      refuse('leave DELETE | other cafe | by owner2', await api('DELETE', `/api/leave-requests/${id}`, { as: env.people.owner2 }), 404);
    });
  });
}
