import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import { Registry } from './registry.js';
import { Throttle } from './throttle.js';
import { startHeartbeat } from './heartbeat.js';
import { validateFrame } from './protocol.js';
import { dispatch, sendFrame, type HandlerContext } from './handlers.js';
import { CloseCode } from './closeCodes.js';
import type { Connection, Identity } from './types.js';
import { classify, classifyValidation, errorFrameFromFailure } from '../failures/index.js';

export interface WsServerOptions {
  maxFrameBytes: number;
  maxBuffered: number;
  heartbeatIntervalMs: number;
  ratePerSec: number;
  now?: () => number;
  /**
   * Authenticate an upgrade request. Return null to reject (the socket is closed
   * with code 4401). Default: assign an anonymous identity (no auth required).
   */
  authenticate?: (req: IncomingMessage) => Identity | null | Promise<Identity | null>;
  /** Verify a token supplied mid-connection (re-auth path). */
  verifyToken?: (token: string) => Identity | null | Promise<Identity | null>;
  onLocation?: HandlerContext['onLocation'];
  onAnalytics?: HandlerContext['onAnalytics'];
}

function anonymousIdentity(): Identity {
  const userId = randomUUID();
  return { userId, displayName: `user-${userId.slice(0, 8)}` };
}

function toBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw as ArrayBuffer);
}

export interface WsServerHandle {
  registry: Registry;
  wss: WebSocketServer;
  close: () => void;
}

/**
 * Wire the hand-written WS layer onto an HTTP server: handshake auth, registry +
 * rooms, frame validation, dispatch, the re-auth path, the heartbeat reaper, and
 * per-socket cleanup. Database-free so it can be integration-tested on its own.
 */
export function attachWsServer(httpServer: Server, opts: WsServerOptions): WsServerHandle {
  const registry = new Registry();
  const throttle = Throttle.fromRatePerSec(opts.ratePerSec);
  const ctx: HandlerContext = {
    registry,
    throttle,
    maxBuffered: opts.maxBuffered,
    now: opts.now ?? (() => Date.now()),
    onLocation: opts.onLocation,
    onAnalytics: opts.onAnalytics,
  };
  const authenticate = opts.authenticate ?? (() => anonymousIdentity());

  const wss = new WebSocketServer({ server: httpServer });

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    void onConnection(ws, req);
  });

  async function onConnection(ws: WebSocket, req: IncomingMessage): Promise<void> {
    let identity: Identity | null = null;
    try {
      identity = await authenticate(req);
    } catch {
      identity = null;
    }
    if (!identity) {
      // Complete the handshake then close with a distinct code so the client can
      // tell auth failure from a transient drop and stop retrying (SPEC section 8).
      try {
        const failure = classify('auth_failed', 'missing, invalid, or expired token');
        ws.send(JSON.stringify(errorFrameFromFailure(failure)));
      } catch {
        /* socket may already be gone */
      }
      ws.close(CloseCode.AUTH_FAILED, 'auth_failed');
      return;
    }

    const conn: Connection = {
      id: randomUUID(),
      userId: identity.userId,
      displayName: identity.displayName,
      ws,
      groups: new Set(),
      isAlive: true,
    };
    registry.add(conn);

    sendFrame(conn, {
      type: 'welcome',
      userId: conn.userId,
      serverTime: new Date().toISOString(),
    });

    ws.on('pong', () => {
      conn.isAlive = true;
    });

    ws.on('message', (raw: RawData) => {
      const result = validateFrame(toBuffer(raw), opts.maxFrameBytes);
      if (!result.ok) {
        const failure = classifyValidation(result.error.code, result.error.message);
        sendFrame(conn, errorFrameFromFailure(failure));
        ws.close(CloseCode.PROTOCOL_VIOLATION, result.error.code);
        return;
      }
      if (result.frame.type === 'auth') {
        void reauth(conn, result.frame.token);
        return;
      }
      void dispatch(ctx, conn, result.frame).catch((err: unknown) => {
        console.error('[ws] dispatch error', err);
      });
    });

    ws.on('close', () => {
      const groups = registry.remove(conn.id);
      throttle.forget(conn.userId);
      for (const groupId of groups) {
        registry.broadcast(groupId, {
          type: 'presence',
          groupId,
          members: registry.presenceFor(groupId),
        });
      }
    });

    ws.on('error', (err: Error) => {
      console.error('[ws] socket error', err.message);
    });
  }

  async function reauth(conn: Connection, token: string): Promise<void> {
    const identity = opts.verifyToken ? await opts.verifyToken(token) : null;
    if (!identity) {
      sendFrame(conn, errorFrameFromFailure(classify('auth_failed', 're-auth token invalid or expired')));
      return;
    }
    const prevName = conn.displayName;
    conn.userId = identity.userId;
    conn.displayName = identity.displayName;
    if (prevName !== conn.displayName) {
      for (const groupId of conn.groups) {
        registry.broadcast(groupId, {
          type: 'presence',
          groupId,
          members: registry.presenceFor(groupId),
        });
      }
    }
  }

  const stopHeartbeat = startHeartbeat(() => registry.all(), opts.heartbeatIntervalMs);

  const close = (): void => {
    stopHeartbeat();
    for (const conn of registry.all()) conn.ws.close(CloseCode.GOING_AWAY, 'server shutdown');
    wss.close();
  };

  return { registry, wss, close };
}
