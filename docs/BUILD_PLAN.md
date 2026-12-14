# LiveTrack — Build Plan

We build the phases end to end in autonomous mode. Each phase: read this section
+ the relevant parts of `docs/SPEC.md`, implement it, prove it works, update these
checkboxes, then commit `phase N: <summary>`, and continue to the next phase. The
per-phase verification below is the quality gate; approval is not required between
phases.

Definition of done for every phase: `npm --prefix server run typecheck` passes,
the phase's tests pass, and (for infra-touching phases) the stack comes up with
`docker compose up`.

If LiveTrack code already exists in this repo, Phase 0 adapts to it instead of
scaffolding from scratch; later phases stay the same.

---

## Phase 0 — Scaffold + infra skeleton
Goal: an empty-but-running stack you can connect to.
- [x] Monorepo layout: `server/`, `app/`, `infra/`, `docs/`.
- [x] `server/` TypeScript + ESM project, strict tsconfig, `dev`/`typecheck`/
      `test`/`migrate` scripts, `vitest` wired up.
- [x] `infra/docker-compose.yml` with `db` (postgis/postgis, volume, healthcheck)
      and `server` (depends_on db healthy). `.env.example`.
- [x] A migration runner that applies `server/migrations/*.sql` in order.
- [x] A minimal `ws` server that accepts a connection, replies `welcome`, and
      confirms it can `SELECT 1` from PostGIS on boot.
- [x] `docker compose up` works; a `wscat`/test client gets `welcome`.
- [x] Commit `phase 0: scaffold and infra skeleton`.

## Phase 1 — Data model + migrations
- [x] Migration enabling PostGIS. (landed as `0001_postgis.sql` in Phase 0)
- [x] Tables: users, groups, memberships, location_pings, latest_locations,
      with the indexes from SPEC section 3.
- [x] `seed.sql`: one group with a known join code + 2–3 users.
- [x] Tests/checks that migrations apply cleanly and the schema is as specified.
- [x] Commit `phase 1: data model and migrations`.

## Phase 2 — WebSocket core (rooms + protocol)
- [x] Connection registry and room maps (SPEC section 5).
- [x] Handle `join` / `leave` / `location`, broadcast `location` to the rest of
      the group, emit `presence` on membership change.
- [x] Inbound frame validation (type, required fields, numeric ranges, max size).
- [x] Server-side per-user location throttle (~1/s).
- [x] Backpressure check via `bufferedAmount`; heartbeat ping/pong reaper;
      graceful shutdown on SIGTERM.
- [x] Unit tests: join/leave/broadcast/cleanup, presence, validation, throttle.
- [x] Commit `phase 2: websocket rooms and protocol`.

## Phase 3 — Auth (minimal)
- [x] `POST /sessions` issues a short-lived JWT for a display name (creates/reuses
      a user).
- [x] WS connect verifies the token; distinct close code on missing/expired.
- [x] Re-auth path on the server side.
- [x] Tests: valid token connects, missing/expired is rejected with the right code.
- [x] Commit `phase 3: minimal jwt auth on the ws handshake`.

## Phase 4 — Persistence + PostGIS analytics
- [x] Persist each accepted `location` to `location_pings` and upsert
      `latest_locations`.
- [x] Implement the analytics queries from SPEC section 7 as parameterised
      functions: distance per member, avg/max speed, pairwise distances,
      centroid + bbox, geofence, per-user trail GeoJSON.
- [x] Serve them via the `analytics` WS message and `GET /groups/:id/analytics`.
- [x] Integration test against a test PostGIS: known fixtures → expected numbers,
      pings persisted, fan-out works.
- [x] Commit `phase 4: persistence and postgis analytics`.

## Phase 5 — Failure taxonomy (consolidate + harden)
- [x] Central classifier in `server/src/failures/`: `{ layer, severity, code,
      retryable }`, covering the SPEC section 6 table.
- [x] Route detected failures through it: invalid frame → permanent error frame +
      close; DB pool timeout → transient retry-once; per-group analytics failure →
      isolate so other groups still get served.
- [x] Error frames carry `severity`/`retryable`; structured close codes finalized.
- [x] Tests covering at least one case per table cell.
- [x] Commit `phase 5: failure taxonomy`.

## Phase 6 — Expo client
- [x] WS client: reconnect (backoff + jitter), offline ping buffer with
      reconcile-on-reconnect, stale/reconnecting indicator (client side of the
      taxonomy). (pure logic in `app/src/lib`, unit-tested with vitest)
- [x] `expo-location` streaming (foreground + backgrounded buffering).
- [x] Map with member markers + own trail polyline; member list; small analytics
      panel (distance, speed, nearest).
- [ ] Connect to the local stack end to end; record a 20–40s demo clip.
      (needs a physical device, left for the owner; see `app/README.md`)
- [x] Commit `phase 6: expo client`.

## Phase 7 — Docs, CI, polish
- [x] README per SPEC section 12: demo, mermaid architecture diagram, design-
      decisions (why hand-written ws / why self-hosted PostGIS), failure-taxonomy
      table, sample PostGIS queries, run-locally + DEPLOY pointer, honest
      Implemented/Not-yet/Limitations.
- [x] `DEPLOY.md` for a single Hetzner VPS (nginx wss + TLS; Caddy noted as the
      simpler alternative).
- [x] GitHub Actions: typecheck + tests on push.
- [x] LICENSE (MIT). Repo description and screenshots/GIF are pending (a GitHub
      setting and an on-device recording, left for the owner).
- [x] Final pass: re-read README against the code and delete any claim the code
      does not back up.
- [x] Commit `phase 7: docs, ci, polish`.

---

## Resume-claim cross-check (the repo must genuinely back these)
- [x] "Hand-written raw WebSocket layer instead of a managed realtime service" —
      `ws` only, no Socket.IO/Supabase Realtime. (Phases 2, 5)
- [x] "Self-hosted full stack on a single VPS via Docker Compose" — one compose
      file, DEPLOY.md. (Phases 0, 7)
- [x] "Movement analytics on PostGIS geospatial queries" — real SQL in the repo.
      (Phase 4)
- [x] "Failures categorised into transient / permanent / partial across network,
      server, and client, handled separately" — classifier + tests per cell.
      (Phases 5, 6)
