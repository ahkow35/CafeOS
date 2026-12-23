/**
 * Leave entitlement, 1 January reset and carry-forward against a throwaway Postgres: the schema migration,
 * the SQL copy of the entitlement rule, the balance module's writes (with two clients where order matters),
 * the freeze-and-snapshot cut-over and its rollback rehearsal. Skipped unless TEST_DATABASE_URL is set.
 * Phrases in the test names are the ones from the plan (tasks/todo.md, PR C).
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Pool, Client } from 'pg';
import { assertLocalDatabaseUrl } from '../http/harness';
import {
  lockLeaveWrite, lockCafeShared, lockMemberCreation, placeLeave, changeMemberTerms, adjustBalance, changeCafeRules, readLedger, readRules,
  LeaveUnavailableError, ActorChangedError, type BalanceClient,
} from '../../src/lib/leaveBalance';
import { entitlementFor, remainingIn, carriedAvailable, type MemberTerms } from '../../src/lib/leaveRules';

const adminUrl = process.env.TEST_DATABASE_URL;
const skip = adminUrl ? false : 'TEST_DATABASE_URL not set';
const REPO = path.resolve(__dirname, '..', '..');
const SCHEMA = readFileSync(path.join(REPO, 'db', 'schema.sql'), 'utf8');
const MIG_A = readFileSync(path.join(REPO, 'db', 'migrations', '2026-12-20-leave-entitlement-schema.sql'), 'utf8');
const MIG_B = readFileSync(path.join(REPO, 'db', 'migrations', '2026-12-20-leave-cutover.sql'), 'utf8');
/** The rollback SQL as documented in the header of the cut-over file, uncommented. */
const ROLLBACK = MIG_B.split('-- ROLLBACK-BEGIN\n')[1].split('-- ROLLBACK-END')[0].replace(/^-- ?/gm, '');

let admin: Pool;
const dbs: string[] = [];
const pools: Pool[] = [];
const clients: Client[] = [];

async function freshDb(): Promise<Pool> {
  const name = `cafeos_leave_${randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  dbs.push(name);
  const u = new URL(adminUrl!);
  u.pathname = `/${name}`;
  const pool = new Pool({ connectionString: u.toString(), max: 6 });
  pools.push(pool);
  await pool.query(SCHEMA);
  return pool;
}

/** A database as production is just before the cut-over: new columns and tables exist (migration a), no cut-over record, no records. */
async function preCutoverDb(): Promise<Pool> {
  const pool = await freshDb();
  await pool.query(`DELETE FROM leave_cutover`);
  return pool;
}

/** Turns a database built from the current schema.sql back into the shape production has today (before migration a). */
async function toOldShape(pool: Pool): Promise<void> {
  await pool.query(`
    DROP TABLE public.leave_years;
    DROP TABLE public.leave_cutover;
    DROP FUNCTION public.leave_cutover_write_once();
    DROP FUNCTION public.leave_entitlement(TEXT, TEXT, DATE, INTEGER, INTEGER, INTEGER);
    ALTER TABLE public.leave_requests DROP COLUMN counted_year, DROP COLUMN carried_days;
    ALTER TABLE public.cafe_memberships DROP COLUMN start_date, DROP COLUMN annual_entitlement,
      DROP COLUMN medical_entitlement, DROP COLUMN created_after_cutover;
    ALTER TABLE public.cafes DROP COLUMN default_annual_entitlement, DROP COLUMN default_medical_entitlement,
      DROP COLUMN carry_forward_months;`);
}

async function shape(pool: Pool) {
  const q = async (text: string) => (await pool.query(text)).rows;
  const tables = `('leave_requests', 'cafe_memberships', 'cafes', 'leave_years', 'leave_cutover')`;
  return {
    constraints: await q(`SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
                           WHERE conrelid::regclass::text IN ${tables.replace(/\(/, "('public.leave_requests','public.cafe_memberships','public.cafes','public.leave_years','public.leave_cutover'").replace(/, 'leave_requests'.*$/, ')')} ORDER BY 1, 2`),
    indexes: await q(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE tablename IN ${tables} ORDER BY 1, 2`),
    triggers: await q(`SELECT tgrelid::regclass::text AS tbl, tgname FROM pg_trigger WHERE NOT tgisinternal
                        AND tgrelid::regclass::text IN ('leave_requests','cafe_memberships','cafes','leave_years','leave_cutover') ORDER BY 1, 2`),
    functions: await q(`SELECT proname, pg_get_functiondef(oid) AS def FROM pg_proc
                         WHERE proname IN ('leave_entitlement', 'leave_cutover_write_once') ORDER BY 1`),
    columns: await q(`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
                       WHERE table_name IN ${tables} AND table_schema = 'public' ORDER BY 1, 2`),
  };
}

let seq = 0;
interface Seed { pool: Pool; cafe: string; owner: string; ownerMem: string }

async function seedCafe(pool: Pool, opts: { carry?: number; annual?: number; medical?: number } = {}): Promise<Seed> {
  const n = ++seq;
  const cafe = (await pool.query(
    `INSERT INTO cafes (slug, name, status, default_annual_entitlement, default_medical_entitlement, carry_forward_months)
     VALUES ($1, 'T', 'active', $2, $3, $4) RETURNING id`,
    [`t-${n}-${randomBytes(3).toString('hex')}`, opts.annual ?? 14, opts.medical ?? 14, opts.carry ?? 3])).rows[0].id;
  const m = await addMember(pool, cafe, 'owner');
  return { pool, cafe, owner: m.userId, ownerMem: m.membershipId };
}

async function addMember(pool: Pool, cafe: string, role: string, extra: { start?: string | null; annual?: number | null; medical?: number | null; legacyAnnual?: number; legacyMedical?: number } = {}) {
  const n = ++seq;
  const userId = (await pool.query(`INSERT INTO profiles (phone_e164, full_name, pin_hash) VALUES ($1, $2, 'x') RETURNING id`,
    [`+659${String(1000000 + n).slice(-7)}`, `Person ${n}`])).rows[0].id;
  const membershipId = (await pool.query(
    `INSERT INTO cafe_memberships (cafe_id, user_id, role, start_date, annual_entitlement, medical_entitlement, annual_leave_balance, medical_leave_balance)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [cafe, userId, role, extra.start ?? null, extra.annual ?? null, extra.medical ?? null, extra.legacyAnnual ?? 14, extra.legacyMedical ?? 14])).rows[0].id;
  return { userId, membershipId };
}

async function addRequest(pool: Pool, cafe: string, user: string, o: { type?: string; start: string; days: number; year?: number | null; carried?: number; status?: string }) {
  const end = new Date(Date.parse(`${o.start}T00:00:00Z`) + (o.days - 1) * 86400000).toISOString().slice(0, 10);
  await pool.query(
    `INSERT INTO leave_requests (cafe_id, user_id, leave_type, start_date, end_date, days_requested, status, counted_year, carried_days)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [cafe, user, o.type ?? 'annual', o.start, end, o.days, o.status ?? 'approved', o.year === undefined ? Number(o.start.slice(0, 4)) : o.year, o.carried ?? 0]);
}

/** The same shape of transaction the app opens: the cut-over mark and the acting user. */
async function inTx<T>(pool: Pool, actor: string, fn: (tx: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: (pool as unknown as { options: { connectionString: string } }).options.connectionString });
  await c.connect();
  clients.push(c);
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('cafeos.cutover', 'on', TRUE), set_config('app.actor_id', $1, TRUE)`, [actor]);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await c.end().catch(() => {});
  }
}

const bc = (c: Client) => c as unknown as BalanceClient;

/** The submit path of POST /api/leave-requests, minus HTTP: locks, place, insert. */
async function submit(s: Seed, user: string, role: string, o: { type?: string; start: string; days: number; today: string }) {
  return inTx(s.pool, user, async (tx) => {
    const members = await lockLeaveWrite(bc(tx), s.cafe, [user], { userId: user, role });
    const member = members.get(user)!;
    const end = new Date(Date.parse(`${o.start}T00:00:00Z`) + (o.days - 1) * 86400000).toISOString().slice(0, 10);
    const p = await placeLeave(bc(tx), { cafeId: s.cafe, member, leaveType: o.type ?? 'annual', startDate: o.start, endDate: end, days: o.days, today: o.today });
    await tx.query(
      `INSERT INTO leave_requests (cafe_id, user_id, leave_type, start_date, end_date, days_requested, status, counted_year, carried_days)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending_manager', $7, $8)`,
      [s.cafe, user, o.type ?? 'annual', o.start, end, o.days, p.countedYear, p.carriedDays]);
    return p;
  });
}

