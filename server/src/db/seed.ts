import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import pg from 'pg';
import { config } from '../config.js';

const here = dirname(fileURLToPath(import.meta.url));
const SEED_FILE = resolve(here, '..', '..', 'migrations', 'seed.sql');

/** Apply the idempotent demo seed against the given database. */
export async function seed(connectionString: string = config.databaseUrl): Promise<void> {
  const sql = readFileSync(SEED_FILE, 'utf8');
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(sql);
    console.log('[seed] applied seed.sql');
  } finally {
    await client.end();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  seed()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[seed] error:', err);
      process.exit(1);
    });
}
