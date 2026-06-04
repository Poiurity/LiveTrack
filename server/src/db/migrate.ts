import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import pg from 'pg';
import { config } from '../config.js';

const here = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(here, '..', '..', 'migrations');

/**
 * Apply every `migrations/*.sql` file (except seed.sql) in numeric order, once.
 * Tracking lives in `schema_migrations`; each file runs inside a transaction so
 * a failure leaves no partial migration behind.
 */
export async function migrate(connectionString: string = config.databaseUrl): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql') && f !== 'seed.sql')
      .sort();

    const done = new Set(
      (
        await client.query<{ version: string }>('SELECT version FROM schema_migrations')
      ).rows.map((r) => r.version),
    );

    for (const file of files) {
      if (done.has(file)) continue;
      const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
        console.log(`[migrate] applied ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }

    if (applied.length === 0) console.log('[migrate] no new migrations');
    return applied;
  } finally {
    await client.end();
  }
}

// Allow `npm run migrate` to run this file directly.
const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  migrate()
    .then((applied) => {
      console.log(`[migrate] done, ${applied.length} applied`);
      process.exit(0);
    })
    .catch((err) => {
      console.error('[migrate] error:', err);
      process.exit(1);
    });
}