async function remaining(s: Seed, user: string, kind: 'annual' | 'medical', year: number) {
  const ledger = await readLedger(s.pool as unknown as BalanceClient, s.cafe, user);
  const rules = await readRules(s.pool as unknown as BalanceClient, s.cafe);
  const t = (await s.pool.query(`SELECT role, start_date::text AS start_date, annual_entitlement, medical_entitlement FROM cafe_memberships WHERE cafe_id = $1 AND user_id = $2`, [s.cafe, user])).rows[0];
  const terms: MemberTerms = { role: t.role, startDate: t.start_date, annualEntitlement: t.annual_entitlement, medicalEntitlement: t.medical_entitlement };
  return { rem: remainingIn(kind, year, ledger, terms, rules), carriedFor: (date: string) => carriedAvailable(date, ledger, terms, rules), ledger, terms, rules };
}

/** Waits until some backend is blocked on a lock whose query text contains `fragment`. */
async function waitForBlocked(pool: Pool, fragment: string) {
  for (let i = 0; i < 100; i++) {
    const { rows } = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`, [`%${fragment}%`]);
    if (rows.length) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`nothing blocked on a lock for: ${fragment}`);
}

const OWNER = (s: Seed) => ({ userId: s.owner, role: 'owner' });

describe('leave entitlement', { skip }, () => {
  before(async () => {
    assertLocalDatabaseUrl(adminUrl!);
    admin = new Pool({ connectionString: adminUrl, max: 1 });
  });
  after(async () => {
    for (const c of clients) await c.end().catch(() => {});
    for (const p of pools) await p.end().catch(() => {});
    for (const d of dbs) await admin.query(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  });

  // ── schema ────────────────────────────────────────────────────────────────────────────────────────────

  test('schema migration: from the old shape it matches schema.sql, writes no balances, and a re-run changes nothing', async () => {
    const pool = await freshDb();
    await toOldShape(pool);
    const s = await seedOld(pool);
    await pool.query(MIG_A);
    const fresh = await freshDb();
    assert.deepEqual(await shape(pool), await shape(fresh));
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM leave_years`)).rows[0].n, 0);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM leave_cutover`)).rows[0].n, 0, 'migration a never creates the cut-over record');
    // The legacy balances and the café's existing rows are untouched, new columns take their defaults.
    const m = (await pool.query(`SELECT annual_leave_balance, start_date, annual_entitlement, created_after_cutover FROM cafe_memberships WHERE user_id = $1`, [s])).rows[0];
    assert.deepEqual(m, { annual_leave_balance: 9, start_date: null, annual_entitlement: null, created_after_cutover: false });
    const before = await shape(pool);
    await pool.query(MIG_A);
    assert.deepEqual(await shape(pool), before);
  });

  async function seedOld(pool: Pool): Promise<string> {
    const c = (await pool.query(`INSERT INTO cafes (slug, name, status) VALUES ('old', 'Old', 'active') RETURNING id`)).rows[0].id;
    const u = (await pool.query(`INSERT INTO profiles (phone_e164, full_name, pin_hash) VALUES ('+6580001111', 'Old', 'x') RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO cafe_memberships (cafe_id, user_id, role, annual_leave_balance) VALUES ($1, $2, 'staff', 9)`, [c, u]);
    return u;
  }

  test('bounds refused: entitlements 0 to 365, carry months 0 to 12, counted year 2026 up, carried days within the request', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    const m = await addMember(pool, s.cafe, 'staff');
    const bad = (text: string, params: unknown[] = []) => assert.rejects(pool.query(text, params), /violates check constraint/);
    await bad(`UPDATE cafes SET default_annual_entitlement = 366 WHERE id = $1`, [s.cafe]);
    await bad(`UPDATE cafes SET default_medical_entitlement = -1 WHERE id = $1`, [s.cafe]);
    await bad(`UPDATE cafes SET carry_forward_months = 13 WHERE id = $1`, [s.cafe]);
    await bad(`UPDATE cafes SET carry_forward_months = -1 WHERE id = $1`, [s.cafe]);
    await bad(`UPDATE cafe_memberships SET annual_entitlement = 366 WHERE user_id = $1`, [m.userId]);
    await bad(`UPDATE cafe_memberships SET medical_entitlement = -1 WHERE user_id = $1`, [m.userId]);
    await bad(`INSERT INTO leave_years (cafe_id, user_id, year, kind, entitlement) VALUES ($1, $2, 2025, 'annual', 14)`, [s.cafe, m.userId]);
    await bad(`INSERT INTO leave_years (cafe_id, user_id, year, kind, entitlement) VALUES ($1, $2, 2026, 'annual', 366)`, [s.cafe, m.userId]);
    await assert.rejects(addRequest(pool, s.cafe, m.userId, { start: '2026-03-02', days: 2, year: 2025 }), /counted_year_range/);
    await assert.rejects(addRequest(pool, s.cafe, m.userId, { start: '2026-03-02', days: 2, carried: 3 }), /carried_days_range/);
    await assert.rejects(addRequest(pool, s.cafe, m.userId, { type: 'medical', start: '2026-03-02', days: 2, carried: 1 }), /carried_days_range/);
    // Edges are fine.
    await pool.query(`UPDATE cafes SET default_annual_entitlement = 365, default_medical_entitlement = 0, carry_forward_months = 12 WHERE id = $1`, [s.cafe]);
    await addRequest(pool, s.cafe, m.userId, { start: '2026-03-02', days: 2, carried: 2 });
  });

  test('yearly records follow the membership: cascade on delete, and a pending-café membership stays rejectable', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    const m = await addMember(pool, s.cafe, 'staff');
    await pool.query(`INSERT INTO leave_years (cafe_id, user_id, year, kind, entitlement) VALUES ($1, $2, 2026, 'annual', 14)`, [s.cafe, m.userId]);
    // Only a member of that café can have a record.
    await assert.rejects(pool.query(`INSERT INTO leave_years (cafe_id, user_id, year, kind, entitlement) VALUES ($1, $2, 2026, 'annual', 14)`,
      [s.cafe, (await addMember(pool, (await seedCafe(pool)).cafe, 'staff')).userId]), /foreign key/);
    await pool.query(`DELETE FROM cafe_memberships WHERE user_id = $1`, [m.userId]);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM leave_years WHERE user_id = $1`, [m.userId])).rows[0].n, 0);
  });

  test('the cut-over record is write-once and a fresh database has it; re-running schema.sql on a live one never fakes it', async () => {
    const pool = await freshDb();
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM leave_cutover`)).rows[0].n, 1);
    await assert.rejects(pool.query(`UPDATE leave_cutover SET cut_over_at = NOW()`), /write-once/);
    await assert.rejects(pool.query(`INSERT INTO leave_cutover (id) VALUES (FALSE)`), /single_row/);
    const live = await preCutoverDb();
    await seedCafe(live);
    await live.query(SCHEMA);
    assert.equal((await live.query(`SELECT count(*)::int AS n FROM leave_cutover`)).rows[0].n, 0);
  });

  // ── the SQL copy of the entitlement rule ──────────────────────────────────────────────────────────────

  test('the SQL entitlement rule and the TypeScript one agree on every combination', async () => {
    const pool = await freshDb();
    let checked = 0;
    for (const kind of ['annual', 'medical'] as const)
      for (const role of ['staff', 'manager', 'owner', 'part_timer'])
        for (const start of [null, '2025-12-31', '2026-01-01', '2026-01-02', '2026-03-01', '2026-03-15', '2026-07-31', '2026-12-01', '2026-12-31', '2027-01-01', '2027-06-15'])
          for (const override of [null, 0, 21])
            for (const def of [0, 14, 15, 365])
              for (const year of [2026, 2027, 2028]) {
                const sqlVal = (await pool.query(`SELECT leave_entitlement($1, $2, $3::date, $4::int, $5::int, $6::int) AS v`, [kind, role, start, override, def, year])).rows[0].v;
                const terms: MemberTerms = { role, startDate: start, annualEntitlement: kind === 'annual' ? override : null, medicalEntitlement: kind === 'medical' ? override : null };
                assert.equal(sqlVal, entitlementFor(kind, year, terms, { defaultAnnual: def, defaultMedical: def, carryMonths: 3 }), JSON.stringify({ kind, role, start, override, def, year }));
                checked++;
              }
    assert.ok(checked > 3000);
  });

  // ── submits, carry-forward and owner changes ──────────────────────────────────────────────────────────

  test('double spend: two submits at once cannot both take the same carried days', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { carry: 3 });
    const m = await addMember(pool, s.cafe, 'staff');
    await addRequest(pool, s.cafe, m.userId, { start: '2026-06-01', days: 9 }); // 14 - 9 = 5 unused
    const today = '2027-01-15';
    const [a, b] = await Promise.all([
      submit(s, m.userId, 'staff', { start: '2027-02-01', days: 5, today }),
      submit(s, m.userId, 'staff', { start: '2027-03-01', days: 5, today }),
    ]);
    assert.equal(a.carriedDays + b.carriedDays, 5, 'the five carried days are spent once in total');
    const r = await remaining(s, m.userId, 'annual', 2026);
    assert.equal(r.rem, 0);
    assert.equal((await remaining(s, m.userId, 'annual', 2027)).rem, 14 - 5);
  });

  test('a request is refused when it exceeds own-year Remaining plus carried, with the old message', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { carry: 0 });
    const m = await addMember(pool, s.cafe, 'staff');
    await assert.rejects(submit(s, m.userId, 'staff', { start: '2026-12-01', days: 15, today: '2026-12-20' }),
      /Insufficient annual leave balance\. Requested 15, available 14\./);
    await submit(s, m.userId, 'staff', { start: '2026-12-01', days: 14, today: '2026-12-20' });
    await assert.rejects(submit(s, m.userId, 'staff', { start: '2026-12-28', days: 1, today: '2026-12-20' }), /Requested 1, available 0\./);
  });

  test('dates before 2026, before last year or after next year are refused', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    const m = await addMember(pool, s.cafe, 'staff');
    await assert.rejects(submit(s, m.userId, 'staff', { start: '2025-12-30', days: 3, today: '2026-12-20' }), /must fall between 2026-01-01 and 2027-12-31/);
    await assert.rejects(submit(s, m.userId, 'staff', { start: '2028-01-03', days: 1, today: '2026-12-20' }), /must fall between/);
    await assert.rejects(submit(s, m.userId, 'staff', { start: '2026-01-05', days: 1, today: '2028-02-01' }), /must fall between 2027-01-01 and 2029-12-31/);
    await submit(s, m.userId, 'staff', { start: '2026-01-05', days: 1, today: '2027-02-01' }); // 1 Jan of last year is allowed
  });

  test("next year's annual and medical leave is refused until its 1 January; a request starting this year may run into it", async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { carry: 3 });
    const m = await addMember(pool, s.cafe, 'staff');
    await assert.rejects(submit(s, m.userId, 'staff', { start: '2027-04-06', days: 2, today: '2026-12-20' }), /^ValidationError: 2027 leave entitlement opens on 1 January 2027\.$/);
    await assert.rejects(submit(s, m.userId, 'staff', { type: 'medical', start: '2027-01-01', days: 1, today: '2026-12-31' }), /2027 leave entitlement opens on 1 January 2027/);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM leave_requests`)).rows[0].n, 0, 'nothing written');
    const span = await submit(s, m.userId, 'staff', { start: '2026-12-31', days: 3, today: '2026-12-20' }); // counts to 2026
    assert.equal(span.countedYear, 2026);
    const opened = await submit(s, m.userId, 'staff', { start: '2027-04-06', days: 2, today: '2027-01-01' });
    assert.equal(opened.countedYear, 2027);
  });

  test('before 1 January, unused days of this year can be booked for next year up to the cutoff, and nothing beyond them', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { carry: 3 });
    const m = await addMember(pool, s.cafe, 'staff');
    await addRequest(pool, s.cafe, m.userId, { start: '2026-06-01', days: 11 }); // 3 of 14 left
    const today = '2026-12-23';
    const ask = (start: string, days: number, type?: string) => submit(s, m.userId, 'staff', { type, start, days, today });
    await assert.rejects(ask('2027-02-01', 4), /^ValidationError: Only 3 days carried from 2026 can be used before 1 January 2027\. Requested 4\.$/);
    await assert.rejects(ask('2027-04-01', 1), /^ValidationError: 2027 leave entitlement opens on 1 January 2027\.$/, 'after the cutoff');
    await assert.rejects(ask('2027-02-03', 1, 'medical'), /^ValidationError: 2027 leave entitlement opens on 1 January 2027\.$/);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM leave_years WHERE year = 2027`)).rows[0].n, 0, 'a refusal writes nothing');
    assert.deepEqual(await ask('2027-02-03', 3), { countedYear: 2027, carriedDays: 3 });
    assert.equal((await remaining(s, m.userId, 'annual', 2026)).rem, 0);
    assert.equal((await remaining(s, m.userId, 'annual', 2027)).rem, 14, "next year's own days are untouched");
    await assert.rejects(ask('2027-03-01', 1), /2027 leave entitlement opens on 1 January 2027/, 'carried days are spent once');
    await assert.rejects(ask('2026-12-28', 1), /Requested 1, available 0\./, 'and are gone from this year');
  });

  test('two requests before 1 January for the same carried days: the second waits for the first, then is refused', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { carry: 3 });
    const m = await addMember(pool, s.cafe, 'staff');
    await addRequest(pool, s.cafe, m.userId, { start: '2026-06-01', days: 11 });
    const today = '2026-12-23';
    let second!: Promise<unknown>;
    await inTx(pool, m.userId, async (tx) => {
      const member = (await lockLeaveWrite(bc(tx), s.cafe, [m.userId], { userId: m.userId, role: 'staff' })).get(m.userId)!;
      const p = await placeLeave(bc(tx), { cafeId: s.cafe, member, leaveType: 'annual', startDate: '2027-02-03', endDate: '2027-02-05', days: 3, today });
      second = submit(s, m.userId, 'staff', { start: '2027-03-01', days: 3, today }).then(() => 'accepted', (e: Error) => e.message);
      let waiting = 0;
      for (let i = 0; i < 100 && waiting === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
        waiting = (await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows[0].n;
      }
      assert.equal(waiting, 1, 'the second request is held by the first');
      await tx.query(
        `INSERT INTO leave_requests (cafe_id, user_id, leave_type, start_date, end_date, days_requested, status, counted_year, carried_days)
         VALUES ($1, $2, 'annual', '2027-02-03', '2027-02-05', 3, 'pending_manager', $3, $4)`, [s.cafe, m.userId, p.countedYear, p.carriedDays]);
    });
    assert.equal(await second, '2027 leave entitlement opens on 1 January 2027.');
  });

  test('before 1 January, carried days can be booked in full even when next year is already overdrawn', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { carry: 3 });
    const m = await addMember(pool, s.cafe, 'staff');
    await addRequest(pool, s.cafe, m.userId, { start: '2027-04-05', days: 10 }); // booked before next year was held back
    await pool.query(`INSERT INTO leave_years (cafe_id, user_id, year, kind, entitlement, adjustment)
                      VALUES ($1, $2, 2026, 'annual', 14, 0), ($1, $2, 2027, 'annual', 0, 0)`, [s.cafe, m.userId]);
    assert.equal((await remaining(s, m.userId, 'annual', 2027)).rem, -10);
    assert.deepEqual(await submit(s, m.userId, 'staff', { start: '2027-02-01', days: 5, today: '2026-12-23' }), { countedYear: 2027, carriedDays: 5 });
  });

  test('before 1 January with carry-forward off, next year stays closed', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { carry: 0 });
    const m = await addMember(pool, s.cafe, 'staff');
    await assert.rejects(submit(s, m.userId, 'staff', { start: '2027-02-03', days: 1, today: '2026-12-23' }), /2027 leave entitlement opens on 1 January 2027/);
  });

  test('over-reserved carry after an owner -1: Remaining of the old year goes negative, the booking stands, nothing more carries', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { carry: 3 });
    const m = await addMember(pool, s.cafe, 'staff');
    await addRequest(pool, s.cafe, m.userId, { start: '2026-06-01', days: 9 });
    const today = '2026-12-20';
    // A booking of all 5 unused days, made in 2026 before next year's leave was held back to its 1 January (such
    // bookings exist in production); the owner then takes 1 day off 2026, and a new booking follows in January.
    await addRequest(pool, s.cafe, m.userId, { start: '2027-02-01', days: 5, carried: 5, status: 'pending_manager' });
    const booked = '2027-01-05';
    await inTx(pool, s.owner, async (tx) => {
      const mem = (await lockLeaveWrite(bc(tx), s.cafe, [s.owner, m.userId], { userId: s.owner, role: 'owner' })).get(m.userId)!;
      await adjustBalance(bc(tx), { cafeId: s.cafe, member: mem, kind: 'annual', change: -1, today });
    });
    const r = await remaining(s, m.userId, 'annual', 2026);
    assert.equal(r.rem, -1);
    assert.equal(r.carriedFor('2027-02-10'), 0);
    const q = await submit(s, m.userId, 'staff', { start: '2027-02-15', days: 2, today: booked });
    assert.equal(q.carriedDays, 0);
    assert.equal((await pool.query(`SELECT days_requested FROM leave_requests WHERE start_date = '2027-02-01'`)).rows[0].days_requested, 5);
  });

  test('owner -/+ is relative to the current year, can go negative, and writes an audit row in the same transaction', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    const m = await addMember(pool, s.cafe, 'staff');
    const today = '2027-05-05';
    await inTx(pool, s.owner, async (tx) => {
      const mem = (await lockLeaveWrite(bc(tx), s.cafe, [s.owner, m.userId], { userId: s.owner, role: 'owner' })).get(m.userId)!;
      await adjustBalance(bc(tx), { cafeId: s.cafe, member: mem, kind: 'annual', change: -20, today });
      await adjustBalance(bc(tx), { cafeId: s.cafe, member: mem, kind: 'medical', change: 3, today });
    });
    assert.equal((await remaining(s, m.userId, 'annual', 2027)).rem, -6);
    assert.equal((await remaining(s, m.userId, 'medical', 2027)).rem, 17);
    const audit = (await pool.query(`SELECT cafe_id, actor_id, entity, entity_id, diff FROM audit_log WHERE action = 'adjust_leave' ORDER BY created_at, diff->>'kind'`)).rows;
    assert.equal(audit.length, 2);
    assert.deepEqual(audit[0].diff, { user_id: m.userId, year: 2027, kind: 'annual', change: -20 });
    assert.equal(audit[0].cafe_id, s.cafe);
    assert.equal(audit[0].actor_id, s.owner);
    // A failure after the adjustment rolls the audit row back with it.
    await assert.rejects(inTx(pool, s.owner, async (tx) => {
      const mem = (await lockLeaveWrite(bc(tx), s.cafe, [s.owner, m.userId], { userId: s.owner, role: 'owner' })).get(m.userId)!;
      await adjustBalance(bc(tx), { cafeId: s.cafe, member: mem, kind: 'annual', change: 1, today });
      throw new Error('boom');
    }), /boom/);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'adjust_leave'`)).rows[0].n, 2);
    assert.equal((await remaining(s, m.userId, 'annual', 2027)).rem, -6);
  });

  test('untouched year then default change: earlier years keep what they were, the current and later years follow', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { annual: 14 });
    const m = await addMember(pool, s.cafe, 'staff');
    // Nobody has touched 2027; it is now 2028 and the owner raises the default.
    await pool.query(`INSERT INTO leave_years (cafe_id, user_id, year, kind, entitlement) VALUES ($1, $2, 2026, 'annual', 14), ($1, $2, 2026, 'medical', 14)`, [s.cafe, m.userId]);
    await addRequest(pool, s.cafe, m.userId, { start: '2027-03-01', days: 2 });
    await inTx(pool, s.owner, (tx) => changeCafeRules(bc(tx), s.cafe, { defaultAnnual: 20 }, OWNER(s), '2028-01-10'));
    const rec = async (y: number) => (await pool.query(`SELECT entitlement FROM leave_years WHERE user_id = $1 AND year = $2 AND kind = 'annual'`, [m.userId, y])).rows[0]?.entitlement;
    assert.equal(await rec(2026), 14);
    assert.equal(await rec(2027), 14, 'the untouched year was written down with the old default before the change');
    assert.equal(await rec(2028), 20);
    assert.equal((await remaining(s, m.userId, 'annual', 2027)).rem, 12);
    assert.equal((await remaining(s, m.userId, 'annual', 2028)).rem, 20);
    assert.equal((await remaining(s, m.userId, 'annual', 2029)).rem, 20, 'a year with no record follows the new default');
  });

  test('a stored record wins over a later change to the default, but a person override beats the default', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { annual: 14 });
    const a = await addMember(pool, s.cafe, 'staff');
    const b = await addMember(pool, s.cafe, 'staff', { annual: 10 });
    await inTx(pool, s.owner, (tx) => changeCafeRules(bc(tx), s.cafe, { defaultAnnual: 20 }, OWNER(s), '2027-02-01'));
    assert.equal((await remaining(s, a.userId, 'annual', 2027)).rem, 20);
    assert.equal((await remaining(s, b.userId, 'annual', 2027)).rem, 10);
    assert.equal((await remaining(s, a.userId, 'annual', 2026)).rem, 14, 'last year was written down before the change');
  });

  test('hire after a year: nothing before the start year, pro-rated in it, full the year after', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    const m = await addMember(pool, s.cafe, 'staff', { start: '2027-03-15' });
    assert.equal((await remaining(s, m.userId, 'annual', 2026)).rem, 0);
    assert.equal((await remaining(s, m.userId, 'medical', 2026)).rem, 0);
    assert.equal((await remaining(s, m.userId, 'annual', 2027)).rem, 11);
    assert.equal((await remaining(s, m.userId, 'medical', 2027)).rem, 14);
    assert.equal((await remaining(s, m.userId, 'annual', 2028)).rem, 14);
    await assert.rejects(submit(s, m.userId, 'staff', { start: '2027-04-01', days: 12, today: '2027-03-20' }), /available 11\./);
    await submit(s, m.userId, 'staff', { start: '2027-04-01', days: 11, today: '2027-03-20' });
  });

  test('role change with and without a future record: the current year keeps its record, a later record is rewritten', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    const today = '2027-01-15';
    const without = await addMember(pool, s.cafe, 'staff');
    const withFuture = await addMember(pool, s.cafe, 'staff');
    await addRequest(pool, s.cafe, withFuture.userId, { start: '2028-02-01', days: 1 });
    await inTx(pool, s.owner, async (tx) => {
      const ms = await lockLeaveWrite(bc(tx), s.cafe, [s.owner, without.userId, withFuture.userId], { userId: s.owner, role: 'owner' });
      // The second person has a 2028 record, as a booking made before next year's leave was held back to its
      // 1 January wrote one (such bookings exist in production).
      await tx.query(`INSERT INTO leave_years (cafe_id, user_id, year, kind, entitlement, adjustment)
                      VALUES ($1, $2, 2027, 'annual', 14, 0), ($1, $2, 2028, 'annual', 14, 0)`, [s.cafe, withFuture.userId]);
      for (const u of [without.userId, withFuture.userId]) {
        await changeMemberTerms(bc(tx), { cafeId: s.cafe, member: ms.get(u)!, change: { role: 'part_timer' }, today });
      }
    });
    const rec = async (u: string, y: number) => (await pool.query(`SELECT entitlement FROM leave_years WHERE user_id = $1 AND year = $2 AND kind = 'annual'`, [u, y])).rows[0]?.entitlement;
    assert.equal(await rec(without.userId, 2027), 14, 'this year keeps its record');
    assert.equal(await rec(without.userId, 2028), undefined, 'no later record exists to rewrite');
    assert.equal((await remaining(s, without.userId, 'annual', 2028)).rem, 0, 'a year without a record follows the part-timer rule');
    assert.equal(await rec(withFuture.userId, 2028), 0, 'the later record was rewritten');
    assert.equal(await rec(withFuture.userId, 2027), 14);
  });

  test('changing a start date or override rewrites this year and later records, never an earlier one', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    const m = await addMember(pool, s.cafe, 'staff');
    await pool.query(`INSERT INTO leave_years (cafe_id, user_id, year, kind, entitlement) VALUES ($1, $2, 2026, 'annual', 14)`, [s.cafe, m.userId]);
    await inTx(pool, s.owner, async (tx) => {
      const mem = (await lockLeaveWrite(bc(tx), s.cafe, [s.owner, m.userId], { userId: s.owner, role: 'owner' })).get(m.userId)!;
      await changeMemberTerms(bc(tx), { cafeId: s.cafe, member: mem, change: { annualEntitlement: 18 }, today: '2027-02-01' });
    });
    const rec = async (y: number) => (await pool.query(`SELECT entitlement FROM leave_years WHERE user_id = $1 AND year = $2 AND kind = 'annual'`, [m.userId, y])).rows[0]?.entitlement;
    assert.equal(await rec(2026), 14);
    assert.equal(await rec(2027), 18);
    // Clearing the override means "use the café default" again.
    await inTx(pool, s.owner, async (tx) => {
      const mem = (await lockLeaveWrite(bc(tx), s.cafe, [s.owner, m.userId], { userId: s.owner, role: 'owner' })).get(m.userId)!;
      await changeMemberTerms(bc(tx), { cafeId: s.cafe, member: mem, change: { annualEntitlement: null }, today: '2027-02-01' });
    });
    assert.equal(await rec(2027), 14);
  });

  // ── concurrency ───────────────────────────────────────────────────────────────────────────────────────

  test('café default change racing a submit: the submit waits for the change and then uses the new default', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { annual: 14, carry: 0 });
    const m = await addMember(pool, s.cafe, 'staff');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const change = inTx(pool, s.owner, async (tx) => {
      await changeCafeRules(bc(tx), s.cafe, { defaultAnnual: 20 }, OWNER(s), '2027-02-01');
      await gate; // the rule change stays open (café row locked) while the submit starts
    });
    await new Promise((r) => setTimeout(r, 300));
    const racing = submit(s, m.userId, 'staff', { start: '2027-03-01', days: 18, today: '2027-02-01' });
    await waitForBlocked(pool, 'FOR SHARE');
    release();
    await change;
    const p = await racing; // 18 > 14 would have been refused by the old default
    assert.equal(p.countedYear, 2027);
    assert.equal((await remaining(s, m.userId, 'annual', 2027)).rem, 2);
  });

  test('café default change racing a member creation: the hire waits for the change to commit', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const change = inTx(pool, s.owner, async (tx) => {
      await changeCafeRules(bc(tx), s.cafe, { defaultAnnual: 20 }, OWNER(s), '2027-02-01');
      await gate;
    });
    await new Promise((r) => setTimeout(r, 300));
    let created = false;
    const hire = inTx(pool, s.owner, async (tx) => {
      await lockCafeShared(bc(tx), s.cafe);
      const u = (await tx.query(`INSERT INTO profiles (phone_e164, full_name, pin_hash) VALUES ('+6591110000', 'Hire', 'x') RETURNING id`)).rows[0].id;
      await tx.query(`INSERT INTO cafe_memberships (cafe_id, user_id, role, start_date) VALUES ($1, $2, 'staff', '2027-02-01')`, [s.cafe, u]);
      created = true;
      return u;
    });
    await waitForBlocked(pool, 'FOR SHARE');
    assert.equal(created, false, 'the hire is still waiting');
    release();
    await change;
    const u = await hire;
    assert.equal(created, true);
    // Pro-rated from the new default: joined 1 Feb, 11 months: (20 * 11 + 6) / 12 = 18.
    assert.equal((await remaining(s, u, 'annual', 2027)).rem, 18);
  });

  test('café rule change racing a medical claim: no deadlock (the claim holds its membership, then inserts a claim that references the café)', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    const m = await addMember(pool, s.cafe, 'staff');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    // The claim route: lock the claimant's membership, then (later) insert the claim, whose foreign key takes a key-share lock on the café row.
    const claim = inTx(pool, m.userId, async (tx) => {
      await tx.query(`SELECT 1 FROM cafe_memberships WHERE user_id = $1 AND cafe_id = $2 FOR UPDATE`, [m.userId, s.cafe]);
      await gate;
      await tx.query(`INSERT INTO medical_claims (cafe_id, user_id, receipt_date, amount_claimed, receipt_url) VALUES ($1, $2, '2027-02-01', 10, 'x')`, [s.cafe, m.userId]);
    });
    await new Promise((r) => setTimeout(r, 300));
    const change = inTx(pool, s.owner, (tx) => changeCafeRules(bc(tx), s.cafe, { defaultAnnual: 20 }, OWNER(s), '2027-02-01'));
    await waitForBlocked(pool, 'ORDER BY m.id FOR UPDATE OF m'); // the rule change holds the café row and waits for the claimant's membership
    release();
    await claim; // with an exclusive café lock this insert would wait on the rule change, and Postgres would abort one of them
    await change;
    assert.equal((await pool.query(`SELECT default_annual_entitlement AS d FROM cafes WHERE id = $1`, [s.cafe])).rows[0].d, 20);
  });

  test('the acting owner is re-checked after the locks: a role that changed in between refuses the write', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    const mgr = await addMember(pool, s.cafe, 'manager');
    await assert.rejects(inTx(pool, mgr.userId, (tx) => lockLeaveWrite(bc(tx), s.cafe, [mgr.userId], { userId: mgr.userId, role: 'owner' })), ActorChangedError);
    await pool.query(`UPDATE cafe_memberships SET status = 'suspended' WHERE user_id = $1`, [mgr.userId]);
    await assert.rejects(inTx(pool, mgr.userId, (tx) => lockLeaveWrite(bc(tx), s.cafe, [mgr.userId], { userId: mgr.userId, role: 'manager' })), ActorChangedError);
  });

  test('a rules change re-checks the acting owner after the locks: one owner demoted by another in between is refused', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { annual: 14 });
    const second = await addMember(pool, s.cafe, 'owner');
    const demoter = new Client({ connectionString: (pool as unknown as { options: { connectionString: string } }).options.connectionString });
    await demoter.connect();
    clients.push(demoter);
    await demoter.query('BEGIN');
    await demoter.query(`SELECT set_config('cafeos.cutover', 'on', TRUE)`);
    await demoter.query(`UPDATE cafe_memberships SET role = 'staff' WHERE user_id = $1`, [second.userId]); // holds the membership row, uncommitted
    const change = inTx(pool, second.userId, (tx) => changeCafeRules(bc(tx), s.cafe, { defaultAnnual: 20 }, { userId: second.userId, role: 'owner' }, '2027-02-01'));
    const outcome = change.then(() => 'changed', (e) => e);
    await waitForBlocked(pool, 'FOR UPDATE OF m');
    await demoter.query('COMMIT');
    const result = await outcome;
    assert.ok(result instanceof ActorChangedError, `expected ActorChangedError, got ${String(result)}`);
    assert.equal((await pool.query(`SELECT default_annual_entitlement AS a FROM cafes WHERE id = $1`, [s.cafe])).rows[0].a, 14, 'the demoted owner changed nothing');
  });

  test('a rules change waiting on the locks takes its date after them: a change that starts on 31 December and waits past midnight rewrites the new year only', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { annual: 14 });
    const m = await addMember(pool, s.cafe, 'staff');
    let afterMidnight = false;
    const clock = () => (afterMidnight ? '2027-01-01' : '2026-12-31');
    const holder = await (async () => {
      const c = new Client({ connectionString: (pool as unknown as { options: { connectionString: string } }).options.connectionString });
      await c.connect();
      clients.push(c);
      await c.query('BEGIN');
      await c.query(`SELECT id FROM cafes WHERE id = $1 FOR SHARE`, [s.cafe]); // a leave submission in progress
      return c;
    })();
    const change = inTx(pool, s.owner, (tx) => changeCafeRules(bc(tx), s.cafe, { defaultAnnual: 20 }, OWNER(s), clock));
    await waitForBlocked(pool, 'FOR NO KEY UPDATE'); // the rule change's café lock waits behind the submission
    afterMidnight = true; // the locks are only acquired after midnight
    await holder.query('COMMIT');
    await change;
    const rec = async (y: number) => (await pool.query(`SELECT entitlement FROM leave_years WHERE user_id = $1 AND year = $2 AND kind = 'annual'`, [m.userId, y])).rows[0]?.entitlement;
    assert.equal(await rec(2026), 14, 'the closed year keeps what it was');
    assert.equal(await rec(2027), 20);
  });

  test('a year nobody touched is written down before a change, however far back a permitted back-dated booking reaches', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { annual: 14, carry: 3 });
    const m = await addMember(pool, s.cafe, 'staff', { start: '2027-01-01' }); // joins 1 January 2027; no leave writes in 2027 or 2028
    // January 2029: the owner raises the default. 2027 has no record yet.
    await inTx(pool, s.owner, (tx) => changeCafeRules(bc(tx), s.cafe, { defaultAnnual: 20 }, OWNER(s), '2029-01-10'));
    const rec = async (y: number) => (await pool.query(`SELECT entitlement FROM leave_years WHERE user_id = $1 AND year = $2 AND kind = 'annual'`, [m.userId, y])).rows[0]?.entitlement;
    assert.equal(await rec(2027), 14, 'written down with the old default');
    // A permitted back-dated booking in February 2028 draws carried days from 2027: 14, never the 20 of the new default.
    const placed = await inTx(pool, m.userId, async (tx) => {
      const mem = (await lockLeaveWrite(bc(tx), s.cafe, [m.userId], { userId: m.userId, role: 'staff' })).get(m.userId)!;
      return placeLeave(bc(tx), { cafeId: s.cafe, member: mem, leaveType: 'annual', startDate: '2028-02-01', endDate: '2028-02-15', days: 15, today: '2029-01-10' });
    });
    assert.deepEqual(placed, { countedYear: 2028, carriedDays: 14 });
  });

  test('a part-timer who kept days from a full-time role keeps them when the café default for annual leave changes', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { annual: 14 });
    const m = await addMember(pool, s.cafe, 'staff');
    await inTx(pool, s.owner, async (tx) => {
      const mem = (await lockLeaveWrite(bc(tx), s.cafe, [s.owner, m.userId], OWNER(s))).get(m.userId)!;
      await changeMemberTerms(bc(tx), { cafeId: s.cafe, member: mem, change: { role: 'part_timer' }, today: '2027-01-15' });
    });
    assert.equal((await remaining(s, m.userId, 'annual', 2027)).rem, 14, 'the role edit keeps this year');
    await inTx(pool, s.owner, (tx) => changeCafeRules(bc(tx), s.cafe, { defaultAnnual: 20 }, OWNER(s), '2027-02-01'));
    assert.equal((await remaining(s, m.userId, 'annual', 2027)).rem, 14, 'the café default does not apply to a part-timer');
    await submit(s, m.userId, 'part_timer', { start: '2027-03-01', days: 1, today: '2027-02-01' });
  });

  test('a café suspended while a write waits for the café lock refuses the write', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool, { annual: 14 });
    const m = await addMember(pool, s.cafe, 'staff');
    const url = (pool as unknown as { options: { connectionString: string } }).options.connectionString;
    const attempts: Array<[string, (tx: Client) => Promise<unknown>]> = [
      ['rules change', (tx) => changeCafeRules(bc(tx), s.cafe, { defaultAnnual: 20 }, OWNER(s), '2027-02-01')],
      ['leave write', (tx) => lockLeaveWrite(bc(tx), s.cafe, [s.owner], OWNER(s))],
      ['member creation', (tx) => lockMemberCreation(bc(tx), s.cafe, OWNER(s))],
      ['shared café lock', (tx) => lockCafeShared(bc(tx), s.cafe)],
    ];
    for (const [name, run] of attempts) {
      await pool.query(`UPDATE cafes SET status = 'active' WHERE id = $1`, [s.cafe]);
      const suspender = new Client({ connectionString: url });
      await suspender.connect();
      clients.push(suspender);
      await suspender.query('BEGIN');
      await suspender.query(`UPDATE cafes SET status = 'suspended' WHERE id = $1`, [s.cafe]); // super-admin suspension, not yet committed
      const attempt = inTx(pool, s.owner, run).then(() => 'wrote', (e) => e);
      await waitForBlocked(pool, 'FROM cafes');
      await suspender.query('COMMIT');
      const result = await attempt;
      assert.ok(result instanceof ActorChangedError, `${name}: expected ActorChangedError, got ${String(result)}`);
    }
    assert.equal((await pool.query(`SELECT default_annual_entitlement AS a FROM cafes WHERE id = $1`, [s.cafe])).rows[0].a, 14);
    void m;
  });

  test('the start date can only be cleared on a membership that existed before the cut-over', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    const hired = await addMember(pool, s.cafe, 'staff', { start: '2027-07-15' }); // created after the cut-over
    const old = await addMember(pool, s.cafe, 'staff', { start: '2026-03-01' });
    await pool.query(`UPDATE cafe_memberships SET created_at = TIMESTAMPTZ '2025-06-01' WHERE user_id = $1`, [old.userId]);
    const clear = (u: string) => inTx(pool, s.owner, async (tx) => {
      const mem = (await lockLeaveWrite(bc(tx), s.cafe, [s.owner, u], { userId: s.owner, role: 'owner' })).get(u)!;
      await changeMemberTerms(bc(tx), { cafeId: s.cafe, member: mem, change: { startDate: null }, today: '2027-08-01' });
    });
    await assert.rejects(clear(hired.userId), /Start date cannot be cleared/);
    assert.equal((await pool.query(`SELECT start_date::text AS d FROM cafe_memberships WHERE user_id = $1`, [hired.userId])).rows[0].d, '2027-07-15');
    await clear(old.userId);
    assert.equal((await pool.query(`SELECT start_date FROM cafe_memberships WHERE user_id = $1`, [old.userId])).rows[0].start_date, null);
  });

  test('creating a member re-checks the acting owner after the locks: a demoted or disabled owner creates nobody', async () => {
    const pool = await freshDb();
    const s = await seedCafe(pool);
    const second = await addMember(pool, s.cafe, 'owner');
    await inTx(pool, second.userId, (tx) => lockMemberCreation(bc(tx), s.cafe, { userId: second.userId, role: 'owner' }));
    await pool.query(`UPDATE cafe_memberships SET role = 'staff' WHERE user_id = $1`, [second.userId]);
    await assert.rejects(inTx(pool, second.userId, (tx) => lockMemberCreation(bc(tx), s.cafe, { userId: second.userId, role: 'owner' })), ActorChangedError);
    await pool.query(`UPDATE cafe_memberships SET role = 'owner', employment_active = FALSE WHERE user_id = $1`, [second.userId]);
    await assert.rejects(inTx(pool, second.userId, (tx) => lockMemberCreation(bc(tx), s.cafe, { userId: second.userId, role: 'owner' })), ActorChangedError);
  });

  test('new code refuses balance-affecting writes while the cut-over record is missing', async () => {
    const pool = await preCutoverDb();
    const s = await seedCafe(pool);
    const m = await addMember(pool, s.cafe, 'staff');
    await assert.rejects(submit(s, m.userId, 'staff', { start: '2026-12-22', days: 1, today: '2026-12-20' }), LeaveUnavailableError);
    await assert.rejects(inTx(pool, s.owner, (tx) => changeCafeRules(bc(tx), s.cafe, { defaultAnnual: 20 }, OWNER(s), '2026-12-20')), LeaveUnavailableError);
    await assert.rejects(inTx(pool, s.owner, (tx) => lockCafeShared(bc(tx), s.cafe)), LeaveUnavailableError);
  });

  // ── the cut-over: freeze, snapshot, rollback rehearsal ────────────────────────────────────────────────

  async function legacyWorld() {
    const pool = await preCutoverDb();
    const s = await seedCafe(pool, { carry: 3 });
    // The owner row also counts as a membership: it gets a record like everyone else.
    const staff = await addMember(pool, s.cafe, 'staff', { legacyAnnual: 11, legacyMedical: 13 });   // took 3 annual and 1 medical day with the old code
    await addRequest(pool, s.cafe, staff.userId, { start: '2026-05-04', days: 3, year: null });
    const booked27 = await addMember(pool, s.cafe, 'staff', { legacyAnnual: 12 });               // legacy request booked into 2027 before deploy
    await addRequest(pool, s.cafe, booked27.userId, { start: '2027-02-01', days: 2, year: null });
    const edited = await addMember(pool, s.cafe, 'staff', { legacyAnnual: 20 });                 // owner edited the legacy balance by hand
    const part = await addMember(pool, s.cafe, 'part_timer', { legacyAnnual: 14 });              // "Not set": entitlement 0, balance kept
    const joiner = await addMember(pool, s.cafe, 'staff', { start: '2026-03-15', legacyAnnual: 14 });
    const pending = await addMember(pool, s.cafe, 'staff');
    await pool.query(`UPDATE cafe_memberships SET status = 'pending' WHERE user_id = $1`, [pending.userId]);
    await addRequest(pool, s.cafe, staff.userId, { start: '2026-08-03', days: 2, year: null, status: 'rejected' }); // inactive: not counted
    await addRequest(pool, s.cafe, staff.userId, { type: 'medical', start: '2026-09-07', days: 1, year: null });
    return { pool, s, staff, booked27, edited, part, joiner, pending };
  }

  const recs = async (pool: Pool, user: string, year = 2026) =>
    Object.fromEntries((await pool.query(`SELECT kind, entitlement, adjustment FROM leave_years WHERE user_id = $1 AND year = $2`, [user, year])).rows
      .map((r) => [r.kind, [r.entitlement, r.adjustment]]));

  test('cut-over: every membership of any status gets its 2026 records so Remaining equals the frozen legacy balance', async () => {
    const w = await legacyWorld();
    await w.pool.query(MIG_B);
    // staff: entitlement 14, 3 annual days counted to 2026 (the rejected 2 do not count) => adjustment 11 - (14 - 3) = 0
    assert.deepEqual(await recs(w.pool, w.staff.userId), { annual: [14, 0], medical: [14, 0] });
    // legacy request booked into 2027 counts to 2026 (it already took its days off the 2026 balance)
    assert.deepEqual((await recs(w.pool, w.booked27.userId)).annual, [14, 0]);
    assert.equal((await remaining(w.s, w.booked27.userId, 'annual', 2026)).rem, 12);
    assert.equal((await remaining(w.s, w.booked27.userId, 'annual', 2027)).rem, 14, 'the 2027 year is untouched by the legacy request');
    // owner-edited legacy balance 20: adjustment 20 - 14 = 6
    assert.deepEqual((await recs(w.pool, w.edited.userId)).annual, [14, 6]);
    assert.equal((await remaining(w.s, w.edited.userId, 'annual', 2026)).rem, 20);
    // part-timer without an override: entitlement 0, adjustment carries the whole balance
    assert.deepEqual((await recs(w.pool, w.part.userId)).annual, [0, 14]);
    assert.equal((await remaining(w.s, w.part.userId, 'annual', 2026)).rem, 14);
    // joined 15 March 2026: normal rule gives 11; the balance is whatever the legacy column says
    assert.deepEqual((await recs(w.pool, w.joiner.userId)).annual, [11, 3]);
    assert.equal((await remaining(w.s, w.joiner.userId, 'annual', 2026)).rem, 14);
    // a pending membership is included too
    assert.equal((await recs(w.pool, w.pending.userId)).annual[0], 14);
    // the owner row is included
    assert.ok((await recs(w.pool, w.s.owner)).annual);
    // every membership, both kinds
    const n = (await w.pool.query(`SELECT (SELECT count(*) FROM cafe_memberships)::int AS m, (SELECT count(*) FROM leave_years)::int AS y`)).rows[0];
    assert.equal(n.y, n.m * 2);
    // the frozen medical balance matches too
    assert.equal((await remaining(w.s, w.staff.userId, 'medical', 2026)).rem, 13);
    assert.equal((await w.pool.query(`SELECT count(*)::int AS n FROM leave_cutover`)).rows[0].n, 1);
  });

  test('cut-over: re-running it with the record in place changes nothing, even after owner adjustments', async () => {
    const w = await legacyWorld();
    await w.pool.query(MIG_B);
    await w.pool.query(`UPDATE leave_years SET adjustment = adjustment + 5 WHERE user_id = $1 AND year = 2026 AND kind = 'annual'`, [w.staff.userId]);
    const before = (await w.pool.query(`SELECT * FROM leave_years ORDER BY user_id, year, kind`)).rows;
    const at = (await w.pool.query(`SELECT cut_over_at FROM leave_cutover`)).rows[0].cut_over_at;
    await w.pool.query(MIG_B);
    assert.deepEqual((await w.pool.query(`SELECT * FROM leave_years ORDER BY user_id, year, kind`)).rows, before);
    assert.deepEqual((await w.pool.query(`SELECT cut_over_at FROM leave_cutover`)).rows[0].cut_over_at, at);
  });

  test('freeze: without the new-code mark a change to a balance or a role is refused, anything else passes, with the mark all pass', async () => {
    const w = await legacyWorld();
    await w.pool.query(MIG_B);
    const u = w.staff.userId;
    await assert.rejects(w.pool.query(`UPDATE cafe_memberships SET annual_leave_balance = 5 WHERE user_id = $1`, [u]), /can no longer be changed/);
    await assert.rejects(w.pool.query(`UPDATE cafe_memberships SET medical_leave_balance = medical_leave_balance - 1 WHERE user_id = $1`, [u]), /can no longer be changed/);
    await assert.rejects(w.pool.query(`UPDATE cafe_memberships SET role = 'manager' WHERE user_id = $1`, [u]), /can no longer be changed/);
    // Same values pass (the old owner edit that only changes the hourly rate sends the balances along unchanged).
    await w.pool.query(`UPDATE cafe_memberships SET annual_leave_balance = annual_leave_balance, role = role, hourly_rate = 12 WHERE user_id = $1`, [u]);
    await w.pool.query(`UPDATE cafe_memberships SET employment_active = FALSE, job_title = 'x', status = 'suspended' WHERE user_id = $1`, [u]);
    await inTx(w.pool, w.s.owner, async (tx) => { await tx.query(`UPDATE cafe_memberships SET role = 'manager', annual_leave_balance = 3 WHERE user_id = $1`, [u]); });
    assert.equal((await w.pool.query(`SELECT role FROM cafe_memberships WHERE user_id = $1`, [u])).rows[0].role, 'manager');
    // Old requests still work: the old app only touches leave_requests and the (now refused) balance, so submit fails loudly, never silently.
  });

  test('freeze: a hire by old code gets the start date set to today (Singapore) and is flagged; a typed start date is kept', async () => {
    const w = await legacyWorld();
    await w.pool.query(MIG_B);
    const sgToday = (await w.pool.query(`SELECT (clock_timestamp() AT TIME ZONE 'Asia/Singapore')::date::text AS d`)).rows[0].d;
    const a = await addMember(w.pool, w.s.cafe, 'staff');
    const b = await addMember(w.pool, w.s.cafe, 'staff', { start: '2026-02-02' });
    const row = async (u: string) => (await w.pool.query(`SELECT start_date::text AS start_date, created_after_cutover FROM cafe_memberships WHERE user_id = $1`, [u])).rows[0];
    assert.deepEqual(await row(a.userId), { start_date: sgToday, created_after_cutover: true });
    assert.deepEqual(await row(b.userId), { start_date: '2026-02-02', created_after_cutover: true });
    assert.equal((await row(w.staff.userId)).created_after_cutover, false);
  });

  test('cut-over aborts cleanly on a lock timeout: nothing is written and a re-run works', async () => {
    const w = await legacyWorld();
    const blocker = new Client({ connectionString: (w.pool as unknown as { options: { connectionString: string } }).options.connectionString });
    await blocker.connect();
    clients.push(blocker);
    await blocker.query('BEGIN');
    await blocker.query(`UPDATE cafe_memberships SET hourly_rate = 9 WHERE user_id = $1`, [w.staff.userId]); // an in-flight old-app write
    const runner = new Client({ connectionString: (w.pool as unknown as { options: { connectionString: string } }).options.connectionString });
    await runner.connect();
    clients.push(runner);
    await assert.rejects(runner.query(MIG_B), /lock timeout/);
    await runner.query('ROLLBACK').catch(() => {});
    await blocker.query('COMMIT');
    const n = (await w.pool.query(`SELECT (SELECT count(*) FROM leave_years)::int AS y, (SELECT count(*) FROM leave_cutover)::int AS c,
                                          (SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_leave_cutover_freeze')::int AS t`)).rows[0];
    assert.deepEqual(n, { y: 0, c: 0, t: 0 });
    await w.pool.query(MIG_B);
    assert.equal((await w.pool.query(`SELECT count(*)::int AS n FROM leave_cutover`)).rows[0].n, 1);
  });

  test('cut-over: re-running a finished one is a no-op even while a live write holds the tables (it never waits for a lock)', async () => {
    const w = await legacyWorld();
    await w.pool.query(MIG_B);
    const url = (w.pool as unknown as { options: { connectionString: string } }).options.connectionString;
    const blocker = new Client({ connectionString: url });
    await blocker.connect();
    clients.push(blocker);
    await blocker.query('BEGIN');
    await blocker.query(`UPDATE cafe_memberships SET hourly_rate = 9 WHERE user_id = $1`, [w.staff.userId]); // holds ROW EXCLUSIVE on the table
    const runner = new Client({ connectionString: url });
    await runner.connect();
    clients.push(runner);
    await runner.query(MIG_B); // must return without waiting for the blocker (it would time out after 5 seconds otherwise)
    await blocker.query('COMMIT');
    assert.equal((await w.pool.query(`SELECT count(*)::int AS n FROM leave_cutover`)).rows[0].n, 1);
  });

  test('re-apply after a rollback stops, writes nothing and names anyone hired during the first freeze', async () => {
    const w = await legacyWorld();
    await w.pool.query(MIG_B);
    const hire = await addMember(w.pool, w.s.cafe, 'part_timer'); // old-code hire during the freeze: flagged
    await w.pool.query(ROLLBACK);
    await w.pool.query(`UPDATE cafe_memberships SET annual_leave_balance = 8 WHERE user_id = $1`, [hire.userId]); // the restored old app
    await assert.rejects(w.pool.query(MIG_B), (e: Error) => /cut-over stopped, nothing was written/.test(e.message) && e.message.includes(hire.membershipId));
    assert.equal((await w.pool.query(`SELECT count(*)::int AS n FROM leave_years`)).rows[0].n, 0);
    assert.equal((await w.pool.query(`SELECT count(*)::int AS n FROM leave_cutover`)).rows[0].n, 0);
    assert.equal((await w.pool.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'trg_leave_cutover_freeze'`)).rows[0].n, 0);
    // The documented manual step: confirm the figure (8 here), clear the flag, run again. The figure is kept as typed.
    await w.pool.query(`UPDATE cafe_memberships SET created_after_cutover = FALSE WHERE user_id = $1`, [hire.userId]);
    await w.pool.query(MIG_B);
    assert.equal((await remaining(w.s, hire.userId, 'annual', 2026)).rem, 8, 'the confirmed eight days are the 2026 balance');
  });

  test('rollback rehearsal: apply, roll back, re-apply, with members hired in between by the old code and by the new code', async () => {
    const w = await legacyWorld();
    await w.pool.query(MIG_B);
    const first = await recs(w.pool, w.staff.userId);

    // Between the freeze and the rollback: one hire by old code (no start date typed: the freeze sets it to today, and the
    // unused legacy default of 14 must never be snapshotted), one by new code (typed start date 15 March 2026, whose normal entitlement is 11, not 14).
    const oldHire = await addMember(w.pool, w.s.cafe, 'staff');
    const newHire = await inTx(w.pool, w.s.owner, async (tx) => {
      await lockCafeShared(bc(tx), w.s.cafe);
      const u = (await tx.query(`INSERT INTO profiles (phone_e164, full_name, pin_hash) VALUES ('+6592220000', 'New', 'x') RETURNING id`)).rows[0].id;
      await tx.query(`INSERT INTO cafe_memberships (cafe_id, user_id, role, start_date) VALUES ($1, $2, 'staff', '2026-03-15')`, [w.s.cafe, u]);
      return u as string;
    });
    // The new app also gave the owner's adjustment on the staff member before the rollback: it is lost with the records.
    await w.pool.query(`UPDATE leave_years SET adjustment = 99 WHERE user_id = $1`, [w.staff.userId]);

    await w.pool.query(ROLLBACK);
    assert.equal((await w.pool.query(`SELECT count(*)::int AS n FROM leave_years`)).rows[0].n, 0);
    assert.equal((await w.pool.query(`SELECT count(*)::int AS n FROM leave_cutover`)).rows[0].n, 0);
    assert.equal((await w.pool.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'trg_leave_cutover_freeze'`)).rows[0].n, 0);
    // The old app can write balances again.
    await w.pool.query(`UPDATE cafe_memberships SET annual_leave_balance = annual_leave_balance - 1 WHERE user_id = $1`, [w.staff.userId]);
    await w.pool.query(`UPDATE cafe_memberships SET annual_leave_balance = annual_leave_balance + 1 WHERE user_id = $1`, [w.staff.userId]);
    // The rollback can be run twice.
    await w.pool.query(ROLLBACK);
    // The flag survives the rollback.
    assert.equal((await w.pool.query(`SELECT created_after_cutover FROM cafe_memberships WHERE user_id = $1`, [oldHire.userId])).rows[0].created_after_cutover, true);

    // Both people hired in between are flagged, so the re-run stops and names them, writing nothing.
    await assert.rejects(w.pool.query(MIG_B), /cut-over stopped, nothing was written/);
    assert.equal((await w.pool.query(`SELECT count(*)::int AS n FROM leave_years`)).rows[0].n, 0);
    // The documented manual step: set their starting balances (the new hire's normal 11, the old hire's confirmed 5), clear the flags, run again.
    await w.pool.query(`UPDATE cafe_memberships SET annual_leave_balance = 11 WHERE user_id = $1`, [newHire]);
    await w.pool.query(`UPDATE cafe_memberships SET annual_leave_balance = 5 WHERE user_id = $1`, [oldHire.userId]);
    await w.pool.query(`UPDATE cafe_memberships SET created_after_cutover = FALSE WHERE user_id = ANY($1::uuid[])`, [[newHire, oldHire.userId]]);
    await w.pool.query(MIG_B);
    assert.deepEqual(await recs(w.pool, w.staff.userId), first, 'the snapshot is the same again, the lost adjustment is gone');
    assert.equal((await remaining(w.s, newHire, 'annual', 2026)).rem, 11);
    assert.equal((await remaining(w.s, oldHire.userId, 'annual', 2026)).rem, 5);
  });
});
