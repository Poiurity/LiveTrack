# LiveTrack Technical Spec

The technical reference for LiveTrack. It defines scope, the data model, the
WebSocket protocol, the failure taxonomy, the PostGIS analytics, and what the
README must contain. This file holds the detail behind the README.

---

## 1. What it is

A small group (2–10 people) creates a "trip" / group and shares live location.
Every member sees everyone else move on a map in near real time. The server
persists location pings and answers movement-analytics questions from PostGIS
(distance travelled, speed, who is nearest whom, group centre, geofence,
per-user trail).

The point of the project is to show real-time-systems depth without managed
services: a hand-written `ws` layer, PostGIS doing the geospatial work, and the
whole thing self-hosted via Docker Compose on one VPS.

## 2. MVP scope (what "done" means)

In scope:
- Create a group, join by short code, leave.
- A member streams location over WebSocket; the server fans it out to the other
  members of that group in real time.
- Presence: members see who is currently online in the group.
- Persistence: every ping is stored with a PostGIS geography point.
- Analytics over a time window, served over WS (and a small REST read endpoint):
  distance travelled per member, current/avg/max speed, pairwise distances,
  group centroid + bounding box, geofence membership, per-user trail as GeoJSON.
- A central failure classifier and matching handling on both server and client.
- Runs locally with `docker compose up`; deployable to a single Hetzner VPS
  behind a reverse proxy with TLS for `wss`.
- A thin Expo client good enough to record a demo on a phone.

Out of scope (state these as "future work" in the README, do not build):
- Push notifications, friends/social graph, chat, photo sharing.
- Horizontal scaling / multi-node WS (single node is fine and is the honest
  story; note the scaling path in the README, do not implement it).
- Background location while the app is killed (foreground + backgrounded-app
  buffering is enough for the demo).

## 3. Data model (PostgreSQL + PostGIS)

Enable `postgis` in the first migration. Use `geography(Point, 4326)` so
distances come back in metres.

- `users(id uuid pk, display_name text, created_at timestamptz default now())`
  Keep auth minimal; a user is created on first join (see auth below).
- `groups(id uuid pk, name text, join_code text unique, created_by uuid,
  created_at timestamptz default now())`
- `memberships(group_id uuid, user_id uuid, role text default 'member',
  joined_at timestamptz default now(), last_seen_at timestamptz,
  primary key (group_id, user_id))`
- `location_pings(id bigserial pk, group_id uuid, user_id uuid,
  geom geography(Point,4326), accuracy_m real, speed_mps real, heading_deg real,
  battery real, client_ts timestamptz, server_ts timestamptz default now())`
  Indexes: GIST on `geom`; btree on `(group_id, server_ts desc)`;
  btree on `(group_id, user_id, server_ts desc)`.
- `latest_locations(group_id uuid, user_id uuid, geom geography(Point,4326),
  speed_mps real, heading_deg real, server_ts timestamptz,
  primary key (group_id, user_id))`
  Upserted on every ping so "current positions" and pairwise queries are cheap.

A `seed.sql` should create one group with a known join code and 2–3 users so the
client and tests have something to connect to.

## 4. WebSocket protocol

Raw JSON frames over a single `ws` connection. One connection per client.
Token is passed at connect time (query param or `Sec-WebSocket-Protocol`).

Client → server:
- `{ "type": "join", "groupId": "..." }`
- `{ "type": "leave", "groupId": "..." }`
- `{ "type": "location", "groupId": "...", "lat": n, "lng": n, "accuracy": n,
   "speed": n, "heading": n, "battery": n, "ts": "iso8601" }`
- `{ "type": "analytics", "groupId": "...", "window": "1h" }` (request)

Server → client:
- `{ "type": "welcome", "userId": "...", "serverTime": "iso8601" }`
- `{ "type": "presence", "groupId": "...", "members":
   [{ "userId": "...", "displayName": "...", "online": true }] }`
