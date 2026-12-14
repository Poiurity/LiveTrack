# LiveTrack 면접 코드 투어 가이드

작성일 2026-07-22. 모든 파일:라인은 현재 커밋 기준으로 재확인한 값이며,
각 주장 아래에 해당 코드 원문을 보기자료로 첨부했다 (라인 번호 주석 포함).
이 문서는 면접 준비용이며 저장소에 커밋하지 않아도 된다.

---

## 1. 30초 오프닝 멘트

> "LiveTrack은 그룹 멤버들이 실시간 GPS를 공유하는 위치 트래킹 플랫폼입니다.
> 핵심은 관리형 서비스 없이 `ws` 라이브러리 위에 직접 작성한 WebSocket
> 레이어입니다. 하트비트, 백프레셔, 서버측 스로틀, 재인증까지 전부 직접
> 구현했고, 분석은 PostGIS 지오스페이셜 SQL로 돌아갑니다. 오늘 보여드리고
> 싶은 축은 하나입니다. 부분 실패(partial failure)를 어떻게 격리하느냐 —
> 느린 클라이언트, DB 쓰기 실패, 분석 쿼리 실패가 각각 어떻게 '그 요청만'
> 죽고 연결과 나머지 시스템은 살아남는지, 코드 네 파일로 따라가 보겠습니다."

---

## 2. 투어 동선 (4파일, 이 순서대로)

### 정거장 1 — `server/src/ws/registry.ts`: 브로드캐스트와 백프레셔

룸 구조: `connectionId -> Connection`, `groupId -> Set<connectionId>` 두 맵을
join/leave/remove가 동기화한다.

```ts
// server/src/ws/registry.ts:15-17
export class Registry {
  private readonly connections = new Map<string, Connection>();
  private readonly rooms = new Map<string, Set<string>>();
```

브로드캐스트 루프. 닫힌 소켓은 skip, `respectBackpressure`가 켜져 있고
send 버퍼가 임계를 넘으면 **그 수신자만 이번 프레임을 skip** — 연결은
끊지 않는다.

```ts
// server/src/ws/registry.ts:98-124
  /**
   * Send a frame to every connection in a group. With respectBackpressure, a
   * backed-up client is skipped this tick instead of queueing unboundedly.
   */
  broadcast(
    groupId: string,
    frame: ServerFrame,
    opts: BroadcastOptions = {},
  ): { sent: number; skipped: number } {
    const data = JSON.stringify(frame);
    let sent = 0;
    let skipped = 0;
    for (const conn of this.membersOf(groupId)) {
      if (opts.exceptConnectionId && conn.id === opts.exceptConnectionId) continue;
      if (conn.ws.readyState !== WS_OPEN) {
        skipped++;
        continue;
      }
      if (opts.respectBackpressure && isBackedUp(conn.ws, opts.maxBuffered ?? 0)) {
        skipped++;
        continue;
      }
      conn.ws.send(data);
      sent++;
    }
    return { sent, skipped };
  }
```

판정 함수는 한 줄이다. 의도 주석(coalesce)까지가 핵심.

```ts
// server/src/ws/backpressure.ts:1-8 (파일 전체)
import type { WsLike } from './types.js';

// A socket is "backed up" when the kernel/ws send buffer holds more than the
// threshold. For high-frequency location frames we skip a backed-up client this
// tick (coalesce to its next position) rather than queueing unboundedly.
export function isBackedUp(ws: WsLike, maxBufferedBytes: number): boolean {
  return ws.bufferedAmount > maxBufferedBytes;
}
```

임계값은 **1 MB**이고 `server.ts`에서 정의해 WS 서버에 주입한다.

```ts
// server/src/server.ts:16-18
// Backpressure threshold: skip a client's high-frequency location update when its
// send buffer exceeds ~1 MB (it will get the next position instead).
const BACKPRESSURE_MAX_BYTES = 1_048_576;
```

백프레셔가 실제로 적용되는 지점은 location 브로드캐스트다 (스로틀도 여기,
키는 `conn.userId`).

