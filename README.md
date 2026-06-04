<div align="center">

# LiveTrack

**Real-time group location sharing, built without a managed realtime service.**

A small group streams live GPS over a single hand-written WebSocket; everyone sees
each other move on a map in near real time, and PostGIS answers movement-analytics
questions (distance, speed, who is nearest whom, group centre, geofence, trails).

[![CI](https://github.com/Poiurity/LiveTrack/actions/workflows/ci.yml/badge.svg)](https://github.com/Poiurity/LiveTrack/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Node](https://img.shields.io/badge/Node-20-339933?logo=node.js&logoColor=white)
![PostGIS](https://img.shields.io/badge/PostGIS-16--3.4-336791?logo=postgresql&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)
![Tests](https://img.shields.io/badge/tests-103%20passing-success)

</div>

> **Demo:** a 20-40s screen recording from a phone goes here. The client is built
> and runs through Expo; capturing the clip needs a physical device (GPS + map),
> so it is left for the repository owner. See [`app/README.md`](app/README.md).

---

## Table of contents

- [Why this project](#why-this-project)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [How it works](#how-it-works)
  - [The hand-written WebSocket layer](#the-hand-written-websocket-layer)
  - [Movement analytics on PostGIS](#movement-analytics-on-postgis)
  - [A real failure taxonomy](#a-real-failure-taxonomy)
  - [Authentication](#authentication)
- [Data model](#data-model)
- [WebSocket protocol](#websocket-protocol)
- [Getting started](#getting-started)
- [Testing](#testing)
- [Deployment](#deployment)
- [Project structure](#project-structure)
- [Limitations and roadmap](#limitations-and-roadmap)
- [License](#license)

## Why this project

The goal is to show real-time-systems depth **without leaning on a managed
service**. There is no Socket.IO, Supabase Realtime, Pusher, or Ably; the transport
is a small, tested layer written by hand on the [`ws`](https://github.com/websockets/ws)
library. The geospatial analytics are real SQL running in PostGIS, not numbers
computed in JavaScript. And the whole stack, database included, comes up from one
`docker compose` file on a single host, so the operational story is honest and
self-contained.

Two things are treated as first-class: the code is clean and strictly typed, and
the docs describe only behaviour that exists in the code.

## Architecture

```mermaid
flowchart LR
  subgraph Phone["Phone (Expo Go)"]
    A["React Native client<br/>expo-location, react-native-maps"]
  end
  subgraph VPS["One host, one docker compose"]
    direction LR
    N["nginx<br/>TLS termination (wss)"]
    S["Node server<br/>ws + raw pg (:8080)"]
    P[("PostGIS<br/>Postgres 16")]
    N --> S
    S --> P
  end
  A -- "wss + REST" --> N
```

A single Node process serves both the REST endpoints and the WebSocket upgrade on
one port. It owns the connection registry, the rooms, the heartbeat loop, and the
analytics queries. PostGIS stores every ping as a `geography(Point,4326)` so
distances come back in metres. For deployment, nginx (or Caddy) terminates TLS in
front so phones can connect over `wss://`.

## Tech stack

| Layer        | Choice                          | Why                                                            |
|--------------|---------------------------------|----------------------------------------------------------------|
| Server       | Node 20, TypeScript (strict, ESM) | Type safety end to end; ESM with NodeNext resolution           |
| Transport    | `ws` (hand-wired)               | The differentiator: rooms, heartbeat, backpressure by hand     |
| HTTP         | `node:http` (no framework)      | Keeps the hand-written ethos; one port for REST + the upgrade  |
| Database     | PostgreSQL 16 + PostGIS 3.4     | Geospatial analytics in SQL on `geography(Point,4326)`         |
| DB access    | raw `pg`                        | No ORM; plain parameterised SQL and `.sql` migrations          |
| Auth         | `jose` (HS256 JWT)              | Minimal session tokens verified on the WS handshake            |
| Tests        | `vitest`                        | Fast unit + integration suite (against a real PostGIS)         |
| Client       | Expo SDK 54, react-native-maps  | Thin RN app to prove the backend on a real device              |
| Infra        | Docker Compose, nginx           | Single-host stack, reproducible from one compose file          |

## How it works

### The hand-written WebSocket layer

This is the centerpiece. Each mechanism a managed realtime service would give you
is a small, separately tested unit under [`server/src/ws/`](server/src/ws):

- **Connection registry and rooms.** `connectionId -> { userId, ws, groups }` and
  `groupId -> Set<connectionId>`. `join`/`leave` keep both maps in sync, presence is
  emitted on every membership change, and a socket close cleans itself out of every
  room it was in. ([`registry.ts`](server/src/ws/registry.ts))
- **Heartbeat reaper.** The canonical ping/pong liveness loop: each tick terminates
  sockets that did not pong, then pings the rest (their pong flips `isAlive` back).
  This reaps dead connections without a managed service. ([`heartbeat.ts`](server/src/ws/heartbeat.ts))
- **Backpressure.** Before sending a high-frequency `location` frame, the server
  checks `ws.bufferedAmount`; a backed-up client is skipped for that tick (it gets
  the next position) instead of queueing without bound. ([`backpressure.ts`](server/src/ws/backpressure.ts))
- **Server-side throttle.** Accepted `location` frames are limited to roughly one
  per user per second; the client is never trusted to rate-limit itself.
  ([`throttle.ts`](server/src/ws/throttle.ts))
- **Frame validation.** Every inbound frame is size-guarded, JSON-parse-guarded, and
  checked for a known type, required fields, and numeric ranges (lat, lng, and so
  on). ([`protocol.ts`](server/src/ws/protocol.ts))
- **Graceful shutdown.** On `SIGTERM` the server stops the heartbeat, closes every
  socket with code 1001, and drains.

```ts
// One heartbeat tick: terminate the silent, ping the living.
export function runHeartbeatTick(conns: Iterable<Pingable>) {
  let pinged = 0, terminated = 0;
  for (const c of conns) {
    if (!c.isAlive) { c.ws.terminate(); terminated++; continue; }
    c.isAlive = false; c.ws.ping(); pinged++;
  }
  return { pinged, terminated };
}
```

### Movement analytics on PostGIS

Positions are stored as `geography(Point,4326)`, so `ST_Distance` returns metres and
the analytics are plain SQL ([`server/src/analytics/queries.ts`](server/src/analytics/queries.ts)),
served over the `analytics` WebSocket message and `GET /groups/:id/analytics?window=`.
Window strings like `15m`, `1h`, `24h` are mapped to a validated Postgres interval
and passed as a bind parameter, never interpolated.

Distance travelled per member over a window (a window function over the points,
summing the gaps between consecutive pings):

```sql
WITH ordered AS (
  SELECT user_id, geom,
         lag(geom) OVER (PARTITION BY user_id ORDER BY server_ts) AS prev
  FROM location_pings
  WHERE group_id = $1 AND server_ts > now() - $2::interval
)
SELECT user_id, coalesce(sum(ST_Distance(prev, geom)), 0) AS meters
FROM ordered WHERE prev IS NOT NULL GROUP BY user_id;
```

Who is nearest whom right now (a self-join with `a.user_id < b.user_id` so each pair
appears once):

```sql
SELECT a.user_id AS u1, b.user_id AS u2, ST_Distance(a.geom, b.geom) AS meters
FROM latest_locations a
JOIN latest_locations b ON a.group_id = b.group_id AND a.user_id < b.user_id
WHERE a.group_id = $1
ORDER BY meters ASC;
```

The full set also covers average and max speed, the group centroid and bounding box
(`ST_Centroid` + `ST_Envelope`), geofence membership (`ST_DWithin`), and a per-user
trail as a GeoJSON line (`ST_MakeLine`). Each is verified against known fixtures in
[`analytics.test.ts`](server/src/analytics/analytics.test.ts), including an
end-to-end flow that streams positions over a WebSocket, asserts the fan-out reaches
the other member, that the ping persisted, and that analytics return sane numbers.

### A real failure taxonomy

Every failure is classified as `{ layer, severity, code, retryable }` with
`layer in {network, server, client}` and `severity in {transient, permanent,
partial}`. Severity decides the strategy. The classifier lives in
[`server/src/failures/`](server/src/failures) and is covered by one test per cell.

| layer   | transient                                       | permanent                                            | partial                                                       |
|---------|-------------------------------------------------|------------------------------------------------------|---------------------------------------------------------------|
| network | socket drop or timeout, reconnect with backoff  | DNS or TLS invalid, surface and stop reconnecting    | high latency or loss, lower update rate and show a stale badge |
| server  | DB pool busy or transient lock, retry once      | bad request or unknown type, close 4400, do not retry| one group's analytics recompute fails, isolate, serve rest    |
| client  | GPS momentarily unavailable, buffer and resend  | location permission denied, prompt, cannot proceed   | app backgrounded, buffer pings, reconcile on resume           |

Handling routes through the classifier where the failure is detected: an invalid
frame becomes a permanent error frame plus a 4400 close; a transient DB error is
retried exactly once ([`db/retry.ts`](server/src/db/retry.ts)); a per-group analytics
failure is isolated to that one request. On the client
([`app/src/lib/connection.ts`](app/src/lib/connection.ts)), transient drops reconnect
with exponential backoff + full jitter, a 4401 close is permanent (re-auth, no blind
retry), and locations produced while offline are buffered and flushed in order on
reconnect.

### Authentication

`POST /sessions` takes a display name, creates or reuses a user, and returns a
short-lived HS256 JWT. The client passes it as `?token=` on the WebSocket upgrade;
the server verifies it during the handshake and closes with a distinct code (4401)
on a missing, invalid, or expired token, which the client treats as permanent. An
`auth` control frame allows re-authentication on an open socket. This is enough to
demonstrate authenticated WebSockets without building a full account system.

## Data model

PostGIS is enabled in the first migration. `geography(Point,4326)` is used so
distance functions return metres. Migrations are plain `.sql` applied in numeric
order by a small runner; the server runs them on boot.

| Table              | Purpose                                                             |
|--------------------|---------------------------------------------------------------------|
| `users`            | A display name and id; created on first session.                    |
| `groups`           | A group with a unique short `join_code`.                            |
| `memberships`      | Who belongs to which group, with `last_seen_at`.                    |
| `location_pings`   | Append-only history; GIST index on `geom`, btree on time and user.  |
| `latest_locations` | Upserted on every ping, so "current positions" and pairwise queries are cheap. |

## WebSocket protocol

Raw JSON frames over one connection; the token is passed at connect time as
`?token=<jwt>`.

- **Client to server:** `join`, `leave`, `location`, `analytics`, `auth` (re-auth).
- **Server to client:** `welcome`, `presence`, `location` (broadcast), `analytics`,
  `error` (carrying `severity` and `retryable`).
- **Close codes:** `1001` going away, `4400` protocol violation, `4401` auth failed.

The full protocol is in [`docs/SPEC.md`](docs/SPEC.md) section 4.

## Getting started

Requirements: Docker (with the Compose plugin) and Node 20.

```bash
# 1. Start PostGIS + the server (the server runs migrations on boot).
docker compose -f infra/docker-compose.yml up -d --build

# 2. Health check, then seed a demo group (join code DEMO42) with three users.
curl http://localhost:8080/health            # {"status":"ok"}
npm --prefix server run seed

# 3. Get a token and read analytics for the demo group.
curl -X POST http://localhost:8080/sessions \
  -H 'content-type: application/json' -d '{"displayName":"Ada"}'
curl "http://localhost:8080/groups/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/analytics?window=1h"
```

Run the client on a phone with Expo Go (set your machine's LAN IP in
`app/src/config.ts` first):

```bash
npm --prefix app install
npm --prefix app start
```

## Testing

```bash
npm --prefix server run typecheck && npm --prefix server test   # 83 tests
npm --prefix app run typecheck    && npm --prefix app test      # 20 tests
```

The suite is **103 tests**. Anything that encodes a claim has a test: the room
manager (join/leave/broadcast/cleanup, presence), frame validation, the location
throttle, the heartbeat reaper, JWT auth and the handshake (valid, missing, expired,
re-auth), the window-to-interval mapping, the PostGIS analytics against fixtures with
an end-to-end WebSocket flow, the failure classifier (one case per taxonomy cell),
and the client reconnect, backoff, and offline-buffer logic. DB-backed tests run
against a real PostGIS and skip themselves when `TEST_DATABASE_URL` is unset.
Continuous integration runs the server suite against a PostGIS service container and
the client suite on every push (see [`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

## Deployment

The whole stack runs on one VPS behind nginx terminating TLS for `wss`, with
Let's Encrypt for certificates (or Caddy for automatic TLS). Step-by-step
instructions, the nginx config, and a Caddy alternative are in
[`DEPLOY.md`](DEPLOY.md).

## Project structure

```
server/   Node + TypeScript (strict, ESM). The hand-written ws layer, raw pg,
          PostGIS analytics, JWT auth, the failure classifier, vitest tests.
  src/ws/         registry, rooms, protocol, throttle, backpressure, heartbeat
  src/analytics/  window mapping and the PostGIS query functions
  src/failures/   the failure classifier
  src/auth/       JWT signing and handshake verification
  migrations/     numbered .sql migrations and a seed
app/      Thin Expo (React Native) client. The failure-taxonomy logic lives in
          pure, unit-tested modules under app/src/lib.
infra/    docker-compose.yml (PostGIS + server) and the nginx config.
docs/     SPEC.md, the technical reference.
```

## Limitations and roadmap

Kept honest on purpose:

- **Single node only.** No horizontal scaling or multi-node WebSocket fan-out. The
  scaling path (a shared pub/sub between nodes) is noted but not built.
- **Foreground and backgrounded-app location only.** Background location while the
  app is killed is out of scope; the client buffers while backgrounded or offline.
- **Minimal auth.** A display name maps to a user and a short-lived token; there is
  no password or account system.
- **Demo asset pending.** The screen recording and screenshots need a physical
  device and are left for the repository owner.

## License

[MIT](LICENSE).