- `{ "type": "location", "groupId": "...", "userId": "...", "lat": n, "lng": n,
   "speed": n, "heading": n, "ts": "iso8601" }` (broadcast of someone's move)
- `{ "type": "analytics", "groupId": "...", "window": "1h", "data": { ... } }`
- `{ "type": "error", "code": "...", "severity": "transient|permanent|partial",
   "retryable": true|false, "message": "..." }`

Rules:
- Validate every inbound frame: JSON parse guard, known `type`, required fields,
  numeric ranges (lat -90..90, lng -180..180), max frame size (reject oversized).
- A client may only send `location` for a group it has joined.
- Server-side throttle: at most ~1 accepted `location` per user per second
  (drop or coalesce extras; do not trust the client to rate-limit).

## 5. The hand-written WS layer (the differentiator)

These are the things a managed realtime service would do for you, that the
server does by hand. Each should be a small, testable unit.

- Connection registry: `connectionId -> { userId, ws, groups: Set }`.
- Rooms: `groupId -> Set<connectionId>`. join/leave maintain both maps and emit
  presence. Clean up both maps on socket close.
- Heartbeat: the canonical `ws` ping/pong liveness loop. Mark each socket
  `isAlive` on `pong`; on an interval, terminate sockets that did not pong and
  ping the rest. This is how dead connections are reaped without a managed
  service.
- Backpressure: before sending a high-frequency `location` frame, check
  `ws.bufferedAmount`; if it is above a threshold, skip that client's update for
  this tick (coalesce to the next position) rather than queueing unboundedly.
- Auth on connect (see below) and a re-auth path.
- Graceful shutdown: on SIGTERM, close all sockets with code 1001 and drain.
- Structured close codes: 1002 / 4400-range for protocol violations, a distinct
  code for auth failure, so the client can tell "reconnect" from "stop".

## 6. Failure taxonomy (must be real, not prose)

Implement a single classifier on the server (`server/src/failures/`) and the
matching strategy on the client. Every failure is `{ layer, severity, code,
retryable }` where `layer ∈ {network, server, client}` and
`severity ∈ {transient, permanent, partial}`. Severity decides the strategy:

- transient → retry with exponential backoff + jitter.
- permanent → stop and surface to the user; no blind retry.
- partial → degrade gracefully (lower frequency, show a stale indicator,
  reconcile buffered data later).

Concrete mapping to implement (this table is the spec for the classifier and its
tests; add/adjust cells but cover all three severities in each layer):

| layer   | transient                                   | permanent                                            | partial                                                        |
|---------|---------------------------------------------|------------------------------------------------------|----------------------------------------------------------------|
| network | socket drop / timeout → reconnect w/ backoff| DNS failure, TLS invalid → surface, stop reconnecting | high latency / loss → drop to lower update rate, stale badge   |
| server  | DB pool busy, transient lock → retry once   | bad request / unknown type → close 4400, do not retry | one group's analytics recompute fails → isolate, others served |
| client  | GPS momentarily unavailable → buffer + resend| location permission denied → prompt, cannot proceed  | app backgrounded → buffer pings, reconcile on resume           |

Server-side handling lives where the failure is detected and routes through the
classifier (e.g. an invalid frame becomes a `permanent` error frame + close;
a DB pool timeout becomes a `transient` retry). Client-side handling is the
reconnect/backoff loop, the offline ping buffer with reconcile-on-reconnect, and
the stale-data indicator. Tests must exercise at least one case per table cell.

## 7. PostGIS movement analytics

These run in SQL. Implement them as parameterised query functions and expose the
results in the `analytics` WS message and a `GET /groups/:id/analytics?window=`
endpoint. Examples (implement these; `geom` is geography so distances are metres):

Distance travelled per member over a window:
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

Pairwise current distances (who is nearest whom):
```sql
SELECT a.user_id AS u1, b.user_id AS u2, ST_Distance(a.geom, b.geom) AS meters
FROM latest_locations a
JOIN latest_locations b
  ON a.group_id = b.group_id AND a.user_id < b.user_id
WHERE a.group_id = $1
ORDER BY meters ASC;
```

Group centre + bounding box:
```sql
SELECT ST_AsGeoJSON(ST_Centroid(ST_Collect(geom::geometry)))   AS centroid,
       ST_AsGeoJSON(ST_Envelope(ST_Collect(geom::geometry)))   AS bbox
FROM latest_locations WHERE group_id = $1;
```

Geofence membership (who is within R metres of a point):
```sql
SELECT user_id FROM latest_locations
WHERE group_id = $1
  AND ST_DWithin(geom, ST_MakePoint($3, $2)::geography, $4);  -- lng, lat, radius_m
```

Per-user trail as a GeoJSON line for the map:
```sql
SELECT ST_AsGeoJSON(ST_MakeLine(geom::geometry ORDER BY server_ts)) AS line
FROM location_pings
WHERE group_id = $1 AND user_id = $2 AND server_ts > now() - $3::interval;
```

Also derive avg and max speed from `speed_mps` over the window. Window strings
("1h", "15m", "24h") map to Postgres intervals.

## 8. Auth (keep it minimal)

A tiny REST endpoint `POST /sessions` takes a `displayName`, creates (or reuses)
a user, and returns a short-lived JWT (HS256, secret from env). The client sends
that token when opening the WS connection. The server verifies it on connect and
rejects with a distinct close code if missing/expired. Expiry is a `permanent`
failure on the client (trigger re-auth, do not silently retry). This is enough
to demonstrate authenticated WS without building a real account system.

## 9. Infrastructure

`infra/docker-compose.yml` services:
- `db`: `postgis/postgis` image, volume for data, healthcheck.
- `server`: built from `server/Dockerfile`, depends on `db` healthy, reads env,
  runs migrations on start then boots.
- `proxy` (for deploy): nginx terminating TLS and proxying `wss` with the
  `Upgrade`/`Connection` headers set. Note Caddy as a simpler auto-TLS
  alternative in `DEPLOY.md`.

Provide `.env.example` (DB url, JWT secret, port, heartbeat interval, rate
limit). `DEPLOY.md` documents bringing this up on a fresh Hetzner VPS: install
Docker, set env, `docker compose up -d`, point DNS, get a cert. Keep deploy docs
factual; do not claim uptime or scale numbers.

## 10. Client (thin Expo app)

`app/` is small on purpose. It needs:
- `expo-location` for foreground location (and keep streaming while backgrounded
  by buffering; reconcile on resume).
- `react-native-maps` showing each member as a marker + the requesting user's
  trail polyline from the GeoJSON.
- A WS client implementing the client side of the failure taxonomy: reconnect
  with exponential backoff + jitter, an offline ping buffer that flushes on
  reconnect, and a visible "stale / reconnecting" indicator.
- Minimal screens: enter name → join by code → map with member list + a small
  analytics panel (distance, speed, nearest).
- Goal: a 20–40s screen recording for the README. Do not polish UI beyond that.

## 11. Testing

- Unit: room manager (join/leave/broadcast/cleanup, presence), frame validation,
  the failure classifier (one case per taxonomy cell), window→interval mapping.
- Integration: boot the WS server against a test PostGIS (a disposable compose
  service or a throwaway container), connect N mock `ws` clients, stream
  locations, assert (a) fan-out reaches the other members, (b) pings persist,
  (c) each analytics query returns sane numbers for known fixtures.
- Aim for a clear, runnable suite. A green test run is a portfolio signal.

## 12. README requirements (built in the final phase)

The README is the most important artifact for a reviewer. It must contain:
- One-line description + a demo GIF/video.
- An architecture diagram (mermaid): Expo client ⇄ nginx(wss) ⇄ ws server ⇄
  PostGIS, all inside one VPS / one compose file.
- A "Design decisions" section answering: why a hand-written `ws` layer instead
  of a managed realtime service, and why self-hosted PostGIS instead of a
  managed DB. This is the story; make it honest and specific.
- The failure taxonomy table (from section 6) with one line on how each is
  handled.
- 2–3 of the PostGIS queries with a sentence on what each computes.
- Run-locally steps (`docker compose up`, open the app) and a pointer to
  `DEPLOY.md`.
- A short "Implemented / Not yet / Limitations" section. Single-node only,
  foreground+buffered location only, minimal auth. Honesty here is the point.
