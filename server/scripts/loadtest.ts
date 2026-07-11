/**
 * Reproducible WS load-test harness. Two scenarios:
 *
 *   steady  N connections stream locations for a fixed window; measures
 *           broadcast delivery latency (sender ts -> peer receive, same
 *           process so one clock), delivery counts, and persisted rows.
 *   storm   after a warmup, hard-terminate a fraction of the connections at
 *           once, reconnect them all at once, and measure recovery time.
 *
 * Run from server/:  npm run loadtest -- steady --connections 100
 * The DB flag is required: the harness inserts its own group fixtures
 * (location persistence needs a real groups row for the FK) and deletes them
 * afterwards, so runs do not pollute real data.
 *
 * Honesty notes baked into the output:
 * - latency includes the network path between this process and the server;
 *   run on the target host (or state the path) when quoting numbers.
 * - the harness reports its own event-loop lag; if that is high, the load
 *   generator (not the server) is the bottleneck and numbers are invalid.
 * - each virtual user gets a unique displayName: the server throttles
 *   location frames per userId, so shared names would share one rate bucket.
 */
import { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// ---------- CLI ----------

interface Opts {
  scenario: 'steady' | 'storm';
  httpBase: string;
  wsBase: string;
  dbUrl: string;
  connections: number;
  groupSize: number;
  rate: number; // location sends per second per client
  duration: number; // steady streaming window, seconds
  ramp: number; // connection starts per second while connecting
  warmup: number; // storm: steady seconds before the kill
  killFraction: number; // storm: fraction of connections terminated
  recoveryTimeout: number; // storm: seconds to wait for full recovery
  cleanup: boolean;
}

function parseArgs(argv: string[]): Opts {
  const scenario = argv[0];
  if (scenario !== 'steady' && scenario !== 'storm') {
    console.error(
      'usage: loadtest.ts <steady|storm> [--connections N] [--group-size G] ' +
        '[--rate R] [--duration S] [--ramp C] [--warmup S] [--kill-fraction F] ' +
        '[--recovery-timeout S] [--http URL] [--ws URL] [--db URL] [--no-cleanup]',
    );
    process.exit(1);
  }
  const flags = new Map<string, string>();
  let cleanup = true;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--no-cleanup') {
      cleanup = false;
      continue;
    }
    if (!a.startsWith('--') || i + 1 >= argv.length) {
      console.error(`unrecognized or valueless flag: ${a}`);
      process.exit(1);
    }
    flags.set(a.slice(2), argv[++i]!);
  }
  const num = (key: string, dflt: number): number => {
    const raw = flags.get(key);
    if (raw === undefined) return dflt;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) {
      console.error(`--${key} must be a positive number, got ${raw}`);
      process.exit(1);
    }
    return n;
  };
  return {
    scenario,
    httpBase: flags.get('http') ?? 'http://localhost:8080',
    wsBase: flags.get('ws') ?? 'ws://localhost:8080',
    dbUrl: flags.get('db') ?? 'postgres://livetrack:livetrack@localhost:5433/livetrack',
    connections: Math.floor(num('connections', 25)),
    groupSize: Math.floor(num('group-size', 5)),
    // Default below the server's RATE_LIMIT_PER_SEC=1: the throttle is
    // spacing-based, so sending at exactly 1/s gets frames dropped whenever
    // timer jitter lands two sends under 1000ms apart.
    rate: num('rate', 0.8),
    duration: num('duration', 60),
    ramp: num('ramp', 50),
    warmup: num('warmup', 10),
    killFraction: Math.min(1, num('kill-fraction', 1)),
    recoveryTimeout: num('recovery-timeout', 30),
    cleanup,
  };
}

// ---------- small utilities ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

function summarize(samples: number[]): Record<string, number> {
  const s = [...samples].sort((a, b) => a - b);
  return {
    count: s.length,
    p50: percentile(s, 50),
    p95: percentile(s, 95),
    p99: percentile(s, 99),
    max: s.length ? s[s.length - 1]! : NaN,
  };
}

/** Event-loop lag sampler: if the harness itself stalls, latency numbers are
 * measuring the load generator, not the server. Report it so runs that
 * saturated the client machine are self-evidently invalid. */
function startLagSampler(): { stop: () => void; lags: number[] } {
  const lags: number[] = [];
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    lags.push(Math.max(0, now - last - 100));
    last = now;
  }, 100);
  return { stop: () => clearInterval(timer), lags };
}

// ---------- protocol client ----------

