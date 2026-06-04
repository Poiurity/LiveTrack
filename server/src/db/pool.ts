import pg from 'pg';
import { config } from '../config.js';

// A single shared pool for the process. The connection string points at the
// PostGIS-enabled Postgres (see docker-compose / .env.example).
export const pool = new pg.Pool({ connectionString: config.databaseUrl });

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: ReadonlyArray<unknown>,
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, params as unknown[] | undefined);
}

export async function healthcheck(): Promise<void> {
  const { rows } = await pool.query('SELECT 1 AS ok');
  if (rows.length !== 1) throw new Error('Database healthcheck (SELECT 1) returned no row');
}
