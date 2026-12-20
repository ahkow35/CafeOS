/**
 * Phone+PIN auth with multi-tenant JWT session.
 *
 * Two cookies:
 *   cafeos_session — full session; carries sub, cafe_id, cafe_slug, role,
 *                    is_super_admin. 7-day rolling. Set after a user has
 *                    chosen their active cafe (or has only one / is super-only).
 *   cafeos_pick    — pre-selection token; 5 min. Set only when a user has
 *                    multiple destinations after login. Contains sub and
 *                    token_version (a PIN reset in those 5 minutes voids it).
 *
 * An impersonation ("view as") session lasts IMPERSONATION_MAX_AGE and carries
 * the super admin's own token_version; it dies when that admin's counter moves,
 * or the admin is disabled or demoted.
 *
 * Key helpers:
 *   requireTenantUser()        → TenantCtx  (needs active cafe, raises if suspended)
 *   requireSuperAdmin()        → SessionUser (is_super_admin=true, no cafe needed)
 *   requireOwnerInCafe(ctx)    → asserts role is 'owner'
 *   requireManagerInCafe(ctx)  → asserts role is 'manager' | 'owner'
 */

import { cookies } from 'next/headers';
import { SignJWT, jwtVerify } from 'jose';
import bcrypt from 'bcryptjs';
import { sql } from '@/lib/db';
import { listActiveMemberships, lookupRequestAccess, type MembershipRow } from '@/lib/cafeAccess';
import { attemptPin, LOCKOUT_MINUTES } from '@/lib/pinAttempts';
import type { TenantCtx } from '@/lib/db';
import type { MembershipRole } from '@/lib/validators';
type Role = MembershipRole; // local alias for SessionUser.role field

export type { TenantCtx };

export const SESSION_COOKIE = 'cafeos_session';
export const PICK_COOKIE = 'cafeos_pick';

export const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: process.env.NODE_ENV === 'production',
  path: '/',
} as const;

export const SESSION_COOKIE_MAX_AGE = 60 * 60 * 24 * 7; // 7 days
export const IMPERSONATION_MAX_AGE = 60 * 60;            // 1 hour
const PICK_COOKIE_MAX_AGE = 60 * 5;                      // 5 minutes
const BCRYPT_COST = 12;

export class AuthError extends Error {
  constructor(
    public code:
      | 'invalid_credentials'
      | 'locked'
      | 'inactive'
      | 'unauthorized'
      | 'forbidden'
      | 'no_active_membership'
      | 'cafe_suspended'
      | 'cafe_pending'
      | 'need_cafe_selection',
    message: string,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

// ─── types ────────────────────────────────────────────────────────────────────

export interface CafeInfo {
  id: string;
  slug: string;
  name: string;
  logo_url: string | null;
}

export interface MembershipInfo {
  cafe: CafeInfo;
  role: MembershipRole;
}

/** Shape of the full cafeos_session JWT payload. */
interface SessionClaims {
  sub: string;
  cafe_id: string | null;
  cafe_slug: string | null;
  role: MembershipRole | null;
  is_super_admin: boolean;
  impersonator_id?: string;
  // The impersonating super admin's token_version at sign time. Required when
  // impersonator_id is set; a missing value is treated as revoked.
  impersonator_token_version?: number;
  // Snapshot of profiles.token_version at sign time. A later bump (PIN reset /
  // global disable) makes this token stale and it is rejected on next request.
  token_version: number;
}

/** Shape of the cafeos_pick JWT payload (pre-selection). */
interface PickClaims {
  sub: string;
  pick: true;
  token_version: number;
}

export interface SessionUser {
  id: string;
  phone_e164: string;
  full_name: string;
  job_title: string | null;
  role: Role | null;        // role in active cafe; null for super-admin-only sessions
  annual_leave_balance: number;
  medical_leave_balance: number;
  medical_claim_balance: number;
  hourly_rate: number | null;
  is_active: boolean;
  is_super_admin: boolean;
  email: string | null;
  telegram_chat_id: string | null;
  active_cafe: CafeInfo | null;
  memberships: MembershipInfo[];
}

// ─── JWT helpers ──────────────────────────────────────────────────────────────

function getSecret(): Uint8Array {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 32) throw new Error('JWT_SECRET must be ≥32 characters');
  return new TextEncoder().encode(s);
}

async function signSessionJwt(claims: SessionClaims, maxAgeSeconds: number = SESSION_COOKIE_MAX_AGE): Promise<string> {
  return new SignJWT({
    cafe_id: claims.cafe_id,
    cafe_slug: claims.cafe_slug,
    role: claims.role,
    is_super_admin: claims.is_super_admin,
    token_version: claims.token_version,
    ...(claims.impersonator_id
      ? { impersonator_id: claims.impersonator_id, impersonator_token_version: claims.impersonator_token_version }
      : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.sub)
    .setIssuedAt()
    .setExpirationTime(`${maxAgeSeconds}s`)
    .sign(getSecret());
}

async function signPickJwt(sub: string, tokenVersion: number): Promise<string> {
  return new SignJWT({ pick: true, token_version: tokenVersion })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(`${PICK_COOKIE_MAX_AGE}s`)
    .sign(getSecret());
}

async function verifySessionJwt(token: string): Promise<SessionClaims | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret());
    // A pick token is signed with the same key; it is never a session.
    if (typeof payload.sub !== 'string' || payload.pick === true) return null;
    return {
      sub: payload.sub,
      cafe_id: (payload.cafe_id as string | null) ?? null,
      cafe_slug: (payload.cafe_slug as string | null) ?? null,
      role: (payload.role as MembershipRole | null) ?? null,
      is_super_admin: Boolean(payload.is_super_admin),
      impersonator_id: payload.impersonator_id as string | undefined,
      impersonator_token_version:
        typeof payload.impersonator_token_version === 'number' ? payload.impersonator_token_version : undefined,
      // Tokens minted before this field existed are treated as version 0, which
      // matches the pre-migration default so no one is force-logged-out on deploy.
      token_version: typeof payload.token_version === 'number' ? payload.token_version : 0,
    };
  } catch {
    return null;
  }
}

