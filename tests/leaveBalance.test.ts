import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  balanceFor, debitLeave, refundLeave, refundDeletedLeave, lockMembershipForLeave, setBalance,
  pendingLeaveForOwner, pendingLeaveForManager, historyLeaveForOwner, historyLeaveForManager, allLeave,
  listRosterWithBalances, readMemberWithBalances, listProfilesWithBalances,
} from '../src/lib/leaveBalance';

function fakeTx() {
  const calls: { text: string; params?: unknown[] }[] = [];
  return {
    calls,
    async query(text: string, params?: unknown[]) {
      calls.push({ text, params });
      return { rows: [], rowCount: 0 };
    },
  };
}

test('balanceFor reads annual for annual and medical for anything else', () => {
  const row = { full_name: 'A', annual_leave_balance: 7, medical_leave_balance: 3 };
  assert.equal(balanceFor(row, 'annual'), 7);
  assert.equal(balanceFor(row, 'medical'), 3);
  assert.equal(balanceFor(row, 'other'), 3);
});

test('debit and refund pick the column by leave type and keep the parameter order', async () => {
  const tx = fakeTx();
  await debitLeave(tx, 'annual', 2, 'u1', 'c1');
  await refundLeave(tx, 'medical', 1, 'u2', 'c2');
  await refundLeave(tx, 'weird', 1, 'u2', 'c2');
  assert.match(tx.calls[0].text, /SET annual_leave_balance = annual_leave_balance - \$1/);
  assert.deepEqual(tx.calls[0].params, [2, 'u1', 'c1']);
  assert.match(tx.calls[1].text, /SET medical_leave_balance = medical_leave_balance \+ \$1/);
  assert.deepEqual(tx.calls[1].params, [1, 'u2', 'c2']);
  assert.match(tx.calls[2].text, /SET medical_leave_balance = medical_leave_balance \+ \$1/);
});

test('lockMembershipForLeave locks the membership row', async () => {
  const tx = fakeTx();
  await lockMembershipForLeave(tx, 'u1', 'c1');
  assert.match(tx.calls[0].text, /FOR UPDATE OF m/);
  assert.deepEqual(tx.calls[0].params, ['u1', 'c1']);
});

test('setBalance passes the employment fields in the same parameter order', async () => {
  const tx = fakeTx();
  await setBalance(tx, 'c1', 'u1', { annual_leave_balance: 5, medical_claim_balance: 12.5 });
  assert.deepEqual(tx.calls[0].params, [false, null, 5, null, false, null, null, '12.50', 'c1', 'u1']);
});

test('delete refund keeps the original SQL whitespace (byte-identical move)', async () => {
  const tx = fakeTx();
  await refundDeletedLeave(tx, 'annual', 1, 'u1', 'c1');
  assert.equal(
    tx.calls[0].text,
    `UPDATE cafe_memberships SET annual_leave_balance = annual_leave_balance + $1\n            WHERE user_id = $2 AND cafe_id = $3`,
  );
});

test('every projection helper runs on the client its caller passes in', async () => {
  const tx = fakeTx();
  await pendingLeaveForOwner(tx, 'c1');
  await pendingLeaveForManager(tx, 'c1', 'u1');
  await historyLeaveForOwner(tx, 'c1');
  await historyLeaveForManager(tx, 'c1');
  await allLeave(tx, 'c1');
  await listRosterWithBalances(tx, 'c1');
  await readMemberWithBalances(tx, 'c1', 'u1');
  await listProfilesWithBalances(tx, 'c1', true);
  await listProfilesWithBalances(tx, 'c1', false);
  assert.equal(tx.calls.length, 9);
  assert.deepEqual(tx.calls[1].params, ['c1', 'u1']);
  assert.deepEqual(tx.calls[6].params, ['u1', 'c1']);
  assert.doesNotMatch(tx.calls[0].text, /\$\{/);
});
