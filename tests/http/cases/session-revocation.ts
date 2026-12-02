/**
 * Session revocation reaches the two short-lived cookies too: the cafe picker cookie and a
 * super admin's view-as session. A bump of profiles.token_version (PIN reset, disable) must
 * make a retained copy of either one useless, and a view-as session lasts one hour.
 * Every person here is made fresh, so the shared fixtures' counters never move.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import { addMembership, api, env, newCafeWithOwner, newMember, PIN, row, serverJwtSecret, type Person, type Reply } from '../harness';
import { expectStatus, refuse } from './util';

const cookieOf = (r: Reply, name: string): string => {
  for (const c of r.headers.getSetCookie()) {
    const m = new RegExp(`^(${name}=[^;]+)`).exec(c);
    if (m) return m[1];
  }
  return '';
};

const bump = (id: string) => row(`UPDATE profiles SET token_version = token_version + 1 WHERE id = $1`, [id]);

function payloadOf(cookie: string): { iat: number; exp: number; [k: string]: unknown } {
  const jwt = cookie.slice(cookie.indexOf('=') + 1);
  return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
}

/** A fresh super admin (also owner of their own cafe, so they sign straight in). */
async function newSuperAdmin(): Promise<Person> {
  return (await newCafeWithOwner('active', { superAdmin: true })).owner;
}

/** A fresh super admin viewing as a fresh staff member of cafe one. Returns the view-as cookie. */
async function viewAs(): Promise<{ admin: Person; target: Person; cookie: string; reply: Reply }> {
  const admin = await newSuperAdmin();
  const target = await newMember('staff');
  const reply = await api('POST', `/api/super/cafes/${env.cafe1}/impersonate`, { as: admin, body: { userId: target.id } });
  expectStatus(reply, 200);
  const cookie = cookieOf(reply, 'cafeos_session');
  assert.ok(cookie, 'view-as should set a session cookie');
  return { admin, target, cookie, reply };
}

const stop = (cookie: string) => api('POST', '/api/auth/stop-impersonating', { cookie });

function expectSentToLogin(r: Reply): void {
  expectStatus(r, 303);
  assert.match(r.headers.get('location') ?? '', /\/login$/);
  const cleared = r.headers.getSetCookie().find((c) => c.startsWith('cafeos_session='));
  assert.ok(cleared && /^cafeos_session=;/.test(cleared), 'the session cookie should be cleared');
}

