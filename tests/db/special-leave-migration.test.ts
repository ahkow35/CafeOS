/**
 * db/migrations/2026-12-19-special-leave.sql, run against a throwaway Postgres: it must move a database
 * in the OLD shape (leave_type allows only annual and medical, no types table) to the same shape as
 * db/schema.sql, seed the two default types once, keep old code working, and do nothing on a re-run.
 * Skipped unless TEST_DATABASE_URL is set (local databases only).
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { assertLocalDatabaseUrl } from '../http/harness';

const adminUrl = process.env.TEST_DATABASE_URL;
const skip = adminUrl ? false : 'TEST_DATABASE_URL not set';
const REPO = path.resolve(__dirname, '..', '..');
const SCHEMA = readFileSync(path.join(REPO, 'db', 'schema.sql'), 'utf8');
const MIGRATION = readFileSync(path.join(REPO, 'db', 'migrations', '2026-12-19-special-leave.sql'), 'utf8');

let admin: Pool;
const dbs: string[] = [];
const pools: Pool[] = [];

async function freshDb(): Promise<Pool> {
  const name = `cafeos_mig_${randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  dbs.push(name);
  const u = new URL(adminUrl!);
  u.pathname = `/${name}`;
  const pool = new Pool({ connectionString: u.toString(), max: 2 });
  pools.push(pool);
  await pool.query(SCHEMA);
  return pool;
}

/** Turns a database built from the current schema.sql back into the shape production has today. */
async function toOldShape(pool: Pool, oldConstraintName: string): Promise<void> {
  await pool.query(`
    ALTER TABLE public.leave_requests
      DROP CONSTRAINT leave_requests_special_type_fk,
      DROP CONSTRAINT leave_requests_special_type_consistent,
      DROP CONSTRAINT leave_requests_leave_type_check,
      DROP COLUMN special_leave_type_id;
    ALTER TABLE public.leave_requests ADD CONSTRAINT ${oldConstraintName} CHECK (leave_type IN ('annual', 'medical'));
    DROP TABLE public.special_leave_types;`);
  const { rows } = await pool.query<{ def: string }>(`SELECT pg_get_functiondef('public.log_leave_change'::regproc) AS def`);
  const old = rows[0].def.replace(" AND OLD.leave_type <> 'special'", '');
  assert.notEqual(old, rows[0].def, 'the audit change must be in the function to be reverted');
  await pool.query(old);
}

