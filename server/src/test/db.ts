import pg from 'pg';
import type { Pool } from 'pg';
import { config } from '../config.js';
import { migrate } from '../db/migrate.js';

/**
 * Ensure the integration test database exists and is migrated, then return a
 * pool for it. The database name is taken from TEST_DATABASE_URL (our own env,
 * not user input) and validated before being interpolated into CREATE DATABASE,
 * which cannot use a bind parameter for the identifier.
 */
export async function ensureTestDb(): Promise<Pool> {
  const testUrl = config.testDatabaseUrl;
  if (!testUrl) throw new Error('TEST_DATABASE_URL is not set');

  const url = new URL(testUrl);
  const dbName = url.pathname.replace(/^\//, '');
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(dbName)) {
    throw new Error(`Unsafe test database name: ${dbName}`);
  }

  const adminUrl = new URL(testUrl);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (exists.rowCount === 0) {
      await admin.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await admin.end();
  }

  await migrate(testUrl);
  return new pg.Pool({ connectionString: testUrl });
}