interface ClientMetrics {
  sent: number;
  delivered: number; // location broadcasts received from peers
  latencies: number[]; // ms, sender ts -> local receive
  errorFrames: Map<string, number>;
  unexpectedCloses: number;
}

class VirtualClient {
  readonly index: number;
  readonly groupId: string;
  token = '';
  userId = '';
  private ws: WebSocket | null = null;
  private sendTimer: NodeJS.Timeout | null = null;
  private lat: number;
  private lng: number;
  private expectClose = false;
  measuring = false;
  readonly metrics: ClientMetrics = {
    sent: 0,
    delivered: 0,
    latencies: [],
    errorFrames: new Map(),
    unexpectedCloses: 0,
  };

  constructor(index: number, groupId: string, private readonly opts: Opts) {
    this.index = index;
    this.groupId = groupId;
    // Per-client start position near a common point; the random walk keeps
    // ST_Distance and the analytics queries numerically sane.
    this.lat = 37.5665 + (index % 100) * 0.0001;
    this.lng = 126.978 + Math.floor(index / 100) * 0.0001;
  }

  async createSession(runId: string): Promise<void> {
    const res = await fetch(`${this.opts.httpBase}/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: `lt-${runId}-u${this.index}` }),
    });
    if (!res.ok) throw new Error(`POST /sessions -> ${res.status}`);
    const body = (await res.json()) as { token: string; userId: string };
    this.token = body.token;
    this.userId = body.userId;
  }

  /** Connect, wait for welcome, join the group, wait for the first presence
   * frame for that group. Resolves with the elapsed ms. */
  connectAndJoin(timeoutMs = 10_000): Promise<number> {
    const started = Date.now();
    return new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${this.opts.wsBase}/?token=${encodeURIComponent(this.token)}`);
      this.ws = ws;
      this.expectClose = false;
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`client ${this.index}: no welcome/presence within ${timeoutMs}ms`));
      }, timeoutMs);

      let welcomed = false;
      ws.on('message', (raw) => {
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          return;
        }
        switch (frame.type) {
          case 'welcome':
            welcomed = true;
            ws.send(JSON.stringify({ type: 'join', groupId: this.groupId }));
            break;
          case 'presence':
            if (welcomed && frame.groupId === this.groupId) {
              clearTimeout(timer);
              resolve(Date.now() - started);
            }
            break;
          case 'location': {
            if (!this.measuring) break;
            this.metrics.delivered++;
            const ts = Date.parse(String(frame.ts));
            if (Number.isFinite(ts)) this.metrics.latencies.push(Date.now() - ts);
            break;
          }
          case 'error': {
            const code = String(frame.code ?? 'unknown');
            this.metrics.errorFrames.set(code, (this.metrics.errorFrames.get(code) ?? 0) + 1);
            break;
          }
          default:
            break;
        }
      });
      ws.on('error', () => {
        // 'close' follows and is counted there; swallowing avoids a crash on
        // ECONNRESET when the storm terminates sockets.
      });
      ws.on('close', () => {
        if (!this.expectClose) this.metrics.unexpectedCloses++;
        if (this.sendTimer) clearInterval(this.sendTimer);
        this.sendTimer = null;
      });
    });
  }

  startStreaming(): void {
    const intervalMs = Math.round(1000 / this.opts.rate);
    const tick = () => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      this.lat += (Math.random() - 0.5) * 0.0001;
      this.lng += (Math.random() - 0.5) * 0.0001;
      ws.send(
        JSON.stringify({
          type: 'location',
          groupId: this.groupId,
          lat: this.lat,
          lng: this.lng,
          accuracy: 5,
          speed: 1.4,
          heading: Math.floor(Math.random() * 360),
          battery: 80,
          ts: new Date().toISOString(),
        }),
      );
      if (this.measuring) this.metrics.sent++;
    };
    // Random phase offset so N clients do not all fire in the same ms.
    setTimeout(() => {
      tick();
      this.sendTimer = setInterval(tick, intervalMs);
    }, Math.random() * intervalMs);
  }

  stopStreaming(): void {
    if (this.sendTimer) clearInterval(this.sendTimer);
    this.sendTimer = null;
  }

  /** Abrupt kill: no close frame, like a dropped mobile connection. */
  terminate(): void {
    this.expectClose = true;
    this.stopStreaming();
    this.ws?.terminate();
    this.ws = null;
  }

  close(): void {
    this.expectClose = true;
    this.stopStreaming();
    this.ws?.close(1000);
    this.ws = null;
  }
}

