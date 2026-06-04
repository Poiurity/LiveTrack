import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';
import { config } from '../config.js';
import { ensureTestDb } from '../test/db.js';
import { insertPing } from '../db/pings.js';
import {
  distancePerMember,
  speedStats,
  pairwiseDistances,
  centroidAndBbox,
  geofenceMembers,
  userTrailGeoJSON,
  groupAnalytics,
} from './queries.js';
import { attachWsServer, type WsServerHandle } from '../ws/wsServer.js';
import type { Identity } from '../ws/types.js';
import { openClient } from '../test/wsClient.js';

const suite = config.testDatabaseUrl ? describe : describe.skip;

// Fixed fixture ids (distinct from seed.sql so the suites do not interfere).
const G = '00000000-0000-0000-0000-0000000000aa';
const GE = '00000000-0000-0000-0000-0000000000ee';
const U1 = '00000000-0000-0000-0000-0000000000b1';
const U2 = '00000000-0000-0000-0000-0000000000b2';

async function countPings(pool: Pool, groupId: string): Promise<number> {
  const r = await pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM location_pings WHERE group_id = $1',
    [groupId],
  );
  return r.rows[0]?.n ?? 0;
}

suite('analytics + persistence (integration)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = await ensureTestDb();
    await pool.query(
      `INSERT INTO users (id, display_name) VALUES ($1,'Ann'),($2,'Ben') ON CONFLICT (id) DO NOTHING`,
      [U1, U2],
    );
    await pool.query(
      `INSERT INTO groups (id, name, join_code) VALUES ($1,'Fix','TESTG'),($2,'E2E','TESTE')
       ON CONFLICT (id) DO NOTHING`,
      [G, GE],
    );
    // Clean slate for the fixture group, then insert known pings.
    await pool.query('DELETE FROM location_pings WHERE group_id = $1', [G]);
    await pool.query('DELETE FROM latest_locations WHERE group_id = $1', [G]);
    await insertPing({ groupId: G, userId: U1, lat: 37.0, lng: 127.0, speed: 1.0 }, pool);
    await insertPing({ groupId: G, userId: U1, lat: 37.001, lng: 127.0, speed: 3.0 }, pool);
    await insertPing({ groupId: G, userId: U2, lat: 37.0, lng: 127.001, speed: 0.5 }, pool);
  }, 30000);

  afterAll(async () => {
    await pool?.end();
  });

  it('persists pings and upserts one latest row per user', async () => {
    expect(await countPings(pool, G)).toBe(3);
    const latest = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM latest_locations WHERE group_id = $1',
      [G],
    );
    expect(latest.rows[0]?.n).toBe(2);
  });

  it('distance per member sums consecutive pings in metres', async () => {
    const rows = await distancePerMember(pool, G, '1 hours');
    const u1 = rows.find((r) => r.userId === U1);
    expect(u1).toBeDefined();
    // 0.001 degrees of latitude is about 111 m.
    expect(u1?.meters ?? 0).toBeGreaterThan(100);
    expect(u1?.meters ?? 0).toBeLessThan(125);
    // U2 has a single ping, so it has no traversed distance.
    expect(rows.find((r) => r.userId === U2)).toBeUndefined();
  });

  it('computes avg and max speed per member', async () => {
    const rows = await speedStats(pool, G, '1 hours');
    const u1 = rows.find((r) => r.userId === U1);
    expect(u1?.avgSpeedMps).toBeCloseTo(2.0, 5);
    expect(u1?.maxSpeedMps).toBeCloseTo(3.0, 5);
  });

  it('computes current pairwise distances', async () => {
    const rows = await pairwiseDistances(pool, G);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.meters).toBeGreaterThan(100);
    expect(rows[0]?.meters).toBeLessThan(200);
  });

  it('returns a centroid point and a bounding box', async () => {
    const { centroid, bbox } = await centroidAndBbox(pool, G);
    expect(centroid?.['type']).toBe('Point');
    expect(bbox).not.toBeNull();
  });

  it('finds members within a geofence radius', async () => {
    const within = await geofenceMembers(pool, G, 37.0, 127.001, 50);
    expect(within).toContain(U2);
    expect(within).not.toContain(U1);
  });

  it('returns a per-user trail as a GeoJSON LineString', async () => {
    const trail = await userTrailGeoJSON(pool, G, U1, '1 hours');
    expect(trail?.['type']).toBe('LineString');
    expect((trail?.['coordinates'] as unknown[]).length).toBe(2);
  });

  it('bundles group analytics and rejects an invalid window', async () => {
    const data = await groupAnalytics(pool, G, '1h');
    expect(data.distances.length).toBe(1);
    expect(data.speeds.length).toBe(2);
    expect(data.pairwise.length).toBe(1);
    expect(data.centroid?.['type']).toBe('Point');
    await expect(groupAnalytics(pool, G, 'nope')).rejects.toThrow();
  });

  it('fans out, persists, and serves analytics end to end over WS', async () => {
    const identities: Record<string, Identity> = {
      't1': { userId: U1, displayName: 'Ann' },
      't2': { userId: U2, displayName: 'Ben' },
    };
    await pool.query('DELETE FROM location_pings WHERE group_id = $1', [GE]);
    await pool.query('DELETE FROM latest_locations WHERE group_id = $1', [GE]);

    const httpServer: Server = createServer();
    const handle: WsServerHandle = attachWsServer(httpServer, {
      maxFrameBytes: 8192,
      maxBuffered: 1_000_000,
      heartbeatIntervalMs: 60_000,
      ratePerSec: 100,
      authenticate: (req) => {
        const t = new URL(req.url ?? '', 'http://localhost').searchParams.get('token');
        return t ? identities[t] ?? null : null;
      },
      onLocation: (conn, frame) =>
        insertPing(
          { groupId: frame.groupId, userId: conn.userId, lat: frame.lat, lng: frame.lng, speed: frame.speed },
          pool,
        ),
      onAnalytics: async (conn, frame) => {
        const data = await groupAnalytics(pool, frame.groupId, frame.window);
        conn.ws.send(JSON.stringify({ type: 'analytics', groupId: frame.groupId, window: frame.window, data }));
      },
    });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    const port = (httpServer.address() as AddressInfo).port;

    try {
      const c1 = await openClient(`ws://127.0.0.1:${port}/?token=t1`);
      const c2 = await openClient(`ws://127.0.0.1:${port}/?token=t2`);
      await c1.next((f) => f['type'] === 'welcome');
      await c2.next((f) => f['type'] === 'welcome');
      c1.send({ type: 'join', groupId: GE });
      c2.send({ type: 'join', groupId: GE });
      await c2.next((f) => f['type'] === 'presence' && (f['members'] as unknown[]).length === 2);

      c1.send({ type: 'location', groupId: GE, lat: 37.0, lng: 127.0, speed: 2 });
      // (a) fan-out reaches the other member
      const loc = await c2.next((f) => f['type'] === 'location');
      expect(loc['userId']).toBe(U1);

      // (b) the ping is persisted (onLocation runs after the broadcast, so poll)
      const start = Date.now();
      while ((await countPings(pool, GE)) < 1 && Date.now() - start < 2000) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(await countPings(pool, GE)).toBe(1);

      // (c) analytics over WS returns the persisted position
      c1.send({ type: 'analytics', groupId: GE, window: '1h' });
      const analytics = await c1.next((f) => f['type'] === 'analytics');
      const data = analytics['data'] as { centroid: Record<string, unknown> | null };
      expect(data.centroid?.['type']).toBe('Point');

      c1.close();
      c2.close();
    } finally {
      handle.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
