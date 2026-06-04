import type {
  AnalyticsRequestFrame,
  ClientFrame,
  Connection,
  ErrorFrame,
  JoinFrame,
  LeaveFrame,
  LocationFrame,
  PresenceFrame,
  ServerFrame,
} from './types.js';
import type { Registry } from './registry.js';
import type { Throttle } from './throttle.js';

export interface HandlerContext {
  registry: Registry;
  throttle: Throttle;
  maxBuffered: number;
  now: () => number;
  /** Wired in Phase 4 to persist a ping and answer analytics. */
  onLocation?: (conn: Connection, frame: LocationFrame) => void | Promise<void>;
  onAnalytics?: (conn: Connection, frame: AnalyticsRequestFrame) => void | Promise<void>;
}

export function sendFrame(conn: Connection, frame: ServerFrame): void {
  conn.ws.send(JSON.stringify(frame));
}

export function makeError(
  code: string,
  message: string,
  severity: ErrorFrame['severity'] = 'permanent',
  retryable = false,
): ErrorFrame {
  return { type: 'error', code, severity, retryable, message };
}

function presenceFrame(registry: Registry, groupId: string): PresenceFrame {
  return { type: 'presence', groupId, members: registry.presenceFor(groupId) };
}

export function handleJoin(ctx: HandlerContext, conn: Connection, frame: JoinFrame): void {
  ctx.registry.join(conn.id, frame.groupId);
  // Presence to the whole room, including the joiner (so it learns who is here).
  ctx.registry.broadcast(frame.groupId, presenceFrame(ctx.registry, frame.groupId));
}

export function handleLeave(ctx: HandlerContext, conn: Connection, frame: LeaveFrame): void {
  const left = ctx.registry.leave(conn.id, frame.groupId);
  if (left) {
    ctx.registry.broadcast(frame.groupId, presenceFrame(ctx.registry, frame.groupId));
  }
}

export async function handleLocation(
  ctx: HandlerContext,
  conn: Connection,
  frame: LocationFrame,
): Promise<void> {
  // A client may only send location for a group it has joined (SPEC section 4).
  if (!conn.groups.has(frame.groupId)) {
    sendFrame(conn, makeError('not_joined', `not a member of group ${frame.groupId}`));
    return;
  }
  // Server-side throttle: do not trust the client to rate-limit.
  if (!ctx.throttle.allow(conn.userId, ctx.now())) {
    return; // dropped
  }

  ctx.registry.broadcast(
    frame.groupId,
    {
      type: 'location',
      groupId: frame.groupId,
      userId: conn.userId,
      lat: frame.lat,
      lng: frame.lng,
      speed: frame.speed,
      heading: frame.heading,
      ts: frame.ts,
    },
    { exceptConnectionId: conn.id, respectBackpressure: true, maxBuffered: ctx.maxBuffered },
  );

  // Persistence (Phase 4).
  if (ctx.onLocation) await ctx.onLocation(conn, frame);
}

export async function handleAnalytics(
  ctx: HandlerContext,
  conn: Connection,
  frame: AnalyticsRequestFrame,
): Promise<void> {
  if (ctx.onAnalytics) {
    await ctx.onAnalytics(conn, frame);
    return;
  }
  sendFrame(conn, makeError('not_implemented', 'analytics are not available yet'));
}

export async function dispatch(
  ctx: HandlerContext,
  conn: Connection,
  frame: ClientFrame,
): Promise<void> {
  switch (frame.type) {
    case 'join':
      return handleJoin(ctx, conn, frame);
    case 'leave':
      return handleLeave(ctx, conn, frame);
    case 'location':
      return handleLocation(ctx, conn, frame);
    case 'analytics':
      return handleAnalytics(ctx, conn, frame);
  }
}
