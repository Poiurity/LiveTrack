import type { Pool } from 'pg';

/** Anything that can run a parameterised query (the shared pool, a client, or a test pool). */
export type Queryable = Pick<Pool, 'query'>;

export interface MemberDistance {
  userId: string;
  meters: number;
}

export interface MemberSpeed {
  userId: string;
  avgSpeedMps: number;
  maxSpeedMps: number;
}

export interface PairwiseDistance {
  u1: string;
  u2: string;
  meters: number;
}

/** Parsed GeoJSON geometry, or null when the group has no current positions. */
export type GeoJson = Record<string, unknown> | null;

export interface GroupAnalytics {
  groupId: string;
  window: string;
  distances: MemberDistance[];
  speeds: MemberSpeed[];
  pairwise: PairwiseDistance[];
  centroid: GeoJson;
  bbox: GeoJson;
}