async function verifyPickJwt(token: string): Promise<PickClaims | null> {
  try {
    const { payload } = await jwtVerify(token, getSecret());
    if (typeof payload.sub !== 'string' || payload.pick !== true) return null;
    // Fail closed: a pick token without a counter cannot be checked for revocation.
    if (typeof payload.token_version !== 'number') return null;
    return { sub: payload.sub, pick: true, token_version: payload.token_version };
  } catch {
    return null;
  }
}

/** Middleware-safe: verifies JWT from raw token without DB access. */
export async function verifySessionToken(token: string | undefined): Promise<SessionClaims | null> {
  if (!token) return null;
  return verifySessionJwt(token);
}

// ─── PIN helpers ──────────────────────────────────────────────────────────────

export async function hashPin(pin: string): Promise<string> {
  return bcrypt.hash(pin, BCRYPT_COST);
}

export async function verifyPin(pin: string, hash: string): Promise<boolean> {
  return bcrypt.compare(pin, hash);
}

// ─── DB row types ─────────────────────────────────────────────────────────────

interface ProfileRow {
  id: string;
  phone_e164: string;
  full_name: string;
  pin_hash: string;
  failed_attempts: number;
  locked_until: string | null;
  is_active: boolean;
  is_super_admin: boolean;
  email: string | null;
  telegram_chat_id: string | null;
  token_version: number;
}

/** Café-scoped employment data, now sourced from cafe_memberships (Option A). */
interface Employment {
  job_title: string | null;
  annual_leave_balance: number;
  medical_leave_balance: number;
  medical_claim_balance: string;
  hourly_rate: string | null;
}

const NO_EMPLOYMENT: Employment = {
  job_title: null,
  annual_leave_balance: 0,
  medical_leave_balance: 0,
  medical_claim_balance: '0',
  hourly_rate: null,
};

// ─── login ────────────────────────────────────────────────────────────────────

export type LoginResult =
  | { kind: 'session'; user: SessionUser; token: string }
  | { kind: 'pick'; sub: string; pickToken: string; memberships: MembershipInfo[]; isSuperAdmin: boolean };

/**
 * Verify phone+PIN, return either a full session token (single destination) or
 * a short-lived pick token (multiple destinations). Route handlers consume this
 * to set the appropriate cookie(s).
 */
