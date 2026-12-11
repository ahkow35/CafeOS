/**
 * signFullSession stamps the session counter the caller passes in and reads nothing
 * from the database. A route checks the incoming cookie's counter, then signs; if the
 * signer re-read the counter, a PIN reset committing in between would be stamped into
 * a fresh 7-day session that survives the reset (Codex cross-review, round 1).
 *
 * No database here on purpose: with no DATABASE_URL set, any query would throw.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET ??= 'unit-test-secret-unit-test-secret-0123456789';

function payloadOf(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
}

test('signFullSession stamps the caller-supplied token_version without a database read', async () => {
  const { signFullSession } = await import('../src/lib/auth');
  const sub = '11111111-1111-4111-8111-111111111111';
  const p = payloadOf(await signFullSession(sub, null, null, null, false, 7));
  assert.equal(p.sub, sub);
  assert.equal(p.token_version, 7);
  assert.equal(p.impersonator_token_version, undefined);
});

test('signFullSession keeps the target and impersonator counters apart', async () => {
  const { signFullSession } = await import('../src/lib/auth');
  const p = payloadOf(await signFullSession(
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'cafe', 'staff', false,
    3, { id: '33333333-3333-4333-8333-333333333333', tokenVersion: 9 }, 3600,
  ));
  assert.equal(p.token_version, 3);
  assert.equal(p.impersonator_token_version, 9);
  assert.equal((p.exp as number) - (p.iat as number), 3600);
});
