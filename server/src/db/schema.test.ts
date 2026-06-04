import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Pool } from 'pg';
import { config } from '../config.js';
import { ensureTestDb } from '../test/db.js';
import { seed } from './seed.js';

// DB-backed test: runs only when TEST_DATABASE_URL is set, so the pure-unit
// suite stays runnable without Postgres.
const suite = config.testDatabaseUrl ? describe : describe.skip;

suite('schema (integration)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = await ensureTestDb();
  }, 30000);

  afterAll(async () => {
    await pool?.end();
  });

  it('has the postgis extension enabled', async () => {
    const { rows } = await pool.query("SELECT 1 FROM pg_extension WHERE extname = 'postgis'");
    expect(rows.length).toBe(1);
  });

  it('creates every core table', async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const names = rows.map((r) => r.table_name);
    for (const t of ['users', 'groups', 'memberships', 'location_pings', 'latest_locations']) {
      expect(names).toContain(t);
    }
  });

  it('stores positions as geography(Point,4326)', async () => {
    const { rows } = await pool.query<{ f_table_name: string; type: string; srid: number }>(
      `SELECT f_table_name, type, srid FROM geography_columns
       WHERE f_table_name IN ('location_pings', 'latest_locations')`,
    );
    expect(rows.length).toBe(2);
    for (const r of rows) {
      expect(r.type).toBe('Point');
      expect(r.srid).toBe(4326);
    }
  });

  it('has the SPEC section 3 indexes on location_pings', async () => {
    const { rows } = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'location_pings'`,
    );
    const names = rows.map((r) => r.indexname);
    expect(names).toContain('location_pings_geom_gist');
    expect(names).toContain('location_pings_group_ts');
    expect(names).toContain('location_pings_group_user_ts');
  });

  it('enforces a unique join_code on groups', async () => {
    const { rows } = await pool.query<{ contype: string }>(
      `SELECT con.contype FROM pg_constraint con
       JOIN pg_class rel ON rel.oid = con.conrelid
       WHERE rel.relname = 'groups' AND con.contype = 'u'`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });

  it('applies the demo seed (group DEMO42 with three members)', async () => {
    await seed(config.testDatabaseUrl);
    const group = await pool.query<{ name: string }>(
      `SELECT name FROM groups WHERE join_code = 'DEMO42'`,
    );
    expect(group.rows[0]?.name).toBe('Demo Trip');

    const members = await pool.query(
      `SELECT m.user_id FROM memberships m
       JOIN groups g ON g.id = m.group_id WHERE g.join_code = 'DEMO42'`,
    );
    expect(members.rowCount).toBe(3);
  });
});
