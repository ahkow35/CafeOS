import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  balanceKind, placeLeave, lockLeaveWrite, setEmployment, assertCutover, adjustBalance,
  UnknownLeaveTypeError, LeaveUnavailableError, ActorChangedError, type LockedMember,
} from '../src/lib/leaveBalance';

function fakeTx(answers: Record<string, unknown[]> = {}) {
  const calls: { text: string; params?: unknown[] }[] = [];
  return {
    calls,
    async query(text: string, params?: unknown[]) {
      calls.push({ text, params });
      const hit = Object.keys(answers).find((k) => text.includes(k));
      const rows = hit ? (answers[hit] as never[]) : [];
      return { rows, rowCount: rows.length };
    },
  };
}

const member: LockedMember = {
  membershipId: 'm1', userId: 'u1', fullName: 'A', status: 'active', employmentActive: true,
  terms: { role: 'staff', startDate: null, annualEntitlement: null, medicalEntitlement: null },
};

test('balanceKind: annual and medical draw on a balance, special on none, anything else is refused (never guessed to be medical)', () => {
  assert.equal(balanceKind('annual'), 'annual');
  assert.equal(balanceKind('medical'), 'medical');
  assert.equal(balanceKind('special'), null);
  assert.throws(() => balanceKind('other'), UnknownLeaveTypeError);
});

test('special leave reads and writes no balance: placing it runs no SQL', async () => {
  const tx = fakeTx();
  const p = await placeLeave(tx, { cafeId: 'c1', member, leaveType: 'special', startDate: '2026-12-22', endDate: '2026-12-23', days: 2, today: '2026-12-20' });
  assert.deepEqual(p, { countedYear: 2026, carriedDays: 0 });
  assert.deepEqual(tx.calls, []);
});

test("special leave has no entitlement, so next year's dates are not held back to 1 January", async () => {
  const tx = fakeTx();
  const p = await placeLeave(tx, { cafeId: 'c1', member, leaveType: 'special', startDate: '2027-01-04', endDate: '2027-01-04', days: 1, today: '2026-12-20' });
  assert.deepEqual(p, { countedYear: 2027, carriedDays: 0 });
});

test("next year's medical leave is refused before any SQL runs", async () => {
  const tx = fakeTx();
  await assert.rejects(placeLeave(tx, { cafeId: 'c1', member, leaveType: 'medical', startDate: '2027-04-06', endDate: '2027-04-07', days: 2, today: '2026-12-20' }), /2027 leave entitlement opens on 1 January 2027/);
  assert.deepEqual(tx.calls, []);
});

test('an unknown leave type is refused and runs no SQL', async () => {
  const tx = fakeTx();
  await assert.rejects(placeLeave(tx, { cafeId: 'c1', member, leaveType: 'weird', startDate: '2026-12-22', endDate: '2026-12-22', days: 1, today: '2026-12-20' }), UnknownLeaveTypeError);
  assert.deepEqual(tx.calls, []);
});

test('dates outside the allowed range are refused before any balance is read', async () => {
  const tx = fakeTx();
  await assert.rejects(placeLeave(tx, { cafeId: 'c1', member, leaveType: 'annual', startDate: '2025-12-30', endDate: '2026-01-02', days: 4, today: '2026-12-20' }), /between 2026-01-01 and 2027-12-31/);
  assert.deepEqual(tx.calls, []);
});

test('the lock order is: cut-over check, café row (shared), memberships in id order (FOR UPDATE)', async () => {
  const tx = fakeTx({ 'FROM leave_cutover': [{ '?column?': 1 }], 'FOR SHARE': [{ status: 'active' }], 'FROM cafe_memberships m': [] });
  await lockLeaveWrite(tx, 'c1', ['u2', 'u1', 'u2']);
  assert.match(tx.calls[0].text, /leave_cutover/);
  assert.match(tx.calls[1].text, /FROM cafes WHERE id = \$1 FOR SHARE/);
  assert.match(tx.calls[2].text, /ORDER BY m\.id\s+FOR UPDATE OF m/);
  assert.deepEqual(tx.calls[2].params, ['c1', ['u2', 'u1']]);
  assert.equal(tx.calls.length, 3);
});

test('with no cut-over record every leave write is refused and nothing else runs', async () => {
  const tx = fakeTx();
  await assert.rejects(assertCutover(tx), LeaveUnavailableError);
  await assert.rejects(lockLeaveWrite(tx, 'c1', ['u1']), LeaveUnavailableError);
  assert.equal(tx.calls.length, 2);
});

test('the acting user is re-checked after the locks', async () => {
  const row = (role: string, status = 'active') => ({ id: 'm1', user_id: 'u1', full_name: 'A', status, employment_active: true, role, start_date: null, annual_entitlement: null, medical_entitlement: null });
  const cafe = { 'FOR SHARE': [{ status: 'active' }] };
  const ok = fakeTx({ ...cafe, 'FROM leave_cutover': [{ x: 1 }], 'FROM cafe_memberships m': [row('owner')] });
  assert.ok((await lockLeaveWrite(ok, 'c1', ['u1'], { userId: 'u1', role: 'owner' })).get('u1'));
  const demoted = fakeTx({ ...cafe, 'FROM leave_cutover': [{ x: 1 }], 'FROM cafe_memberships m': [row('staff')] });
  await assert.rejects(lockLeaveWrite(demoted, 'c1', ['u1'], { userId: 'u1', role: 'owner' }), ActorChangedError);
  const gone = fakeTx({ ...cafe, 'FROM leave_cutover': [{ x: 1 }], 'FROM cafe_memberships m': [] });
  await assert.rejects(lockLeaveWrite(gone, 'c1', ['u1'], { userId: 'u1', role: 'owner' }), ActorChangedError);
  const suspended = fakeTx({ 'FOR SHARE': [{ status: 'suspended' }], 'FROM leave_cutover': [{ x: 1 }], 'FROM cafe_memberships m': [row('owner')] });
  await assert.rejects(lockLeaveWrite(suspended, 'c1', ['u1'], { userId: 'u1', role: 'owner' }), ActorChangedError);
  assert.ok(!suspended.calls.some((c) => /FROM cafe_memberships m/.test(c.text)), 'a suspended café stops the write before any membership is locked');
});

test('setEmployment passes the employment fields in a fixed parameter order and no longer touches leave balances', async () => {
  const tx = fakeTx();
  await setEmployment(tx, 'c1', 'u1', { medical_claim_balance: 12.5 });
  assert.deepEqual(tx.calls[0].params, [false, null, '12.50', false, null, null, 'c1', 'u1']);
  assert.doesNotMatch(tx.calls[0].text, /leave_balance/);
});

test('an owner adjustment writes the change and its audit row in the same transaction', async () => {
  const tx = fakeTx({ 'FROM cafes WHERE id': [{ default_annual_entitlement: 14, default_medical_entitlement: 14, carry_forward_months: 3 }] });
  const year = await adjustBalance(tx, { cafeId: 'c1', member, kind: 'annual', change: -2, today: '2027-05-05' });
  assert.equal(year, 2027);
  const texts = tx.calls.map((c) => c.text);
  assert.ok(texts.some((t) => /UPDATE leave_years SET adjustment = adjustment \+ \$5/.test(t)));
  const audit = tx.calls.find((c) => /INSERT INTO audit_log/.test(c.text))!;
  assert.deepEqual(audit.params, ['c1', 'm1', 'u1', 2027, 'annual', -2]);
});
