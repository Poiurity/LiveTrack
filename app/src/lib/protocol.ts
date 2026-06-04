// Wire protocol shared with the hand-written ws server (SPEC section 4). These
// types and the parser are the only contract the client has with the server, so
// they live in the pure, testable lib (no react-native / expo imports).

// ----- Client -> server frames -----

export interface JoinFrame {
  type: 'join';
  groupId: string;
}

export interface LeaveFrame {
  type: 'leave';
  groupId: string;
}

export interface LocationFrame {
  type: 'location';
  groupId: string;
  lat: number;
  lng: number;
  accuracy?: number;
  speed?: number;
  heading?: number;
  battery?: number;
  // ISO 8601 capture time. Important for the offline buffer: a buffered ping
  // carries the moment it was sampled, not the (later) moment it is flushed.
  ts?: string;
}

export interface AnalyticsRequestFrame {
  type: 'analytics';
  groupId: string;
  // Window like "1h" or "15m"; the server maps it to a Postgres interval.
  window: string;
}

export interface AuthFrame {
  type: 'auth';
  token: string;
}

export type ClientFrame =
  | JoinFrame
  | LeaveFrame
  | LocationFrame
  | AnalyticsRequestFrame
  | AuthFrame;

// ----- Server -> client frames -----

export interface WelcomeFrame {
  type: 'welcome';
  userId: string;
  serverTime: string;
}

export interface PresenceMember {
  userId: string;
  displayName: string;
  online: boolean;
}

export interface PresenceFrame {
  type: 'presence';
  groupId: string;
  members: PresenceMember[];
}

// Broadcast of another member's move (the server adds userId).
export interface LocationBroadcastFrame {
  type: 'location';
  groupId: string;
  userId: string;
  lat: number;
  lng: number;
  speed?: number;
  heading?: number;
  ts?: string;
}

export interface AnalyticsData {
  distances: Array<{ userId: string; meters: number }>;
  speeds: Array<{ userId: string; avgSpeedMps: number; maxSpeedMps: number }>;
  pairwise: Array<{ u1: string; u2: string; meters: number }>;
  // GeoJSON geometry objects, or null when the group has no current positions.
  centroid: Record<string, unknown> | null;
  bbox: Record<string, unknown> | null;
}

export interface AnalyticsFrame {
  type: 'analytics';
  groupId: string;
  window: string;
  data: AnalyticsData;
}

export type Severity = 'transient' | 'permanent' | 'partial';

export interface ErrorFrame {
  type: 'error';
  code: string;
  severity: Severity;
  retryable: boolean;
  message: string;
}

export type ServerFrame =
  | WelcomeFrame
  | PresenceFrame
  | LocationBroadcastFrame
  | AnalyticsFrame
  | ErrorFrame;

const SERVER_TYPES = new Set([
  'welcome',
  'presence',
  'location',
  'analytics',
  'error',
]);

/**
 * Parse one inbound text frame into a typed ServerFrame, or null if it is not
 * valid JSON, not an object, or carries an unknown `type`. We deliberately do
 * NOT deep-validate every field here: the server is trusted to send well-formed
 * frames, and being lenient on optional fields (e.g. speed/heading) keeps the
 * client robust to protocol additions. The `type` switch is enough to discriminate.
 */
export function parseServerFrame(text: string): ServerFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const type = (parsed as Record<string, unknown>)['type'];
  if (typeof type !== 'string' || !SERVER_TYPES.has(type)) {
    return null;
  }

  // The set membership above guarantees a known server type; trust the server's
  // shape for the rest of the fields.
  return parsed as ServerFrame;
}
