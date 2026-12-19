import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SPECIAL_LEAVE_TYPES, parseSpecialLeaveTypeName, seedDefaultSpecialLeaveTypes, isUuid,
} from '../src/lib/specialLeave';
import { isValidOwnAttachmentUrl } from '../src/lib/storage';
import { leaveTypeLabel } from '../src/lib/workflows/labels';
import { ValidationError } from '../src/lib/validators';

const HOST = 'https://abc.public.blob.vercel-storage.com';
const CAFE = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';

test('a new cafe is seeded with Compassionate and Hospitalisation, scoped to that cafe', async () => {
  const calls: { text: string; params?: unknown[] }[] = [];
  await seedDefaultSpecialLeaveTypes(
    { async query(text: string, params?: unknown[]) { calls.push({ text, params }); return { rows: [], rowCount: 0 }; } } as never,
    CAFE,
  );
  assert.deepEqual(DEFAULT_SPECIAL_LEAVE_TYPES, ['Compassionate', 'Hospitalisation']);
  assert.deepEqual(calls.map((c) => c.params), [[CAFE, 'Compassionate'], [CAFE, 'Hospitalisation']]);
});

test('type names are trimmed, required and at most 60 characters', () => {
  assert.equal(parseSpecialLeaveTypeName('  Marriage '), 'Marriage');
  assert.throws(() => parseSpecialLeaveTypeName(''), ValidationError);
  assert.throws(() => parseSpecialLeaveTypeName('   '), ValidationError);
  assert.throws(() => parseSpecialLeaveTypeName(5), ValidationError);
  assert.throws(() => parseSpecialLeaveTypeName('x'.repeat(61)), ValidationError);
  assert.equal(parseSpecialLeaveTypeName('x'.repeat(60)).length, 60);
});

test('isUuid accepts a uuid and nothing else', () => {
  assert.equal(isUuid(CAFE), true);
  assert.equal(isUuid('nope'), false);
  assert.equal(isUuid(null), false);
});

test('a special-leave document must sit in the special-leave path of the caller own cafe and user', () => {
  const ok = `${HOST}/special-leave-documents/${CAFE}/${USER}/1-doc.pdf`;
  assert.equal(isValidOwnAttachmentUrl('special-leave-doc', ok, CAFE, USER), true);
  assert.equal(isValidOwnAttachmentUrl('special-leave-doc', `${HOST}/medical-certificates/${CAFE}/${USER}/1-mc.pdf`, CAFE, USER), false);
  assert.equal(isValidOwnAttachmentUrl('medical-cert', ok, CAFE, USER), false);
  assert.equal(isValidOwnAttachmentUrl('special-leave-doc', ok, CAFE, '33333333-3333-4333-8333-333333333333'), false);
});

test('leave history labels: special leave shows its type name, also a retired one', () => {
  assert.equal(leaveTypeLabel({ leave_type: 'annual' }), 'Annual Leave');
  assert.equal(leaveTypeLabel({ leave_type: 'medical' }), 'Medical Leave');
  assert.equal(leaveTypeLabel({ leave_type: 'special', special_leave_type_name: 'Compassionate' }), 'Special leave · Compassionate');
});
