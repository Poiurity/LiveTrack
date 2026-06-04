import type {
  Queryable,
  MemberDistance,
  MemberSpeed,
  PairwiseDistance,
  GeoJson,
  GroupAnalytics,
} from './types.js';
import { windowToInterval } from './window.js';

// pg may return numeric/float8 columns as strings, so every numeric output is
// wrapped in Number(). ST_AsGeoJSON returns TEXT, so geometry columns are
// JSON.parse'd when non-null. The window/interval is always a bind parameter
// ($n::interval), never interpolated, to keep it off the SQL string.

/**
 * Total ground distance each member covered in the window. Distance is summed
 * between consecutive pings (per user, ordered by time) using the geography
 * overload of ST_Distance, which returns metres.
 */
export async function distancePerMember(
  db: Queryable,
  groupId: string,
  interval: string,
): Promise<MemberDistance[]> {
  const result = await db.query<{ user_id: string; meters: string }>(
    `WITH ordered AS (
       SELECT user_id, geom, lag(geom) OVER (PARTITION BY user_id ORDER BY server_ts) AS prev
       FROM location_pings WHERE group_id = $1 AND server_ts > now() - $2::interval
     )
     SELECT user_id, coalesce(sum(ST_Distance(prev, geom)), 0) AS meters
     FROM ordered WHERE prev IS NOT NULL GROUP BY user_id`,
    [groupId, interval],
  );
  return result.rows.map((row) => ({ userId: row.user_id, meters: Number(row.meters) }));
}

/** Average and peak reported speed (m/s) per member over the window. */
export async function speedStats(
  db: Queryable,
  groupId: string,
  interval: string,
): Promise<MemberSpeed[]> {
  const result = await db.query<{ user_id: string; avg_speed: string; max_speed: string }>(
    `SELECT user_id, coalesce(avg(speed_mps), 0) AS avg_speed, coalesce(max(speed_mps), 0) AS max_speed
     FROM location_pings WHERE group_id = $1 AND server_ts > now() - $2::interval AND speed_mps IS NOT NULL
     GROUP BY user_id`,
    [groupId, interval],
  );
  return result.rows.map((row) => ({
    userId: row.user_id,
    avgSpeedMps: Number(row.avg_speed),
    maxSpeedMps: Number(row.max_speed),
  }));
}

/**
 * Current straight-line distance (metres) between every unordered pair of
 * members. The a.user_id < b.user_id join condition yields each pair once.
 */
export async function pairwiseDistances(
  db: Queryable,
  groupId: string,
): Promise<PairwiseDistance[]> {
  const result = await db.query<{ u1: string; u2: string; meters: string }>(
    `SELECT a.user_id AS u1, b.user_id AS u2, ST_Distance(a.geom, b.geom) AS meters
     FROM latest_locations a JOIN latest_locations b ON a.group_id = b.group_id AND a.user_id < b.user_id
     WHERE a.group_id = $1 ORDER BY meters ASC`,
    [groupId],
  );
  return result.rows.map((row) => ({ u1: row.u1, u2: row.u2, meters: Number(row.meters) }));
}

/**
 * Centroid and bounding box of the group's current positions. The aggregate
 * always returns one row, but ST_Collect over zero geometries is NULL, so the
 * GeoJSON fields can be null; an empty result set is handled explicitly too.
 */
export async function centroidAndBbox(
  db: Queryable,
  groupId: string,
): Promise<{ centroid: GeoJson; bbox: GeoJson }> {
  const result = await db.query<{ centroid: string | null; bbox: string | null }>(
    `SELECT ST_AsGeoJSON(ST_Centroid(ST_Collect(geom::geometry))) AS centroid,
            ST_AsGeoJSON(ST_Envelope(ST_Collect(geom::geometry)))  AS bbox
     FROM latest_locations WHERE group_id = $1`,
    [groupId],
  );
  const row = result.rows[0];
  if (!row) return { centroid: null, bbox: null };
  return {
    centroid: row.centroid === null ? null : (JSON.parse(row.centroid) as GeoJson),
    bbox: row.bbox === null ? null : (JSON.parse(row.bbox) as GeoJson),
  };
}

/**
 * IDs of members currently within radiusM metres of (lat, lng). ST_MakePoint
 * takes longitude first then latitude, so $3 (lng) precedes $2 (lat).
 */
export async function geofenceMembers(
  db: Queryable,
  groupId: string,
  lat: number,
  lng: number,
  radiusM: number,
): Promise<string[]> {
  const result = await db.query<{ user_id: string }>(
    `SELECT user_id FROM latest_locations
     WHERE group_id = $1 AND ST_DWithin(geom, ST_MakePoint($3, $2)::geography, $4)`,
    [groupId, lat, lng, radiusM],
  );
  return result.rows.map((row) => row.user_id);
}

/** One member's path over the window as a GeoJSON LineString, or null if empty. */
export async function userTrailGeoJSON(
  db: Queryable,
  groupId: string,
  userId: string,
  interval: string,
): Promise<GeoJson> {
  const result = await db.query<{ line: string | null }>(
    `SELECT ST_AsGeoJSON(ST_MakeLine(geom::geometry ORDER BY server_ts)) AS line
     FROM location_pings WHERE group_id = $1 AND user_id = $2 AND server_ts > now() - $3::interval`,
    [groupId, userId, interval],
  );
  const row = result.rows[0];
  if (!row || row.line === null) return null;
  return JSON.parse(row.line) as GeoJson;
}

/**
 * Full analytics bundle for a group over a validated window. windowToInterval
 * doubles as the window allow-list, so an unmapped window is a hard error.
 */
export async function groupAnalytics(
  db: Queryable,
  groupId: string,
  window: string,
): Promise<GroupAnalytics> {
  const interval = windowToInterval(window);
  if (interval === null) throw new Error(`invalid window: ${window}`);

  const [distances, speeds, pairwise, geo] = await Promise.all([
    distancePerMember(db, groupId, interval),
    speedStats(db, groupId, interval),
    pairwiseDistances(db, groupId),
    centroidAndBbox(db, groupId),
  ]);

  return {
    groupId,
    window,
    distances,
    speeds,
    pairwise,
    centroid: geo.centroid,
    bbox: geo.bbox,
  };
}
