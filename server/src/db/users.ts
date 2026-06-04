import type { Pool } from 'pg';
import { pool as defaultPool } from './pool.js';

interface UserRow {
  id: string;
  display_name: string;
}

type Queryable = Pick<Pool, 'query'>;

/**
 * Create a user for a display name, or reuse the earliest existing one with that
 * name. Auth is intentionally minimal (SPEC section 8): the same name maps back
 * to the same user across sessions, which is convenient for the demo. The `db`
 * argument is injectable so this is testable against a throwaway database.
 */
export async function createOrReuseUser(
  displayName: string,
  db: Queryable = defaultPool,
): Promise<{ id: string; displayName: string }> {
  const existing = await db.query<UserRow>(
    'SELECT id, display_name FROM users WHERE display_name = $1 ORDER BY created_at ASC LIMIT 1',
    [displayName],
  );
  const found = existing.rows[0];
  if (found) return { id: found.id, displayName: found.display_name };

  const inserted = await db.query<UserRow>(
    'INSERT INTO users (display_name) VALUES ($1) RETURNING id, display_name',
    [displayName],
  );
  const row = inserted.rows[0];
  if (!row) throw new Error('failed to insert user');
  return { id: row.id, displayName: row.display_name };
}
