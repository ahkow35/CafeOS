import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  balanceFor, debitLeave, refundLeave, refundDeletedLeave, lockMembershipForLeave, setBalance,
  UnknownLeaveTypeError,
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

test('balanceFor reads annual for annual, medical for medical, nothing for special, and refuses anything else', () => {
  const row = { full_name: 'A', annual_leave_balance: 7, medical_leave_balance: 3 };
  assert.equal(balanceFor(row, 'annual'), 7);
  assert.equal(balanceFor(row, 'medical'), 3);
  assert.equal(balanceFor(row, 'special'), null);
  assert.throws(() => balanceFor(row, 'other'), UnknownLeaveTypeError);
});

test('debit and refund pick the column by leave type and keep the parameter order', async () => {
  const tx = fakeTx();
  await debitLeave(tx, 'annual', 2, 'u1', 'c1');
  await refundLeave(tx, 'medical', 1, 'u2', 'c2');
  assert.match(tx.calls[0].text, /SET annual_leave_balance = annual_leave_balance - \$1/);
  assert.deepEqual(tx.calls[0].params, [2, 'u1', 'c1']);
  assert.match(tx.calls[1].text, /SET medical_leave_balance = medical_leave_balance \+ \$1/);
  assert.deepEqual(tx.calls[1].params, [1, 'u2', 'c2']);
  assert.equal(tx.calls.length, 2);
});

test('special leave never reads or writes a balance, on submit, reject, cancel or delete', async () => {
  const tx = fakeTx();
  await debitLeave(tx, 'special', 3, 'u1', 'c1');
  await refundLeave(tx, 'special', 3, 'u1', 'c1');
  await refundDeletedLeave(tx, 'special', 3, 'u1', 'c1');
  assert.deepEqual(tx.calls, []);
});

test('an unknown leave type is refused everywhere, never treated as medical, and runs no SQL', async () => {
  const tx = fakeTx();
  await assert.rejects(debitLeave(tx, 'weird', 1, 'u1', 'c1'), UnknownLeaveTypeError);
  await assert.rejects(refundLeave(tx, 'weird', 1, 'u1', 'c1'), UnknownLeaveTypeError);
  await assert.rejects(refundDeletedLeave(tx, 'weird', 1, 'u1', 'c1'), UnknownLeaveTypeError);
  assert.deepEqual(tx.calls, []);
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