export async function login(phoneE164: string, pin: string): Promise<LoginResult> {
  const { rows } = await sql<ProfileRow>`
    SELECT id, phone_e164, full_name, pin_hash, failed_attempts,
           locked_until, is_active, is_super_admin, email, telegram_chat_id,
           token_version
      FROM profiles
     WHERE phone_e164 = ${phoneE164}
     LIMIT 1
  `;
  const row = rows[0];

  if (!row) {
    await bcrypt.compare(pin, '$2a$12$0000000000000000000000000000000000000000000000000000');
    throw new AuthError('invalid_credentials', 'Invalid phone or PIN');
  }

  if (!row.is_active) {
    throw new AuthError('inactive', 'This account is disabled. Contact your manager.');
  }

  const attempt = await attemptPin(row.id, pin, row.pin_hash);
  if (attempt.kind === 'missing') {
    throw new AuthError('invalid_credentials', 'Invalid phone or PIN');
  }
  if (attempt.kind === 'locked') {
    const when = attempt.lockedUntil
      ? `at ${attempt.lockedUntil.toLocaleTimeString()}`
      : `in ${LOCKOUT_MINUTES} minutes`;
    throw new AuthError('locked', `Too many wrong attempts. Try again ${when}.`);
  }
  if (attempt.kind === 'wrong') {
    if (attempt.lockedNow) {
      throw new AuthError('locked', `Too many wrong attempts. Try again in ${LOCKOUT_MINUTES} minutes.`);
    }
    throw new AuthError('invalid_credentials', 'Invalid phone or PIN');
  }

  // Fetch active memberships (with café-scoped employment for the active seat).
  const memRows = await listActiveMemberships(row.id);

  const memberships: MembershipInfo[] = memRows.map((m) => ({
    cafe: { id: m.cafe_id, slug: m.cafe_slug, name: m.cafe_name, logo_url: m.cafe_logo_url },
    role: m.role,
  }));

  // Determine destinations: memberships ∪ (super-admin implicit /super seat)
  const destinations = memberships.length;

  if (!row.is_super_admin && destinations === 0) {
    throw new AuthError('no_active_membership', 'No active cafe membership. Contact your owner.');
  }

  // One destination → issue full session immediately.
  if (destinations === 1 && !row.is_super_admin) {
    const m = memberships[0];
    const token = await signSessionJwt({
      sub: row.id,
      cafe_id: m.cafe.id,
      cafe_slug: m.cafe.slug,
      role: m.role,
      is_super_admin: false,
      token_version: row.token_version,
    });
    return { kind: 'session', user: buildUser(row, m.cafe, m.role, memberships, employmentOf(memRows[0])), token };
  }

  // Super admin with exactly one cafe — land them there (they can visit /super later).
  if (row.is_super_admin && destinations === 1) {
    const m = memberships[0];
    const token = await signSessionJwt({
      sub: row.id,
      cafe_id: m.cafe.id,
      cafe_slug: m.cafe.slug,
      role: m.role,
      is_super_admin: true,
      token_version: row.token_version,
    });
    return { kind: 'session', user: buildUser(row, m.cafe, m.role, memberships, employmentOf(memRows[0])), token };
  }

  // Super admin with zero cafe memberships — land at /super with no cafe context.
  if (row.is_super_admin && destinations === 0) {
    const token = await signSessionJwt({
      sub: row.id,
      cafe_id: null,
      cafe_slug: null,
      role: null,
      is_super_admin: true,
      token_version: row.token_version,
    });
    return { kind: 'session', user: buildUser(row, null, null, [], NO_EMPLOYMENT), token };
  }

  // Multiple destinations → issue pick token; caller sets cafeos_pick cookie.
  const pickToken = await signPickJwt(row.id, row.token_version);
  return { kind: 'pick', sub: row.id, pickToken, memberships, isSuperAdmin: row.is_super_admin };
}

function buildUser(
  row: ProfileRow,
  cafe: CafeInfo | null,
  role: MembershipRole | null,
  memberships: MembershipInfo[],
  employment: Employment,
): SessionUser {
  return {
    id: row.id,
    phone_e164: row.phone_e164,
    full_name: row.full_name,
    job_title: employment.job_title,
    role,
    annual_leave_balance: employment.annual_leave_balance,
    medical_leave_balance: employment.medical_leave_balance,
    medical_claim_balance: Number(employment.medical_claim_balance),
    hourly_rate: employment.hourly_rate === null ? null : Number(employment.hourly_rate),
    is_active: row.is_active,
    is_super_admin: row.is_super_admin,
    email: row.email,
    telegram_chat_id: row.telegram_chat_id,
    active_cafe: cafe,
    memberships,
  };
}

/** Pull the café-scoped employment fields off a membership row. */
function employmentOf(m: MembershipRow): Employment {
  return {
    job_title: m.job_title,
    annual_leave_balance: m.annual_leave_balance,
    medical_leave_balance: m.medical_leave_balance,
    medical_claim_balance: m.medical_claim_balance,
    hourly_rate: m.hourly_rate,
  };
}

// ─── session reading ──────────────────────────────────────────────────────────