export function sessionRevocationCases(): void {
  describe('session revocation: cafe picker cookie', () => {
    test('a picker cookie kept from before a PIN reset is refused', async () => {
      const person = await newMember('staff', env.cafe1);
      await addMembership(person.id, env.cafe2, 'staff');
      const login = await api('POST', '/api/auth/login', { body: { phone: person.phone, pin: PIN } });
      const pick = cookieOf(login, 'cafeos_pick');
      assert.ok(pick);
      await bump(person.id); // what every PIN write does (src/lib/pinWrite.ts)
      const r = await api('POST', '/api/auth/select-cafe', { cookie: pick, body: { cafeId: env.cafe1 } });
      refuse('session revocation | select a cafe with a picker cookie from before a PIN reset', r, 401);
      assert.equal(cookieOf(r, 'cafeos_session'), '');
    });

    test('a picker cookie with no session counter in it is refused', async () => {
      // Picker cookies minted before this change carry no counter; they must fail closed.
      const person = await newMember('staff', env.cafe1);
      await addMembership(person.id, env.cafe2, 'staff');
      const old = await new SignJWT({ pick: true })
        .setProtectedHeader({ alg: 'HS256' }).setSubject(person.id).setIssuedAt().setExpirationTime('300s')
        .sign(new TextEncoder().encode(serverJwtSecret()));
      const r = await api('POST', '/api/auth/select-cafe', { cookie: `cafeos_pick=${old}`, body: { cafeId: env.cafe1 } });
      refuse('session revocation | select a cafe with a picker cookie that has no session counter', r, 401);
    });

    test('an unchanged picker cookie still works', async () => {
      const person = await newMember('staff', env.cafe1);
      await addMembership(person.id, env.cafe2, 'staff');
      const login = await api('POST', '/api/auth/login', { body: { phone: person.phone, pin: PIN } });
      expectStatus(await api('POST', '/api/auth/select-cafe', { cookie: cookieOf(login, 'cafeos_pick'), body: { cafeId: env.cafe1 } }), 200);
    });

    test('a picker cookie copied into the session cookie is not a session', async () => {
      // Both cookies are signed with the same key; only the pick flag tells them apart.
      const person = await newMember('staff', env.cafe1);
      await addMembership(person.id, env.cafe2, 'staff');
      const login = await api('POST', '/api/auth/login', { body: { phone: person.phone, pin: PIN } });
      const pick = cookieOf(login, 'cafeos_pick');
      assert.ok(pick);
      const cookie = `cafeos_session=${pick.slice(pick.indexOf('=') + 1)}`;
      const me = await api('GET', '/api/auth/me', { cookie });
      expectStatus(me, 200);
      assert.equal(me.json.user, null);
      refuse('session revocation | mint a Telegram link code with a picker cookie as the session', await api('POST', '/api/telegram-link', { cookie }), 401);
    });
  });

  describe('session revocation: a PIN reset racing a session exchange', () => {
    // The exchange routes (select-cafe, switch-cafe, stop-impersonating, impersonate) check the
    // counter, then sign. A PIN reset can commit in between. signFullSession must stamp the
    // counter the route checked, not re-read it, so the new session is born stale and refused.
    test('a session signed with the checked counter after a concurrent bump is refused', async () => {
      process.env.JWT_SECRET = serverJwtSecret();
      const { signFullSession } = await import('../../../src/lib/auth');
      const person = await newMember('staff', env.cafe1);
      const checked = (await row<{ token_version: number }>(`SELECT token_version FROM profiles WHERE id = $1`, [person.id]))!.token_version;
      const slug = (await row<{ slug: string }>(`SELECT slug FROM cafes WHERE id = $1`, [env.cafe1]))!.slug;
      await bump(person.id); // the PIN reset commits after the route's check, before signing
      const jwt = await signFullSession(person.id, env.cafe1, slug, 'staff', false, checked);
      assert.equal(payloadOf(`cafeos_session=${jwt}`).token_version, checked);
      const cookie = `cafeos_session=${jwt}`;
      refuse('session revocation | GET tasks | session minted with the counter checked before a PIN reset', await api('GET', '/api/tasks', { cookie }), 401);
      const me = await api('GET', '/api/auth/me', { cookie });
      expectStatus(me, 200);
      assert.equal(me.json.user, null);
    });

    test('select-cafe stamps the counter from the picker cookie it checked', async () => {
      const person = await newMember('staff', env.cafe1);
      await addMembership(person.id, env.cafe2, 'staff');
      await bump(person.id); // counter is now 1 before login, so a default of 0 would not pass
      const login = await api('POST', '/api/auth/login', { body: { phone: person.phone, pin: PIN } });
      const r = await api('POST', '/api/auth/select-cafe', { cookie: cookieOf(login, 'cafeos_pick'), body: { cafeId: env.cafe1 } });
      expectStatus(r, 200);
      assert.equal(payloadOf(cookieOf(r, 'cafeos_session')).token_version, 1);
    });
  });

  describe('session revocation: view-as session', () => {
    test('a view-as session lasts one hour, not seven days', async () => {
      const { cookie, reply } = await viewAs();
      const p = payloadOf(cookie);
      assert.equal(p.exp - p.iat, 60 * 60);
      const set = reply.headers.getSetCookie().find((c) => c.startsWith('cafeos_session='));
      assert.match(set ?? '', /Max-Age=3600(;|$)/);
    });

    test('a view-as session carries the admin\'s session counter', async () => {
      const { cookie, admin } = await viewAs();
      const p = payloadOf(cookie);
      assert.equal(p.impersonator_id, admin.id);
      assert.equal(p.impersonator_token_version, 0);
    });

    test('stopping a view-as session kept from before the admin\'s PIN reset sends them to sign in', async () => {
      const { admin, cookie } = await viewAs();
      await bump(admin.id);
      expectSentToLogin(await stop(cookie));
    });

    test('a view-as session is refused by cafe routes once the admin\'s counter moves', async () => {
      const { admin, cookie } = await viewAs();
      expectStatus(await api('GET', '/api/tasks', { cookie }), 200);
      await bump(admin.id);
      refuse('session revocation | GET tasks | view-as after the admin\'s counter moved', await api('GET', '/api/tasks', { cookie }), 401);
      const me = await api('GET', '/api/auth/me', { cookie });
      expectStatus(me, 200);
      assert.equal(me.json.user, null);
    });

    test('a view-as session is refused once the admin is no longer a super admin, or is disabled', async () => {
      const demoted = await viewAs();
      await row(`UPDATE profiles SET is_super_admin = FALSE WHERE id = $1`, [demoted.admin.id]);
      refuse('session revocation | GET tasks | view-as after the admin was demoted', await api('GET', '/api/tasks', { cookie: demoted.cookie }), 401);
      const disabled = await viewAs();
      await row(`UPDATE profiles SET is_active = FALSE WHERE id = $1`, [disabled.admin.id]);
      refuse('session revocation | GET tasks | view-as after the admin was disabled', await api('GET', '/api/tasks', { cookie: disabled.cookie }), 401);
    });

    test('a view-as session cannot be swapped for a normal seven-day session by switching cafe', async () => {
      const { target, cookie } = await viewAs();
      await addMembership(target.id, env.cafe2, 'staff');
      const r = await api('POST', '/api/auth/switch-cafe', { cookie, body: { cafeId: env.cafe2 } });
      refuse('session revocation | switch cafe while viewing as someone', r, 403);
      assert.equal(cookieOf(r, 'cafeos_session'), '');
    });

    test('a revoked view-as session is told to sign in when it tries to switch cafe', async () => {
      const { admin, target, cookie } = await viewAs();
      await addMembership(target.id, env.cafe2, 'staff');
      await bump(admin.id);
      const r = await api('POST', '/api/auth/switch-cafe', { cookie, body: { cafeId: env.cafe2 } });
      refuse('session revocation | switch cafe with a view-as session after the admin\'s counter moved', r, 401);
    });

    test('a revoked view-as session learns nothing about the person it viewed', async () => {
      // The admin check comes first, so a revoked admin cannot tell whether the target was disabled.
      const { admin, target, cookie } = await viewAs();
      await bump(admin.id);
      await row(`UPDATE profiles SET is_active = FALSE WHERE id = $1`, [target.id]);
      refuse('session revocation | GET tasks | view-as after the admin\'s counter moved and the person viewed was disabled', await api('GET', '/api/tasks', { cookie }), 401);
    });

    test('stopping an unchanged view-as session restores the admin', async () => {
      const { admin, cookie } = await viewAs();
      const r = await stop(cookie);
      expectStatus(r, 303);
      assert.match(r.headers.get('location') ?? '', /\/super$/);
      const restored = cookieOf(r, 'cafeos_session');
      const p = payloadOf(restored);
      assert.equal(p.sub, admin.id);
      assert.equal(p.impersonator_id, undefined);
    });
  });
}
