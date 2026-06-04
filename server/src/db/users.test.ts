import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Pool } from 'pg';
import { config } from '../config.js';
import { ensureTestDb } from '../test/db.js';
import { createOrReuseUser } from './users.js';

const suite = config.testDatabaseUrl ? describe : describe.skip;

suite('createOrReuseUser (integration)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = await ensureTestDb();
  }, 30000);

  afterAll(async () => {
    await pool?.end();
  });

  it('creates then reuses the same user for a display name', async () => {
    const name = `Repeat-${Date.now()}`;
    const first = await createOrReuseUser(name, pool);
    const second = await createOrReuseUser(name, pool);
    expect(first.id).toBe(second.id);
    expect(first.displayName).toBe(name);
  });
});