async function getSessionClaimsFromCookies(): Promise<SessionClaims | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return verifySessionJwt(token);
}

async function getPickClaimsFromCookies(): Promise<PickClaims | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(PICK_COOKIE)?.value;
  if (!token) return null;
  return verifyPickJwt(token);
}

/**
 * For an impersonation session: is the super admin behind it still entitled to it?
 * The admin must still exist, be active, be a super admin, and have the same
 * token_version as when the session was minted. Non-impersonation sessions pass.
 */
export async function impersonatorStillValid(claims: SessionClaims): Promise<boolean> {
  if (!claims.impersonator_id) return true;
  if (claims.impersonator_token_version === undefined) return false;
  const { rows } = await sql<{ is_active: boolean; is_super_admin: boolean; token_version: number }>`
    SELECT is_active, is_super_admin, token_version
      FROM profiles
     WHERE id = ${claims.impersonator_id}
     LIMIT 1
  `;
  const admin = rows[0];
  return Boolean(
    admin && admin.is_active && admin.is_super_admin && admin.token_version === claims.impersonator_token_version,
  );
}

/** Full user including membership list. Used by /api/auth/me. */
export async function getCurrentUser(): Promise<SessionUser | null> {
  const claims = await getSessionClaimsFromCookies();
  if (!claims) return null;

  const { rows } = await sql<ProfileRow>`
    SELECT id, phone_e164, full_name, '' AS pin_hash,
           0 AS failed_attempts, NULL AS locked_until,
           is_active, is_super_admin, email, telegram_chat_id, token_version
      FROM profiles
     WHERE id = ${claims.sub}
     LIMIT 1
  `;
  const row = rows[0];
  if (!row || !row.is_active) return null;
  // Session revocation: a bumped token_version (PIN reset / disable) invalidates
  // any token minted before the bump.
  if (row.token_version !== claims.token_version) return null;
  if (!(await impersonatorStillValid(claims))) return null;

  const memRows = await listActiveMemberships(row.id);
  const memberships: MembershipInfo[] = memRows.map((m) => ({
    cafe: { id: m.cafe_id, slug: m.cafe_slug, name: m.cafe_name, logo_url: m.cafe_logo_url },
    role: m.role,
  }));

  const activeMemRow = claims.cafe_id
    ? memRows.find((m) => m.cafe_id === claims.cafe_id) ?? null
    : null;
  const activeCafe: CafeInfo | null = activeMemRow
    ? { id: activeMemRow.cafe_id, slug: activeMemRow.cafe_slug, name: activeMemRow.cafe_name, logo_url: activeMemRow.cafe_logo_url }
    : null;
  const activeRole: MembershipRole | null = activeMemRow?.role ?? null;
  const employment = activeMemRow ? employmentOf(activeMemRow) : NO_EMPLOYMENT;

  return buildUser(row, activeCafe, activeRole, memberships, employment);
}

// ─── route-level guards ───────────────────────────────────────────────────────

export async function requireUser(): Promise<SessionUser> {
  const u = await getCurrentUser();
  if (!u) throw new AuthError('unauthorized', 'Not signed in');
  return u;
}

/**
 * The primary guard for all tenant-scoped route handlers.
 * Returns a TenantCtx with cafeId, cafeSlug, role, isSuperAdmin.
 * Throws if:
 *   - No session
 *   - Session has no active cafe (super-admin-only sessions need requireSuperAdmin instead)
 *   - The membership is no longer active or cafe is suspended
 */
export async function requireTenantUser(): Promise<TenantCtx> {
  const claims = await getSessionClaimsFromCookies();
  if (!claims) throw new AuthError('unauthorized', 'Not signed in');
  if (!claims.cafe_id || !claims.cafe_slug || !claims.role) {
    throw new AuthError('need_cafe_selection', 'No active cafe — go to /login/select');
  }

  // Re-validate everything live on each request — the JWT is only a claim, the DB
  // is truth. Catches: global account disable, session revocation (token_version
  // bump), café-scoped employment disable, membership removal, café suspension.
  // A revoked view-as session is refused first, so it learns nothing about the target.
  if (!(await impersonatorStillValid(claims))) {
    throw new AuthError('unauthorized', 'Your session has expired. Please sign in again.');
  }
  const membership = await lookupRequestAccess(claims.sub, claims.cafe_id);
  if (!membership) {
    throw new AuthError('no_active_membership', 'Your membership in this cafe is no longer active');
  }
  if (!membership.is_active) {
    throw new AuthError('inactive', 'This account is disabled. Contact your manager.');
  }
  if (membership.token_version !== claims.token_version) {
    throw new AuthError('unauthorized', 'Your session has expired. Please sign in again.');
  }
  if (!membership.employment_active) {
    throw new AuthError('no_active_membership', 'Your access to this cafe has been disabled');
  }
  if (membership.cafe_status === 'suspended') {
    throw new AuthError('cafe_suspended', 'This cafe has been suspended');
  }
  if (membership.cafe_status === 'pending') {
    throw new AuthError('cafe_pending', 'This cafe is pending approval');
  }

  return {
    userId: claims.sub,
    cafeId: claims.cafe_id,
    cafeSlug: claims.cafe_slug,
    role: membership.role, // re-read from DB — JWT role could be stale after role change
    isSuperAdmin: claims.is_super_admin,
    impersonatorId: claims.impersonator_id,
  };
}

