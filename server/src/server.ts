import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { pool, healthcheck } from './db/pool.js';
import { insertPing } from './db/pings.js';
import { retryOnceOnTransient } from './db/retry.js';
import { attachWsServer } from './ws/wsServer.js';
import { sendFrame } from './ws/handlers.js';
import { makeAuthenticator, makeTokenVerifier } from './auth/wsAuth.js';
import { createSessionHandler } from './http/sessions.js';
import { sendJson } from './http/respond.js';
import { groupAnalytics } from './analytics/queries.js';
import { windowToInterval } from './analytics/window.js';
import { classifyDbError, classifyValidation, errorFrameFromFailure } from './failures/index.js';

// Backpressure threshold: skip a client's high-frequency location update when its
// send buffer exceeds ~1 MB (it will get the next position instead).
const BACKPRESSURE_MAX_BYTES = 1_048_576;

const GROUP_ANALYTICS_RE = /^\/groups\/([^/]+)\/analytics$/;

async function boot(): Promise<void> {
  // SPEC section 9: run migrations on start, then boot.
  await migrate();
  await healthcheck();
  try {
    const v = await pool.query<{ v: string }>('SELECT postgis_full_version() AS v');
    console.log(`[boot] PostGIS: ${v.rows[0]?.v ?? 'unknown'}`);
  } catch {
    console.log('[boot] postgis_full_version() unavailable');
  }

  const handleSession = createSessionHandler();

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }
    if (method === 'POST' && url.pathname === '/sessions') {
      await handleSession(req, res);
      return;
    }
    const analyticsMatch = GROUP_ANALYTICS_RE.exec(url.pathname);
    if (method === 'GET' && analyticsMatch) {
      const groupId = analyticsMatch[1];
      const window = url.searchParams.get('window') ?? '1h';
      if (!groupId || !windowToInterval(window)) {
        sendJson(res, 400, { error: `unsupported window: ${window}` });
        return;
      }
      try {
        const data = await retryOnceOnTransient(
          () => groupAnalytics(pool, groupId, window),
          'analytics',
        );
        sendJson(res, 200, data);
      } catch (err) {
        const failure = classifyDbError(err, 'analytics');
        console.error('[http] analytics failed', failure.code, failure.message);
        sendJson(res, 500, { error: failure.code });
      }
      return;
    }
    sendJson(res, 404, { error: 'not_found' });
  };

  const httpServer = createServer((req, res) => {
    void route(req, res).catch((err: unknown) => {
      console.error('[http] error', err);
      sendJson(res, 500, { error: 'internal' });
    });
  });

  const ws = attachWsServer(httpServer, {
    maxFrameBytes: config.maxFrameBytes,
    maxBuffered: BACKPRESSURE_MAX_BYTES,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    ratePerSec: config.rateLimitPerSec,
    authenticate: makeAuthenticator(),
    verifyToken: makeTokenVerifier(),
    // Persist every accepted ping. A failure here (e.g. unknown group) must not
    // drop the connection; the in-memory broadcast already happened.
    onLocation: async (conn, frame) => {
      try {
        await retryOnceOnTransient(
          () =>
            insertPing({
              groupId: frame.groupId,
              userId: conn.userId,
              lat: frame.lat,
              lng: frame.lng,
              accuracy: frame.accuracy,
              speed: frame.speed,
              heading: frame.heading,
              battery: frame.battery,
              clientTs: frame.ts,
            }),
          'persist',
        );
      } catch (err) {
        const failure = classifyDbError(err, 'persist');
        console.error('[ws] persist ping failed:', failure.code, failure.message);
      }
    },
    // Answer an analytics request over the same socket.
    onAnalytics: async (conn, frame) => {
      if (!windowToInterval(frame.window)) {
        sendFrame(
          conn,
          errorFrameFromFailure(
            classifyValidation('invalid_window', `unsupported window: ${frame.window}`),
          ),
        );
        return;
      }
      try {
        const data = await retryOnceOnTransient(
          () => groupAnalytics(pool, frame.groupId, frame.window),
          'analytics',
        );
        sendFrame(conn, { type: 'analytics', groupId: frame.groupId, window: frame.window, data });
      } catch (err) {
        // One group's analytics failure is isolated to this request: other groups
        // and other message types keep being served.
        const failure = classifyDbError(err, 'analytics');
        sendFrame(conn, errorFrameFromFailure(failure));
        console.error('[ws] analytics failed:', failure.code, failure.message);
      }
    },
  });

  httpServer.listen(config.port, () => {
    console.log(`[boot] LiveTrack server listening on :${config.port}`);
  });

  // Graceful shutdown: stop heartbeat, close sockets with 1001, drain, exit.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[boot] ${signal} received, shutting down`);
    ws.close();
    httpServer.close(() => {
      void pool.end().then(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

boot().catch((err) => {
  console.error('[boot] fatal', err);
  process.exit(1);
});