async function shape(pool: Pool) {
  const q = async (text: string) => (await pool.query(text)).rows;
  return {
    constraints: await q(`SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
                           WHERE conrelid IN ('public.leave_requests'::regclass, 'public.special_leave_types'::regclass) ORDER BY 1, 2`),
    indexes: await q(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE tablename IN ('leave_requests', 'special_leave_types') ORDER BY 1, 2`),
    triggers: await q(`SELECT tgrelid::regclass::text AS tbl, tgname FROM pg_trigger
                        WHERE NOT tgisinternal AND tgrelid IN ('public.leave_requests'::regclass, 'public.special_leave_types'::regclass) ORDER BY 1, 2`),
    audit: await q(`SELECT pg_get_functiondef('public.log_leave_change'::regproc) AS def`),
    columns: await q(`SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
                       WHERE table_name IN ('leave_requests', 'special_leave_types') ORDER BY 1, 2`),
  };
}

const types = async (pool: Pool) =>
  (await pool.query(`SELECT id, cafe_id, name, active, created_at FROM special_leave_types ORDER BY cafe_id, name`)).rows;

describe('special leave migration', { skip }, () => {
  before(async () => {
    assertLocalDatabaseUrl(adminUrl!);
    admin = new Pool({ connectionString: adminUrl, max: 1 });
  });
  after(async () => {
    for (const p of pools) await p.end().catch(() => {});
    for (const d of dbs) await admin.query(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
  });

  // 'chk_old_name' proves the old check is found by what it says, not by its default name.
  for (const oldName of ['leave_requests_leave_type_check', 'chk_old_name']) {
    test(`from the old shape (check named ${oldName}): seeds once, matches schema.sql, keeps old code working, re-run is a no-op`, async () => {
      const pool = await freshDb();
      await toOldShape(pool, oldName);

      const c1 = (await pool.query(`INSERT INTO cafes (slug, name, status) VALUES ('mig-a', 'A', 'active') RETURNING id`)).rows[0].id;
      const c2 = (await pool.query(`INSERT INTO cafes (slug, name, status) VALUES ('mig-b', 'B', 'pending') RETURNING id`)).rows[0].id;
      const u = (await pool.query(`INSERT INTO profiles (phone_e164, full_name, pin_hash) VALUES ('+6580009999', 'Mig', 'x') RETURNING id`)).rows[0].id;
      await pool.query(`INSERT INTO cafe_memberships (cafe_id, user_id, role) VALUES ($1, $2, 'staff')`, [c1, u]);
      await pool.query(`INSERT INTO leave_requests (cafe_id, user_id, leave_type, start_date, end_date, days_requested)
                        VALUES ($1, $2, 'annual', '2026-03-01', '2026-03-02', 2), ($1, $2, 'medical', '2026-04-01', '2026-04-01', 1)`, [c1, u]);
      await assert.rejects(pool.query(`INSERT INTO leave_requests (cafe_id, user_id, leave_type, start_date, end_date, days_requested)
                                       VALUES ($1, $2, 'special', '2026-05-01', '2026-05-01', 1)`, [c1, u]), /check constraint/);

      await pool.query(MIGRATION);

      // Both cafés (pending too) get exactly the two defaults.
      const first = await types(pool);
      assert.deepEqual(first.map((t) => [t.cafe_id === c1 ? 'a' : 'b', t.name, t.active]).sort(),
        [['a', 'Compassionate', true], ['a', 'Hospitalisation', true], ['b', 'Compassionate', true], ['b', 'Hospitalisation', true]]);
      assert.ok(c2);

      // Existing requests are untouched and have no type.
      const old = (await pool.query(`SELECT leave_type, special_leave_type_id FROM leave_requests ORDER BY leave_type`)).rows;
      assert.deepEqual(old, [{ leave_type: 'annual', special_leave_type_id: null }, { leave_type: 'medical', special_leave_type_id: null }]);

      // Same shape as a database built from schema.sql.
      const fresh = await freshDb();
      assert.deepEqual(await shape(pool), await shape(fresh));

      // Old code still works: it writes annual and medical with no type id.
      await pool.query(`INSERT INTO leave_requests (cafe_id, user_id, leave_type, start_date, end_date, days_requested)
                        VALUES ($1, $2, 'annual', '2026-06-01', '2026-06-01', 1)`, [c1, u]);
      await pool.query(`UPDATE cafe_memberships SET annual_leave_balance = annual_leave_balance - 1 WHERE cafe_id = $1 AND user_id = $2`, [c1, u]);
      await pool.query(`DELETE FROM leave_requests WHERE start_date = '2026-06-01'`);

      // An owner's edits survive a re-run: nothing is re-seeded, nothing else changes.
      await pool.query(`UPDATE special_leave_types SET name = 'Bereavement' WHERE cafe_id = $1 AND name = 'Compassionate'`, [c1]);
      await pool.query(`UPDATE special_leave_types SET active = FALSE WHERE cafe_id = $1 AND name = 'Hospitalisation'`, [c1]);
      const beforeRerun = { shape: await shape(pool), types: await types(pool) };
      await pool.query(MIGRATION);
      assert.deepEqual({ shape: await shape(pool), types: await types(pool) }, beforeRerun);
      assert.equal(beforeRerun.types.length, 4);
    });
  }

  test('a re-run seeds a café that has no types at all', async () => {
    const pool = await freshDb();
    const c = (await pool.query(`INSERT INTO cafes (slug, name, status) VALUES ('mig-late', 'L', 'active') RETURNING id`)).rows[0].id;
    await pool.query(MIGRATION); // a re-run on a current database seeds a café that has no types yet, and nothing else
    assert.deepEqual((await types(pool)).map((t) => t.name), ['Compassionate', 'Hospitalisation']);
    assert.ok(c);
  });
});