export async function requireSuperAdmin(): Promise<SessionUser> {
  const claims = await getSessionClaimsFromCookies();
  if (!claims) throw new AuthError('unauthorized', 'Not signed in');
  if (!claims.is_super_admin) throw new AuthError('forbidden', 'Super admin access required');
  const u = await getCurrentUser();
  if (!u) throw new AuthError('unauthorized', 'Not signed in');
  // The JWT claim is only a cheap early-out; the DB is the source of truth.
  // A super admin revoked after their token was issued must lose access immediately.
  if (!u.is_super_admin) throw new AuthError('forbidden', 'Super admin access required');
  return u;
}

export function requireOwnerInCafe(ctx: TenantCtx): void {
  if (ctx.role !== 'owner') {
    throw new AuthError('forbidden', 'Owner access required');
  }
}

export function requireManagerInCafe(ctx: TenantCtx): void {
  if (ctx.role !== 'manager' && ctx.role !== 'owner') {
    throw new AuthError('forbidden', 'Manager or owner access required');
  }
}

export function requireSelfOrManagerInCafe(ctx: TenantCtx, targetUserId: string): void {
  if (ctx.userId === targetUserId) return;
  if (ctx.role === 'manager' || ctx.role === 'owner') return;
  throw new AuthError('forbidden', 'Not allowed');
}

// ─── token signing helpers exposed for select-cafe / switch-cafe routes ───────

export async function signFullSession(
  sub: string,
  cafeId: string | null,
  cafeSlug: string | null,
  role: MembershipRole | null,
  isSuperAdmin: boolean,
  // The session counter the caller already checked (from the verified cookie, or read in
  // the same query that authorized the exchange). Never re-read here: a PIN reset that
  // commits between the caller's check and signing would otherwise be stamped into a
  // fresh 7-day session that survives it. A stale value makes the token die at once.
  tokenVersion: number,
  impersonator?: { id: string; tokenVersion: number },
  maxAgeSeconds: number = SESSION_COOKIE_MAX_AGE,
): Promise<string> {
  return signSessionJwt(
    {
      sub,
      cafe_id: cafeId,
      cafe_slug: cafeSlug,
      role,
      is_super_admin: isSuperAdmin,
      impersonator_id: impersonator?.id,
      impersonator_token_version: impersonator?.tokenVersion,
      token_version: tokenVersion,
    },
    maxAgeSeconds,
  );
}

/** Read and verify the pick cookie — used by /api/auth/select-cafe. */
export async function getPickClaims(): Promise<PickClaims | null> {
  return getPickClaimsFromCookies();
}

/**
 * Read and verify the raw session claims (including impersonator_id) without the
 * membership/DB checks in requireTenantUser. Used by /api/super/stop-impersonating,
 * which must inspect an impersonation session whose is_super_admin claim is false.
 */
export async function getSessionClaims(): Promise<SessionClaims | null> {
  return getSessionClaimsFromCookies();
}

// Legacy compat aliases — used by existing /api/admin/* routes until Phase D rewrites them.
export async function requireOwner(): Promise<SessionUser> {
  const u = await requireUser();
  if (u.role !== 'owner') throw new AuthError('forbidden', 'Owner access required');
  return u;
}

export async function requireManager(): Promise<SessionUser> {
  const u = await requireUser();
  if (u.role !== 'manager' && u.role !== 'owner') {
    throw new AuthError('forbidden', 'Manager or owner access required');
  }
  return u;
}

export async function requireSelfOrManager(targetUserId: string): Promise<SessionUser> {
  const u = await requireUser();
  if (u.id === targetUserId) return u;
  if (u.role === 'manager' || u.role === 'owner') return u;
  throw new AuthError('forbidden', 'Not allowed');
}
