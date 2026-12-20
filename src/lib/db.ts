/**
 * Postgres client for Neon (Vercel Postgres).
 *
 *   sql`SELECT ... FROM profiles WHERE id = ${id}`        // pooled, fire-and-forget read
 *   await withTx(actorId, async (tx) => {                 // transactional write with audit context
 *     await tx`UPDATE leave_requests SET status = ${s} WHERE id = ${id}`;
 *   });
 *   await withTenantTx(ctx, async (tx) => {               // tenant-scoped write (preferred)
 *     await tx`UPDATE timesheets SET status = ${s} WHERE id = ${id} AND cafe_id = ${ctx.cafeId}`;
 *   });
 *
 * Both *Tx helpers run SET LOCAL (transaction-scoped) GUCs so audit triggers can tag
 * audit_log rows with actor_id, cafe_id, and impersonator_id automatically.
 * GUCs are set via set_config() to avoid manual string escaping.
 *
 * ── Local dev override ──────────────────────────────────────────────────────
 * @vercel/postgres only speaks Neon's websocket wire protocol, so it can't reach
 * a plain local Postgres. When LOCAL_PG_URL is set (and we're not in production),
 * `sql`, `query`, and the connect() behind withTx/withPlainTx/withTenantTx are
 * backed by a `pg` Pool on that URL instead — same call shapes, same tagged
 * template, same {rows, rowCount}. See docs/LOCAL_DEV.md. Unset, production
 * behaviour is byte-for-byte unchanged.
 */

import { sql as vercelSql, db as vercelDb } from '@vercel/postgres';
import { Pool } from 'pg';
import type { VercelPoolClient } from '@vercel/postgres';
import type { MembershipRole } from '@/lib/validators';

const localPgUrl = process.env.LOCAL_PG_URL;

if (localPgUrl && process.env.NODE_ENV === 'production') {
  throw new Error(
    'LOCAL_PG_URL is set with NODE_ENV=production. LOCAL_PG_URL is a dev-only ' +
      'escape hatch for talking to a local Postgres instead of Neon — it must ' +
      'never be set in production. Unset it.',
  );
}

const localPool = localPgUrl ? new Pool({ connectionString: localPgUrl }) : null;

/** Tagged-template shim matching @vercel/postgres's `sql` call shape. */
function localSql(strings: TemplateStringsArray, ...values: unknown[]) {
  let text = strings[0];
  for (let i = 0; i < values.length; i++) {
    text += `$${i + 1}${strings[i + 1]}`;
  }
  return localPool!.query(text, values);
}

export const sql: typeof vercelSql = localPool ? (localSql as unknown as typeof vercelSql) : vercelSql;

/**
 * Every transaction the app opens marks itself with this transaction-local setting. The leave cut-over
 * (db/migrations/2026-12-20-leave-cutover.sql) installs a trigger that refuses a change to a legacy leave
 * balance or a role unless the mark is set: the old app cannot set it, this one always does.
 */
const MARK_CUTOVER = `SELECT set_config('cafeos.cutover', 'on', TRUE)`;

async function connect(): Promise<VercelPoolClient> {
  if (localPool) return (await localPool.connect()) as unknown as VercelPoolClient;
  return vercelDb.connect();
}

/**
 * Patterns that mean "we could not talk to the database", as opposed to "the query
 * was wrong". Matched on the message because Neon's HTTP driver reports connection
 * and auth failures with an empty SQLSTATE `code` — the 2026-08-06 outage surfaced as
 * `NeonDbError: password authentication failed for user 'neondb_owner'` with
 * `code: ''`, so code-based detection alone would have missed it.
 */
const DB_UNAVAILABLE_PATTERNS = [
  /password authentication failed/i,
  /role .+ does not exist/i,
  /database .+ does not exist/i,
  /could not connect/i,
  /connection (refused|reset|closed|terminated|timeout)/i,
  /fetch failed/i,
  /too many connections/i,
  /(missing|invalid)_connection_string/i,
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN/,
];

/**
 * True when an error means the database was unreachable — a deploy/infrastructure
 * problem the caller should surface as 503, not as a generic 500. A malformed query
 * or a missing column is a code bug and deliberately does NOT match.
 */
export function isDbUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;

  const code = (err as { code?: unknown }).code;

  // Prefer SQLSTATE when the driver supplies a real one: class 08 = connection exception,
  // 28 = invalid authorization, 53300 = too many connections, 57P03 = cannot connect now.
  // Only a 5-character SQLSTATE may decide the answer outright — @vercel/postgres also
  // puts word codes here ('invalid_connection_string'), and treating those as SQLSTATE
  // wrongly classified a misconfigured database as a code bug.
  if (typeof code === 'string' && /^[0-9A-Za-z]{5}$/.test(code)) {
    return code.startsWith('08') || code.startsWith('28') || code === '53300' || code === '57P03';
  }

  const text = `${err.name}: ${err.message}${typeof code === 'string' ? ` ${code}` : ''}`;
  return DB_UNAVAILABLE_PATTERNS.some((re) => re.test(text));
}

export interface TenantCtx {
  userId: string;
  cafeId: string;
  cafeSlug: string;
  role: MembershipRole;
  isSuperAdmin: boolean;
  impersonatorId?: string; // set when a super admin is "viewing as" another user
}

export async function withTx<T>(
  actorId: string,
  fn: (client: VercelPoolClient) => Promise<T>,
): Promise<T> {
  const client = await connect();
  try {
    await client.query('BEGIN');
    await client.query(MARK_CUTOVER);
    await client.query(`SELECT set_config('app.actor_id', $1, TRUE)`, [actorId]);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Plain transaction with no audit GUCs — for unauthenticated flows (e.g. /api/start
 * self-serve onboarding) where there is no actor/tenant context yet. Only use on
 * tables without audit triggers that require app.actor_id.
 */
export async function withPlainTx<T>(
  fn: (client: VercelPoolClient) => Promise<T>,
): Promise<T> {
  const client = await connect();
  try {
    await client.query('BEGIN');
    await client.query(MARK_CUTOVER);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Parameterised query from a plain SQL string. Use when the statement needs a
 * compile-time column-list constant (never user input) that the tagged template
 * cannot splice. Pooled, non-transactional — same as `sql`.
 */
export async function query<T extends Record<string, any> = Record<string, any>>( // eslint-disable-line @typescript-eslint/no-explicit-any -- matches @vercel/postgres's own QueryResultRow (`[column: string]: any`); `unknown` here rejects plain interfaces like ClaimRow that lack an index signature
  text: string,
  params: unknown[] = [],
) {
  if (localPool) return localPool.query<T>(text, params as never[]);
  return vercelDb.query<T>(text, params as never[]);
}

export async function withTenantTx<T>(
  ctx: TenantCtx,
  fn: (client: VercelPoolClient) => Promise<T>,
): Promise<T> {
  const client = await connect();
  try {
    await client.query('BEGIN');
    await client.query(MARK_CUTOVER);
    await client.query(`SELECT set_config('app.actor_id', $1, TRUE)`, [ctx.userId]);
    await client.query(`SELECT set_config('app.cafe_id', $1, TRUE)`, [ctx.cafeId]);
    if (ctx.impersonatorId) {
      await client.query(`SELECT set_config('app.impersonator_id', $1, TRUE)`, [ctx.impersonatorId]);
    }
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