// ---------- fixtures ----------

async function createGroups(pool: pg.Pool, runId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = randomUUID();
    await pool.query('INSERT INTO groups (id, name, join_code) VALUES ($1, $2, $3)', [
      id,
      `loadtest ${runId} g${i}`,
      `LT${runId}${i}`,
    ]);
    ids.push(id);
  }
  return ids;
}

async function countPings(pool: pg.Pool, groupIds: string[]): Promise<number> {
  const res = await pool.query('SELECT count(*)::int AS n FROM location_pings WHERE group_id = ANY($1::uuid[])', [
    groupIds,
  ]);
  return (res.rows[0] as { n: number }).n;
}

async function cleanupFixtures(pool: pg.Pool, groupIds: string[], userIds: string[]): Promise<void> {
  // groups cascade to location_pings and latest_locations.
  await pool.query('DELETE FROM groups WHERE id = ANY($1::uuid[])', [groupIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
}

// ---------- scenarios ----------

interface RunContext {
  opts: Opts;
  clients: VirtualClient[];
  groupIds: string[];
  pool: pg.Pool;
}

async function setup(opts: Opts): Promise<RunContext> {
  const runId = randomUUID().slice(0, 8);
  const pool = new pg.Pool({ connectionString: opts.dbUrl, max: 4 });
  const groupCount = Math.ceil(opts.connections / opts.groupSize);
  console.log(`[setup] run ${runId}: ${opts.connections} connections in ${groupCount} groups of <=${opts.groupSize}`);
  const groupIds = await createGroups(pool, runId, groupCount);

  const clients: VirtualClient[] = [];
  for (let i = 0; i < opts.connections; i++) {
    clients.push(new VirtualClient(i, groupIds[Math.floor(i / opts.groupSize)]!, opts));
  }

  // Sessions with bounded parallelism; this phase is not part of any metric.
  const sessionStart = Date.now();
  const batch = 20;
  for (let i = 0; i < clients.length; i += batch) {
    await Promise.all(clients.slice(i, i + batch).map((c) => c.createSession(runId)));
  }
  console.log(`[setup] ${clients.length} sessions in ${Date.now() - sessionStart}ms`);

  // Ramped connect: --ramp starts per second, then wait for all joins.
  const connectStart = Date.now();
  const joinTimes = await Promise.all(
    clients.map(async (c, i) => {
      await sleep((i / opts.ramp) * 1000);
      return c.connectAndJoin();
    }),
  );
  const joined = summarize(joinTimes);
  console.log(
    `[setup] all connected+joined in ${Date.now() - connectStart}ms ` +
      `(per-connection connect->presence ms: p50 ${joined.p50} p95 ${joined.p95} max ${joined.max})`,
  );
  return { opts, clients, groupIds, pool };
}

function collect(ctx: RunContext, windowSec: number, lags: number[]) {
  const { clients, opts } = ctx;
  const sent = clients.reduce((a, c) => a + c.metrics.sent, 0);
  const delivered = clients.reduce((a, c) => a + c.metrics.delivered, 0);
  const latencies = clients.flatMap((c) => c.metrics.latencies);
  const errorFrames: Record<string, number> = {};
  for (const c of clients) {
    for (const [code, n] of c.metrics.errorFrames) errorFrames[code] = (errorFrames[code] ?? 0) + n;
  }
  const unexpectedCloses = clients.reduce((a, c) => a + c.metrics.unexpectedCloses, 0);
  // Every accepted frame is delivered to each currently-open peer in the
  // group unless skipped by backpressure, so delivered/(G-1) estimates the
  // post-throttle accepted count. It is an estimate, not a server counter.
  const acceptedEstimate = opts.groupSize > 1 ? Math.round(delivered / (opts.groupSize - 1)) : NaN;
  return {
    windowSec,
    sent,
    delivered,
    deliveredPerSec: Number((delivered / windowSec).toFixed(1)),
    acceptedEstimate,
    throttleDropEstimate: Number.isFinite(acceptedEstimate) ? sent - acceptedEstimate : NaN,
    broadcastLatencyMs: summarize(latencies),
    errorFrames,
    unexpectedCloses,
    loadgenLoopLagMs: summarize(lags),
  };
}

async function runSteady(ctx: RunContext): Promise<Record<string, unknown>> {
  const { opts, clients, groupIds, pool } = ctx;
  const pingsBefore = await countPings(pool, groupIds);

  for (const c of clients) c.startStreaming();
  await sleep(2000); // settle timers before the measured window opens
  const lag = startLagSampler();
  for (const c of clients) (c.measuring = true);
  console.log(`[steady] measuring for ${opts.duration}s ...`);
  await sleep(opts.duration * 1000);
  for (const c of clients) (c.measuring = false);
  lag.stop();
  for (const c of clients) c.stopStreaming();
  await sleep(1500); // let in-flight persists land before counting rows

  const persisted = (await countPings(pool, groupIds)) - pingsBefore;
  const result = collect(ctx, opts.duration, lag.lags);
  return {
    ...result,
    persistedRows: persisted,
    note:
      'persistedRows spans slightly more than the measured window (streaming ' +
      'starts before and drains after it), so it can exceed acceptedEstimate.',
  };
}

async function runStorm(ctx: RunContext): Promise<Record<string, unknown>> {
  const { opts, clients } = ctx;
  for (const c of clients) c.startStreaming();
  for (const c of clients) (c.measuring = true);
  const lag = startLagSampler();
  console.log(`[storm] warmup ${opts.warmup}s ...`);
  await sleep(opts.warmup * 1000);

  const preDelivered = clients.reduce((a, c) => a + c.metrics.delivered, 0);
  await sleep(5000);
  const preRate = (clients.reduce((a, c) => a + c.metrics.delivered, 0) - preDelivered) / 5;

  const victims = clients.slice(0, Math.max(1, Math.floor(clients.length * opts.killFraction)));
  console.log(`[storm] terminating ${victims.length}/${clients.length} connections at once`);
  const stormStart = Date.now();
  for (const v of victims) v.terminate();

  // Immediate simultaneous reconnect, reusing each victim's still-valid JWT:
  // this isolates WS re-establishment + rejoin from /sessions auth load.
  const recoveries = await Promise.all(
    victims.map(async (v) => {
      try {
        await v.connectAndJoin(opts.recoveryTimeout * 1000);
        v.startStreaming();
        return Date.now() - stormStart;
      } catch {
        return null;
      }
    }),
  );
  const recovered = recoveries.filter((r): r is number => r !== null);
  const failed = recoveries.length - recovered.length;

  const postDelivered = clients.reduce((a, c) => a + c.metrics.delivered, 0);
  await sleep(5000);
  const postRate = (clients.reduce((a, c) => a + c.metrics.delivered, 0) - postDelivered) / 5;
  lag.stop();
  for (const c of clients) (c.measuring = false);
  for (const c of clients) c.stopStreaming();

  const errorFrames: Record<string, number> = {};
  for (const c of clients) {
    for (const [code, n] of c.metrics.errorFrames) errorFrames[code] = (errorFrames[code] ?? 0) + n;
  }
  return {
    connections: clients.length,
    terminated: victims.length,
    reconnectFailedOrTimedOut: failed,
    recoveryMs: summarize(recovered),
    fullRecoveryMs: recovered.length === recoveries.length ? Math.max(...recovered) : null,
    deliveredPerSecBeforeStorm: Number(preRate.toFixed(1)),
    deliveredPerSecAfterRecovery: Number(postRate.toFixed(1)),
    errorFrames,
    loadgenLoopLagMs: summarize(lag.lags),
    note:
      'recoveryMs = terminate -> welcome + rejoin presence, per connection, ' +
      'reusing JWTs. Location frames produced while a client was down are ' +
      'gone by design: the server holds no session state and does not replay.',
  };
}

// ---------- main ----------

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const ctx = await setup(opts);
  let result: Record<string, unknown>;
  try {
    result = opts.scenario === 'steady' ? await runSteady(ctx) : await runStorm(ctx);
  } finally {
    for (const c of ctx.clients) c.close();
    if (opts.cleanup) {
      await sleep(500);
      await cleanupFixtures(
        ctx.pool,
        ctx.groupIds,
        ctx.clients.map((c) => c.userId).filter(Boolean),
      );
      console.log('[teardown] fixtures deleted');
    } else {
      console.log(`[teardown] kept fixtures: groups ${ctx.groupIds.join(', ')}`);
    }
    await ctx.pool.end();
  }
  console.log(
    JSON.stringify(
      {
        scenario: opts.scenario,
        config: {
          connections: opts.connections,
          groupSize: opts.groupSize,
          ratePerSec: opts.rate,
          wsBase: opts.wsBase,
        },
        result,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error('[loadtest] fatal:', err);
  process.exit(1);
});
