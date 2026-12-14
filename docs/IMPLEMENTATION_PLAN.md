# LiveTrack - Implementation Plan

This is the execution plan for building LiveTrack end to end in autonomous mode.
`docs/SPEC.md` is the source of truth for behavior; `docs/BUILD_PLAN.md` holds the
phase checkboxes; this file records the technical contract, the agent team, and
how the build proves itself without pausing for approval.

Doc style here matches the repo: plain technical English, no em-dashes (en-dash
only for ranges).

## 1. Operating mode

Fully autonomous. Phases run end to end. The quality gate per phase is
verification, not human approval:

- `npm --prefix server run typecheck` passes,
- the phase's `vitest` tests pass,
- infra-touching phases also come up under `docker compose`.

After a phase passes its gate, its checkboxes in `docs/BUILD_PLAN.md` are ticked
and the work is committed `phase N: <summary>`, then the next phase starts. When
a choice is ambiguous, pick the option most faithful to SPEC and note it, rather
than stopping.

## 2. Technical contract (every agent follows this)

These choices are fixed up front so specialist agents do not diverge.

- Runtime: Node 20, TypeScript strict, ESM (`"type": "module"`, `NodeNext`).
- Server deps: `ws`, `pg`, `jose` (HS256 JWT, ESM-native), `dotenv`.
  Dev: `typescript`, `tsx` (dev watch + script runner), `vitest`, `@types/ws`,
  `@types/node`, `@types/pg`.
- HTTP + WS share one port. REST (`POST /sessions`, `GET /groups/:id/analytics`)
  is hand-written on `node:http`; the `ws` server attaches via `noServer` and the
  `upgrade` event so the JWT is verified during the handshake. No Express, no
  Socket.IO. The hand-written transport is the centerpiece, so we do not hide it
  behind a framework.
- Database: raw `pg`. PostGIS `geography(Point,4326)` so distances are metres.
  Migrations are plain `.sql` in `server/migrations/`, applied in numeric order
  by a small TS runner.
- Config via env (`.env.example` documents all of it): `DATABASE_URL`,
  `JWT_SECRET`, `PORT`, `HEARTBEAT_INTERVAL_MS`, `RATE_LIMIT_PER_SEC`,
  `MAX_FRAME_BYTES`, `JWT_TTL`.
- Tests: `vitest`. Pure units (rooms, validation, classifier, window→interval)
  need no DB. Integration tests use a real PostGIS via `TEST_DATABASE_URL` (the
  compose `db` service, or a throwaway container).
- Protocol and close codes follow SPEC sections 4 and 5 exactly.

## 3. Target repo layout

```
server/
  package.json  tsconfig.json  Dockerfile  .env.example  vitest.config.ts
  migrations/        0001_postgis.sql 0002_schema.sql ... seed.sql
  src/
    config.ts        env load + typed config
    db/pool.ts       pg Pool, query helpers, retry-once wrapper
    http/server.ts   node:http routing + ws upgrade wiring
    http/sessions.ts POST /sessions (jose HS256)
    http/analytics.ts GET /groups/:id/analytics
    ws/registry.ts   connectionId -> { userId, ws, groups:Set }
    ws/rooms.ts      groupId -> Set<connectionId>, join/leave/presence
    ws/protocol.ts   inbound frame validation, frame types
    ws/throttle.ts   per-user ~1/s accepted-location limiter
    ws/heartbeat.ts  ping/pong isAlive reaper
    ws/backpressure.ts bufferedAmount guard
    ws/handlers.ts   join/leave/location/analytics dispatch + broadcast
    analytics/queries.ts parameterised PostGIS query builders
    analytics/window.ts  "1h"/"15m"/"24h" -> interval, validated
    failures/index.ts    classifier { layer, severity, code, retryable }
    server.ts        boot: migrate-on-start, SELECT 1, listen, SIGTERM drain
    test/*.test.ts
infra/
  docker-compose.yml   db (postgis) + server
  nginx/livetrack.conf reverse proxy for wss (deploy)
app/                   Expo client (Phase 6)
docs/                  SPEC, BUILD_PLAN, this plan, DEPLOY
.github/workflows/ci.yml
README.md  LICENSE
```

## 4. Agent team and orchestration

The phase graph is mostly linear (each phase consumes the previous phase's
on-disk code), so the model is a **lead integrator plus specialist subagents**,
not a wide fan-out. The lead holds the cross-phase contract so specialists do not
drift; specialists are spawned where work is independent or cleanly self-contained.

