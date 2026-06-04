// Shared WebSocket-layer types. Frame shapes follow SPEC section 4.

/** Minimal socket surface we depend on. Satisfied by ws.WebSocket and by test fakes. */
export interface WsLike {
  send(data: string, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  readonly bufferedAmount: number;
  readonly readyState: number;
}

// ws.WebSocket.OPEN. Kept as a local constant so this module does not import ws.
export const WS_OPEN = 1;

export interface Identity {
  userId: string;
  displayName: string;
}

export interface Connection {
  /** Stable per-socket id (not the user id; one user may have several sockets). */
  id: string;
  userId: string;
  displayName: string;
  ws: WsLike;
  groups: Set<string>;
  /** Heartbeat liveness flag, flipped to true on pong. */
  isAlive: boolean;
}

export interface PresenceMember {
  userId: string;
  displayName: string;
  online: boolean;
}

// Client -> server (validated shapes).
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
  ts?: string;
}
export interface AnalyticsRequestFrame {
  type: 'analytics';
  groupId: string;
  window: string;
}
/** Re-auth control frame: supply a fresh token on an open connection (SPEC section 5). */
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

// Server -> client.
export interface WelcomeFrame {
  type: 'welcome';
  userId: string;
  serverTime: string;
}
export interface PresenceFrame {
  type: 'presence';
  groupId: string;
  members: PresenceMember[];
}
export interface LocationBroadcastFrame {
  type: 'location';
  groupId: string;
  userId: string;
  lat: number;
  lng: number;
  speed?: number | undefined;
  heading?: number | undefined;
  ts?: string | undefined;
}
export interface AnalyticsFrame {
  type: 'analytics';
  groupId: string;
  window: string;
  data: unknown;
}
export interface ErrorFrame {
  type: 'error';
  code: string;
  severity: 'transient' | 'permanent' | 'partial';
  retryable: boolean;
  message: string;
}
export type ServerFrame =
  | WelcomeFrame
  | PresenceFrame
  | LocationBroadcastFrame
  | AnalyticsFrame
  | ErrorFrame;