```ts
// server/src/ws/handlers.ts:55-87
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
```

말할 포인트: "위치 프레임은 다음 프레임이 오면 낡은 데이터가 되므로, 밀린
클라이언트에는 큐잉하지 않고 이번 틱을 건너뜁니다. 프레임 하나를 버리는 게
메모리 무한 증식이나 연결 강제 종료보다 낫다는 판단입니다."

### 정거장 2 — `server/src/server.ts`: record-and-continue (persist 실패 격리)

순서가 중요하다: 브로드캐스트는 위 `handlers.ts:70-83`에서 **이미 끝난 뒤**
persist가 돈다(`handlers.ts:86`). persist는 transient 1회 재시도로 감싸고,
최종 실패 시 **로깅만 하고 연결 유지**. 요구되는 주석이 그대로 있다.

```ts
// server/src/server.ts:85-108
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
```

analytics 실패도 같은 파일에서 격리된다: 해당 요청에만 에러 프레임,
소켓은 유지. 격리 주석 원문 포함.

```ts
// server/src/server.ts:109-133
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
```

### 정거장 3 — `server/src/failures/index.ts`: 실패 분류

`Failure` 타입에서 `severity`와 `retryable`이 **별개 필드**다 (설계 결정 2의
근거).

```ts
// server/src/failures/index.ts:3-12
export type Layer = 'network' | 'server' | 'client';
export type Severity = 'transient' | 'permanent' | 'partial';

export interface Failure {
  layer: Layer;
  severity: Severity;
  code: string;
  retryable: boolean;
  message: string;
}
```