| Role | Scope | When |
|------|-------|------|
| Lead / integrator (main loop) | owns the protocol + data-model contract, sequences phases, runs the verification gate, commits, keeps checkboxes current | every phase |
| Infra agent | Dockerfile, docker-compose, migration runner, `.env.example`, CI workflow | Phases 0, 7 |
| WS-core agent | registry, rooms, protocol, heartbeat, backpressure, throttle, shutdown | Phase 2 |
| DB / PostGIS agent | migrations, seed, analytics SQL builders | Phases 1, 4 |
| Test agent | vitest unit + integration suites, run alongside implementation | Phases 2, 4, 5 |
| Client agent | the Expo app, self-contained once the protocol is frozen | Phase 6 |
| Docs agents | README, DEPLOY.md, LICENSE; fan out in parallel | Phase 7 |

Parallelism is used only where it is real:

- Phase 4: the analytics query builders and their tests are independent and are
  written concurrently.
- Phase 7: README, DEPLOY.md, CI, and LICENSE are independent and fan out.
- Everywhere else the work is sequential because it builds on prior on-disk state.

The lead always re-runs the verification gate itself after a specialist returns,
so a subagent's context fragmentation can never silently break the build.

## 5. Per-phase plan (files and tests)

Phase 0 - scaffold + infra. `server/` project (strict tsconfig, ESM, scripts),
migration runner, minimal `ws` server that replies `welcome` and runs `SELECT 1`
against PostGIS on boot, `infra/docker-compose.yml` (db healthcheck + server),
`.env.example`. Gate: typecheck; `docker compose up` healthy; a smoke client
receives `welcome`.

Phase 1 - data model. Migrations enabling PostGIS and creating users, groups,
memberships, location_pings, latest_locations with the SPEC section 3 indexes;
`seed.sql` with a known join code. Gate: migrations apply cleanly against the
compose db; schema assertions pass.

Phase 2 - WS core. Registry + rooms, join/leave/location/presence, frame
validation, ~1/s throttle, `bufferedAmount` backpressure, heartbeat reaper,
SIGTERM drain. Gate: unit tests for join/leave/broadcast/cleanup, presence,
validation, throttle.

Phase 3 - auth. `POST /sessions` issues a short-lived HS256 JWT; the WS upgrade
verifies it and closes with a distinct code on missing/expired; re-auth path.
Gate: tests for valid connect and missing/expired rejection codes.

Phase 4 - persistence + analytics. Persist each accepted `location`, upsert
`latest_locations`; the SPEC section 7 queries as parameterised functions; serve
via the `analytics` WS message and `GET /groups/:id/analytics`. Gate: integration
test against PostGIS with known fixtures, fan-out, and persistence.

Phase 5 - failure taxonomy. Central classifier `{ layer, severity, code,
retryable }` covering the SPEC section 6 table; route invalid frame → permanent
close 4400, DB pool timeout → transient retry-once, per-group analytics failure →
isolate. Gate: a test per table cell.

Phase 6 - Expo client. WS client with reconnect (backoff + jitter), offline ping
buffer with reconcile-on-reconnect, stale indicator; `expo-location` streaming;
map markers + own trail; member list; analytics panel. Gate: typecheck. The
20–40s demo recording needs a physical device (see limits).

Phase 7 - docs, CI, polish. README (demo, mermaid diagram, design decisions,
failure table, sample queries, run-local, limits), `DEPLOY.md`, GitHub Actions
(typecheck + tests), LICENSE (MIT), final honesty pass against the code.

## 6. Verification and uninterrupted execution

- The lead runs the gate after every phase and only then commits and advances.
- External tooling is driven from the CLI so the run does not stall: Docker
  Desktop is started programmatically; PostGIS for tests comes from the compose
  `db` service; `git` commits locally each phase; `gh` is available if/when a
  remote is wanted.
- Integration and infra checks use the real Docker PostGIS, not mocks, so the
  PostGIS claims are genuinely backed.

## 7. Honest limits (cannot be fully automated here)

- The phone demo clip (Phase 6) and committed screenshots/GIF (Phase 7) need a
  real device and screen capture. The client code and run instructions are built
  and verified; the recording itself is left for the device owner, with a clearly
  marked placeholder rather than a faked asset.
- Publishing to GitHub is an outward-facing action. Commits are made locally per
  phase; creating/pushing a remote (`gh repo create`) waits for an explicit
  go-ahead so nothing is published without consent.
- Deployment to a real Hetzner VPS is documented in `DEPLOY.md` but not executed,
  matching the "documented, not claimed" honesty rule.
