import type { Pool } from 'pg';
import { pool as defaultPool } from './pool.js';

export interface PingInput {
  groupId: string;
  userId: string;
  lat: number;
  lng: number;
  accuracy?: number;
  speed?: number;
  heading?: number;
  battery?: number;
  clientTs?: string;
}

// Both writes share one transaction so the per-user "latest" row can never
// drift from the append-only history (either both land or neither does).
export async function insertPing(
  input: PingInput,
  pool: Pool = defaultPool,
): Promise<void> {
  const {
    groupId,
    userId,
    lat,
    lng,
    accuracy,
    speed,
    heading,
    battery,
    clientTs,
  } = input;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // ST_MakePoint takes longitude first, then latitude, so $4 (lng) precedes
    // $3 (lat) in the point construction.
    await client.query(
      `INSERT INTO location_pings (group_id, user_id, geom, accuracy_m, speed_mps, heading_deg, battery, client_ts)
       VALUES ($1, $2, ST_SetSRID(ST_MakePoint($4, $3), 4326)::geography, $5, $6, $7, $8, $9)`,
      [
        groupId,
        userId,
        lat,
        lng,
        accuracy ?? null,
        speed ?? null,
        heading ?? null,
        battery ?? null,
        clientTs ?? null,
      ],
    );

    await client.query(
      `INSERT INTO latest_locations (group_id, user_id, geom, speed_mps, heading_deg, server_ts)
       VALUES ($1, $2, ST_SetSRID(ST_MakePoint($4, $3), 4326)::geography, $5, $6, now())
       ON CONFLICT (group_id, user_id) DO UPDATE
         SET geom = EXCLUDED.geom, speed_mps = EXCLUDED.speed_mps, heading_deg = EXCLUDED.heading_deg, server_ts = now()`,
      [groupId, userId, lat, lng, speed ?? null, heading ?? null],
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    // Release in finally so the connection returns to the pool even if ROLLBACK
    // itself throws.
    client.release();
  }
}