3계층 x 3심각도 카탈로그. 전략 주석("transient = retry with backoff,
permanent = surface and stop, partial = degrade and reconcile later")과
`analytics_failed`가 partial/retryable인 것을 여기서 보여준다.

```ts
// server/src/failures/index.ts:20-40
// One representative code per cell of the SPEC section 6 taxonomy (3 layers x 3
// severities), plus a couple of server specifics the code paths raise. Severity
// drives the strategy: transient = retry with backoff, permanent = surface and
// stop, partial = degrade and reconcile later.
const CATALOG: Record<string, CatalogEntry> = {
  // network
  socket_drop: { layer: 'network', severity: 'transient', retryable: true },
  dns_failure: { layer: 'network', severity: 'permanent', retryable: false },
  high_latency: { layer: 'network', severity: 'partial', retryable: true },
  // server
  db_unavailable: { layer: 'server', severity: 'transient', retryable: true },
  bad_request: { layer: 'server', severity: 'permanent', retryable: false },
  analytics_failed: { layer: 'server', severity: 'partial', retryable: true },
  // client
  gps_unavailable: { layer: 'client', severity: 'transient', retryable: true },
  permission_denied: { layer: 'client', severity: 'permanent', retryable: false },
  app_backgrounded: { layer: 'client', severity: 'partial', retryable: true },
  // server specifics raised by the code paths
  auth_failed: { layer: 'server', severity: 'permanent', retryable: false },
  db_error: { layer: 'server', severity: 'permanent', retryable: false },
};
```

DB 에러 분류: transient 목록에 있으면 `db_unavailable`, 아니고 context가
`'analytics'`면 `analytics_failed`(partial), 그 외 `db_error`(permanent).

```ts
// server/src/failures/index.ts:95-115
/**
 * Classify a database error. Connection/lock/serialization blips and pool
 * timeouts are transient (retry once). A non-transient failure during analytics
 * is partial (isolate that group's recompute, keep serving others); otherwise it
 * is a permanent db_error.
 */
export function classifyDbError(err: unknown, context: DbContext = 'general'): Failure {
  const rawCode = (err as { code?: unknown } | null)?.code;
  const code = typeof rawCode === 'string' ? rawCode : undefined;
  const rawMessage = (err as { message?: unknown } | null)?.message;
  const text = typeof rawMessage === 'string' ? rawMessage : '';

  const transient = (code !== undefined && TRANSIENT_DB.has(code)) || /timeout/i.test(text);
  if (transient) {
    return classify('db_unavailable', `database transient error${code ? ` (${code})` : ''}`);
  }
  if (context === 'analytics') {
    return classify('analytics_failed', 'analytics computation failed');
  }
  return classify('db_error', `database error${code ? ` (${code})` : ''}`);
}
```

transient로 인정하는 SQLSTATE/errno 목록 (질문 들어오면 열어서 보여줄 것):

```ts
// server/src/failures/index.ts:78-91
// Postgres SQLSTATEs and node socket errnos worth exactly one retry.
const TRANSIENT_DB = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '55P03', // lock_not_available
  '57P03', // cannot_connect_now
  '53300', // too_many_connections
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
]);
```

재시도 정책은 정확히 1회, transient에만. permanent/partial은 blind retry
없이 rethrow.

```ts
// server/src/db/retry.ts:1-21 (파일 전체)
import { classifyDbError, type DbContext } from '../failures/index.js';

/**
 * Run a database operation, retrying exactly once when the failure classifies as
 * a transient server failure (pool busy, transient lock, connection blip, pool
 * timeout). Permanent and partial failures are rethrown without a blind retry.
 */
export async function retryOnceOnTransient<T>(
  fn: () => Promise<T>,
  context: DbContext = 'general',
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const failure = classifyDbError(err, context);
    if (failure.severity === 'transient' && failure.retryable) {
      return fn();
    }
    throw err;
  }
}
```

### 정거장 4 — `server/src/db/pings.ts`: 두 테이블 단일 트랜잭션

**확인됨: 두 테이블 쓰기는 단일 트랜잭션이다.** BEGIN → 이력 INSERT →
latest UPSERT → COMMIT, 실패 시 ROLLBACK, finally에서 release. 이유 주석과
ST_MakePoint의 lng/lat 순서 주석까지 이 블록 하나로 다 보여줄 수 있다.

```ts
// server/src/db/pings.ts:16-73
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
```

---

## 3. 핵심 설계 결정 3개

### 결정 1: Socket.IO/Pusher 대신 raw `ws`

- Socket.IO나 관리형 realtime(Pusher, Ably)을 쓰면 하트비트, 재접속, 룸,
  백프레셔가 전부 블랙박스가 된다. 이 프로젝트의 목적은 그 메커니즘을
  직접 보여주는 것이라 손으로 썼다.
- 실제로 구현된 메커니즘만 주장한다. 각각의 근거 코드:

하트비트 리퍼 (canonical ws ping/pong 루프):

```ts
// server/src/ws/heartbeat.ts:1-27
// Canonical ws ping/pong liveness loop. Each tick: terminate sockets that did
// not pong since the last tick, then ping the rest (their pong handler flips
// isAlive back to true). This reaps dead connections without a managed service.

export interface Pingable {
  isAlive: boolean;
  ws: Pick<{ ping(): void; terminate(): void }, 'ping' | 'terminate'>;
}

export function runHeartbeatTick(conns: Iterable<Pingable>): {
  pinged: number;
  terminated: number;
} {
  let pinged = 0;
  let terminated = 0;
  for (const c of conns) {
    if (!c.isAlive) {
      c.ws.terminate();
      terminated++;
      continue;
    }
    c.isAlive = false;
    c.ws.ping();
    pinged++;
  }
  return { pinged, terminated };
}
```

```ts
// server/src/ws/wsServer.ts:165 (구동 지점)
  const stopHeartbeat = startHeartbeat(() => registry.all(), opts.heartbeatIntervalMs);
```

서버측 스로틀 (per-key, 클라이언트 신뢰 안 함):

```ts
// server/src/ws/throttle.ts:1-25 (파일 전체)
// Per-key rate limiter. We do not trust the client to limit its own send rate,
// so accepted `location` frames are throttled server-side (SPEC section 4).
export class Throttle {
  private readonly last = new Map<string, number>();

  constructor(private readonly minIntervalMs: number) {}

  /** Returns true if a frame for `key` is accepted at time `now`, else false (drop). */
  allow(key: string, now: number): boolean {
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < this.minIntervalMs) return false;
    this.last.set(key, now);
    return true;
  }

  /** Forget a key (e.g. on disconnect) so the map does not grow unbounded. */
  forget(key: string): void {
    this.last.delete(key);
  }

  static fromRatePerSec(ratePerSec: number): Throttle {
    const safeRate = ratePerSec > 0 ? ratePerSec : 1;
    return new Throttle(Math.floor(1000 / safeRate));
  }
}
```

핸드셰이크 인증 실패 시 명시적 close code 4401:

```ts
// server/src/ws/wsServer.ts:78-89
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
```

미드커넥션 재인증 (`auth` 프레임):

```ts
// server/src/ws/wsServer.ts:145-163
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
```

### 결정 2: 실패의 두 축 — 재시도 가능성(retryable)과 완료도(severity)는 다른 축

- 근거 코드는 정거장 3의 `Failure` 타입 (`failures/index.ts:6-12`)과
  카탈로그 (`index.ts:24-40`). severity는 "작업이 얼마나 완료됐고 시스템이
  얼마나 성했나"(완료도)의 축: transient는 전부 실패했지만 곧 될 것,
  permanent는 실패이고 앞으로도 안 됨, partial은 **일부는 성공했고 나머지는
  나중에 보정**. retryable은 "다시 시도하면 도움이 되나"의 축.
- 두 축이 독립이라 `analytics_failed`처럼 partial이면서 retryable=true인
  조합(`index.ts:32`)이 자연스럽게 표현된다 — 이번 요청은 실패로 응답하되
  클라이언트는 다음 주기에 다시 요청하면 된다.
- 이 축 분리가 전략을 기계적으로 결정한다: `retryOnceOnTransient`
  (정거장 3의 `retry.ts` 전문)는 `severity === 'transient' && retryable`일
  때만 정확히 1회 재시도한다.

### 결정 3: broadcast 먼저, persist는 record-and-continue

- 위치 프레임의 1차 소비자는 지금 지도를 보고 있는 다른 멤버들이다. 그래서
  인메모리 브로드캐스트가 먼저(정거장 1의 `handleLocation` 전문 참조 —
  `broadcast(...)` 다음 줄에 `if (ctx.onLocation) await ...`), DB persist는
  그 다음.
- persist가 실패해도 실시간 경험은 이미 전달됐으므로 연결을 죽일 이유가
  없다(정거장 2의 `onLocation` catch 블록). 대신 persist 자체는 두 테이블이
  절대 어긋나지 않도록 단일 트랜잭션(정거장 4 전문).
- 클라이언트 쪽 대칭 — 소켓이 죽어 있으면 위치를 버리지 않고 bounded FIFO에
  버퍼링, 꽉 차면 **가장 오래된 것**을 버린다 (라이브 트래킹에선 최신이 더
  중요):

```ts
// app/src/lib/offlineBuffer.ts:9-26
export const DEFAULT_CAPACITY = 200;

export class OfflineBuffer<T> {
  private items: T[] = [];
  readonly capacity: number;

  constructor(capacity: number = DEFAULT_CAPACITY) {
    // A non-positive capacity would make the buffer useless; clamp to 1.
    this.capacity = capacity > 0 ? capacity : 1;
  }

  /** Append one item. When full, drop the oldest to make room (bounded memory). */
  push(item: T): void {
    if (this.items.length >= this.capacity) {
      this.items.shift();
    }
    this.items.push(item);
  }
```

---

## 4. 예상 꼬리질문 5개 + 코드 근거 답변

### Q1. "백프레셔로 드롭된 프레임은 어떻게 보정되나?"

> "명시적으로 보정하지 않습니다. 위치는 다음 프레임이 상위 호환이라
> (coalesce, 정거장 1의 `backpressure.ts` 주석) 밀린 클라이언트는 다음 틱의
> 최신 위치를 받으면 됩니다. 영속 상태로는 `latest_locations` 테이블이
> 유저당 최신 1행을 UPSERT로 유지하고 (정거장 4의 두 번째 INSERT),
> 클라이언트가 stale 상태를 감지하는 장치도 있습니다 — 12초간 서버 프레임이
> 없으면 UI가 'stale'로 강등됩니다."

```ts
// app/src/lib/connection.ts:38-40
// If we go this long without any server frame while "connected", we downgrade
// to "stale" (the partial-failure indicator).
export const STALE_AFTER_MS = 12_000;
```

```ts
// app/src/lib/connection.ts:169-180
  /**
   * Re-evaluate staleness. The UI calls this periodically: if we are connected
   * but have not heard a server frame within STALE_AFTER_MS, drop to "stale".
   * Returns the (possibly changed) state. Kept explicit instead of using an
   * internal timer so it stays testable without a clock.
   */
  tickStaleness(): ConnectionState {
    if (this.state === 'connected' && this.now() - this.lastFrameAt > STALE_AFTER_MS) {
      this.setState('stale');
    }
    return this.state;
  }
```

### Q2. "재접속하면 상태는 어떻게 되나? 서버가 세션을 복원해주나?"

> "서버측 세션 복원은 없습니다. 재접속은 완전히 새 connection이고, 상태
> 재구축은 클라이언트 주도입니다: welcome 프레임을 받으면 join을 다시 보내
> 룸에 재등록하고, 그 다음 오프라인 버퍼를 순서대로 flush합니다. flush
> 중에는 'stale' 상태로 표시했다가 backlog가 끝나면 'connected'로
> 복귀합니다. 재접속 자체는 full jitter 지수 백오프로 — base 500ms,
> factor 2, cap 15초 — 재접속 폭풍을 피합니다."

서버가 재접속마다 새 connection을 만드는 근거:

```ts
// server/src/ws/wsServer.ts:91-99
    const conn: Connection = {
      id: randomUUID(),
      userId: identity.userId,
      displayName: identity.displayName,
      ws,
      groups: new Set(),
      isAlive: true,
    };
    registry.add(conn);
```

클라이언트의 welcome → re-join → flush 순서:

```ts
// app/src/lib/connection.ts:273-295
  private onWelcome(): void {
    this.welcomed = true;
    // Re-join the room before flushing so the server accepts our buffered
    // location frames (a client may only send location for a joined group).
    if (this.groupId) {
      this.rawSend({ type: 'join', groupId: this.groupId });
    }
    this.flushBuffer();
  }

  private flushBuffer(): void {
    if (this.buffer.size === 0) return;
    // While we drain a backlog we are technically connected but catching up, so
    // mark "stale" until the buffer is empty (the taxonomy's reconcile state).
    this.setState('stale');
    const pending = this.buffer.flush();
    for (const frame of pending) {
      this.rawSend(frame);
    }
    // Back to live once the backlog is gone.
    this.setState('connected');
    this.lastFrameAt = this.now();
  }
```

full jitter 백오프:

```ts
// app/src/lib/backoff.ts:7-30
// Base delay for the first retry, in milliseconds.
export const BASE_MS = 500;
// Each successive attempt multiplies the window by this factor.
export const FACTOR = 2;
// Hard ceiling so the delay never grows without bound.
export const CAP_MS = 15_000;

/**
 * Delay before retry `attempt` (0-based: attempt 0 is the first reconnect).
 *
 * We use "full jitter": compute the exponential window for this attempt,
 * cap it, then pick a uniformly random delay in [0, window]. Full jitter
 * (rather than equal jitter) gives the widest spread and the best protection
 * against synchronized reconnect storms.
 *
 * `rand` is injectable so tests can pin it: rand=()=>0 yields 0 (the floor),
 * rand=()=>1 yields the full capped window for that attempt.
 */
export function nextDelay(attempt: number, rand: () => number = Math.random): number {
  // Guard against negative inputs; treat them as the first attempt.
  const safeAttempt = attempt < 0 ? 0 : attempt;
  const window = Math.min(CAP_MS, BASE_MS * Math.pow(FACTOR, safeAttempt));
  return Math.floor(rand() * window);
}
```

### Q3. "부하는 얼마까지 버티나?" ⚠️ 수치 인용 금지

정답 대사 (이대로 말할 것):

> "수치를 지금 인용하지는 않겠습니다. 재현 가능한 부하 테스트 하네스는
> 준비돼 있습니다 — `server/scripts/loadtest.ts`에 steady(고정 커넥션 수로
> 브로드캐스트 전달 지연과 persist 행 수 측정)와 storm(일부 커넥션을 동시에
> 끊고 동시에 재접속시켜 회복 시간 측정) 두 시나리오가 있고, 하네스 자체가
> 이벤트 루프 lag을 보고해서 로드 제너레이터가 병목이면 수치를 무효 처리하게
> 돼 있습니다. 다만 아직 목표 환경인 VPS에서 실측을 돌리기 전이라, 어떤
> 숫자도 인용하지 않는 게 이 프로젝트의 정직성 원칙입니다. 실측이 끝나면
> 환경 명세와 함께 숫자를 문서화할 계획입니다."

하네스 헤더가 이 답변의 근거다 (honesty notes가 파일에 박혀 있음):

```ts
// server/scripts/loadtest.ts:1-22 (헤더 주석)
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
 * ...
 * Honesty notes baked into the output:
 * - latency includes the network path between this process and the server;
 *   run on the target host (or state the path) when quoting numbers.
 * - the harness reports its own event-loop lag; if that is high, the load
 *   generator (not the server) is the bottleneck and numbers are invalid.
 * - each virtual user gets a unique displayName: the server throttles
 *   location frames per userId, so shared names would share one rate bucket.
 */
```

### Q4. "스로틀 키가 userId면 한 유저가 두 기기로 접속하면?"

> "의도된 트레이드오프입니다. 스로틀 키는 connectionId가 아니라 userId라
> 같은 유저의 두 기기는 rate bucket 하나를 공유합니다. 기본 1 frame/sec이고,
> 서버가 클라이언트의 자율 제한을 신뢰하지 않는다는 원칙입니다. 연결이
> 닫히면 forget으로 맵이 무한 증식하지 않게 정리합니다. 부하 하네스도 이걸
> 알고 있어서 가상 유저마다 고유 displayName을 씁니다."

키가 userId인 지점 (정거장 1의 `handleLocation` 전문에도 있음):

```ts
// server/src/ws/handlers.ts:65-68
  // Server-side throttle: do not trust the client to rate-limit.
  if (!ctx.throttle.allow(conn.userId, ctx.now())) {
    return; // dropped
  }
```

생성(rate → 최소 간격 환산)과 disconnect 시 정리:

```ts
// server/src/ws/wsServer.ts:54
  const throttle = Throttle.fromRatePerSec(opts.ratePerSec);
```

```ts
// server/src/ws/wsServer.ts:128-138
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
```

기본 rate의 출처:

```ts
// server/src/config.ts:30-33
  port: num('PORT', 8080),
  heartbeatIntervalMs: num('HEARTBEAT_INTERVAL_MS', 30000),
  rateLimitPerSec: num('RATE_LIMIT_PER_SEC', 1),
  maxFrameBytes: num('MAX_FRAME_BYTES', 8192),
```

### Q5. "연결 중에 JWT가 만료되면 끊기나?"

> "핸드셰이크에서 토큰이 없거나 만료면 에러 프레임 후 4401로 닫습니다
> (결정 1의 `wsServer.ts:78-89` 발췌). 클라이언트는 4401을 permanent로
> 분류해 재접속을 멈추고 재로그인을 유도합니다. 이미 열린 연결은 소켓 유지
> 상태에서 `auth` 프레임으로 재인증할 수 있고 (결정 1의 `reauth` 발췌),
> 클라이언트의 `setToken`이 그 경로를 씁니다. TTL은 12시간입니다."

클라이언트의 4401 permanent 처리:

```ts
// app/src/lib/connection.ts:33-36
// 4401 = auth failed / token expired. Per the taxonomy this is a PERMANENT
// failure: we stop reconnecting and the user must re-authenticate. Mirrors the
// server's CloseCode.AUTH_FAILED.
export const AUTH_FAILED_CODE = 4401;
```

```ts
// app/src/lib/connection.ts:252-270 (onclose 핸들러)
    sock.onclose = (ev: { code?: number } | unknown) => {
      const code = (ev as { code?: number })?.code;
      this.detach(sock);
      if (this.socket === sock) this.socket = null;
      this.welcomed = false;

      if (code === AUTH_FAILED_CODE) {
        // Permanent: token missing/invalid/expired. Stop reconnecting and tell
        // the UI to send the user back to login.
        this.failPermanently('session expired, log in again');
        return;
      }

      // Everything else (1001 going away, 4400 protocol, abnormal drop, 1006) is
      // treated as transient: reconnect with backoff. 4400 in practice means our
      // own bug, but blind-reconnect is safe and the UI is not stuck offline.
      this.setState('offline');
      if (!this.stopped) this.scheduleReconnect();
    };
```

클라이언트의 인플레이스 재인증(`setToken`):

```ts
// app/src/lib/connection.ts:137-147
  /**
   * Update the token. The next reconnect uses it; if a socket is open we also
   * re-auth in place (the server supports an `auth` frame). This is how the UI
   * recovers from a 4401 after the user logs in again.
   */
  setToken(token: string): void {
    this.token = token;
    if (this.socket && this.state === 'connected') {
      this.rawSend({ type: 'auth', token });
    }
  }
```

TTL 12시간의 근거 (설정 기본값 → 서명 시 적용 → compose에서도 12h):

```ts
// server/src/config.ts:28-29
  jwtSecret: process.env.JWT_SECRET ?? 'dev-secret-change-me',
  jwtTtl: process.env.JWT_TTL ?? '12h',
```

```ts
// server/src/auth/jwt.ts:15-23
/** Issue a short-lived HS256 session token (SPEC section 8). */
export async function signSession(userId: string, displayName: string): Promise<string> {
  return new SignJWT({ displayName })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(config.jwtTtl)
    .sign(secret);
}
```

```yaml
# infra/docker-compose.yml:30-37
    environment:
      DATABASE_URL: postgres://livetrack:livetrack@db:5432/livetrack
      JWT_SECRET: dev-secret-change-me
      JWT_TTL: 12h
      PORT: "8080"
      HEARTBEAT_INTERVAL_MS: "30000"
      RATE_LIMIT_PER_SEC: "1"
      MAX_FRAME_BYTES: "8192"
```

보너스로 나올 수 있는 것: "persist가 계속 실패하면 데이터는?" — 정직한 답:
transient 1회 재시도 후에는 로깅하고 버린다 (정거장 2의 catch 블록).
dead-letter 큐 같은 건 없다. 이력 테이블에 구멍이 생기고 그 구간의 분석
결과에 반영된다. 이건 한계로 인정하고, "다음 단계로 뭘 하겠나"를 묻는
것이면 서버측 재시도 큐를 답하면 된다.

---

## 5. 정직성 경계 (절대 넘지 말 것)

- **부하 수치 전면 금지.** 로컬 스모크에서 본 숫자 포함, 어떤 지연/처리량
  수치도 인용하지 않는다. VPS 실측 전이다. 하네스가 존재한다는 사실과 측정
  항목(전달 지연, 회복 시간, 이벤트 루프 lag 자가 보고)까지만 말한다.
- **세션 복원은 없다.** "재접속하면 서버가 상태를 복원한다"고 말하지 말 것.
  복원은 클라이언트가 join 재전송 + 버퍼 flush로 하는 것이다 (Q2 발췌).
- 백프레셔로 skip된 프레임의 **재전송/보정 메커니즘은 없다** (coalesce가
  설계다). "나중에 다시 보내준다"고 말하지 말 것.
- persist 실패분의 **복구 큐는 없다.** 1회 재시도 후 로깅하고 버린다.
- 분석은 PostGIS SQL이 실제로 계산한다 (`server/src/analytics/queries.ts`).
  JS로 계산해놓고 SQL이라고 말하는 부분은 없다 — 그대로 말해도 안전.
- DB는 compose 안의 **로컬 PostGIS 컨테이너**다. 관리형 DB 아님 — "단일
  호스트에서 `docker compose up`으로 전부 뜬다"고 말해도 됨.

```yaml
# infra/docker-compose.yml:3-21, 41-42
services:
  db:
    image: postgis/postgis:16-3.4
    environment:
      POSTGRES_USER: livetrack
      POSTGRES_PASSWORD: livetrack
      POSTGRES_DB: livetrack
    volumes:
      - db_data:/var/lib/postgresql/data
    # Host 5433 -> container 5432. Using 5433 on the host avoids clashing with a
    # local Postgres that may already hold 5432 on the dev machine. The server
    # container still reaches the database internally on db:5432.
    ports:
      - "5433:5432"
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U livetrack -d livetrack"]
      interval: 5s
      timeout: 5s
      retries: 10
# ...
volumes:
  db_data:
```

부팅 시 PostGIS 버전을 로그로 찍어 증명한다:

```ts
// server/src/server.ts:26-31
  try {
    const v = await pool.query<{ v: string }>('SELECT postgis_full_version() AS v');
    console.log(`[boot] PostGIS: ${v.rows[0]?.v ?? 'unknown'}`);
  } catch {
    console.log('[boot] postgis_full_version() unavailable');
  }
```

---

## 6. 화면공유 안전 점검

확인 결과 (2026-07-22 저장소 스캔 기준):

- `server/.env` — 존재하지만 내용은 **로컬 개발값뿐**
  (localhost:5433 DB, `JWT_SECRET=dev-secret-change-me`). gitignore 처리
  확인됨 (`git check-ignore` 통과). 실키는 아니지만 습관상 화면에 띄우지
  말 것.
- 실제 VPS 주소/호스트명: 저장소 내 **확인 안 됨**. `DEPLOY.md`와
  `app/src/config.ts`는 127.0.0.1/localhost/예시 LAN IP(192.168.1.42)만
  쓴다. 배포된 실서버가 있다면 그 주소는 이 저장소 밖에 있는 것이므로,
  터미널 히스토리/브라우저 탭/ssh config를 공유 화면에 띄우지 않도록 주의.
- SSH 개인키, 실 JWT 시크릿, API 키: 저장소 내 **확인 안 됨** (패턴 스캔
  기준).
- 공유 전 체크: ① 다른 프로젝트 탭/터미널 닫기 ② `~/.ssh` 열지 않기
  ③ 셸 히스토리에 실서버 주소가 있으면 새 셸로 시작 ④ 에디터에서
  `server/.env` 탭 닫아두기.

---

## 부록: 수치 요약 (전부 코드에서 재확인됨)

| 항목 | 값 | 근거 |
|---|---|---|
| 백프레셔 임계 | 1 MB (1,048,576 bytes) | `server/src/server.ts:18` |
| 스로틀 키 / 기본 rate | userId / 1 frame/sec | `handlers.ts:66`, `config.ts:32` |
| 하트비트 주기 | 30초 (기본값, compose도 30000ms) | `config.ts:31`, `docker-compose.yml:35` |
| JWT TTL | 12h | `config.ts:29`, `jwt.ts:21`, `docker-compose.yml:33` |
| DB transient 재시도 | 정확히 1회 | `db/retry.ts:8-21` |
| 클라 백오프 | full jitter, 500ms base, x2, cap 15s | `app/src/lib/backoff.ts:8-12` |
| 오프라인 버퍼 | FIFO 200개, 초과 시 최고령 드롭 | `offlineBuffer.ts:9, 21-26` |
| 클라 stale 판정 | 서버 프레임 12초 부재 | `connection.ts:40` |
| 인증 실패 close code | 4401 | `wsServer.ts:87`, `connection.ts:36` |
| 프레임 크기 상한 | 8192 bytes (기본) | `config.ts:33` |
