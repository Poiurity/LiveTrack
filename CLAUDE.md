# LiveTrack

Real-time group location platform. Members of a group share their live GPS;
everyone sees each other move on a map in real time, with movement analytics
computed from PostGIS.

This is a portfolio project. Two things matter equally: (1) the code is clean
and correct, (2) the README and docs honestly reflect what is actually built.
Never claim a metric or feature that is not in the code.

## Layout
- `server/` — Node.js + TypeScript. A hand-written WebSocket layer on the `ws`
  library. This is the centerpiece of the project.
- `app/` — Expo (React Native) client. Deliberately thin. Its only job is to
  stream location from a real device and prove the backend works.
- `infra/` — Docker Compose: PostGIS + the server (+ nginx reverse proxy for
  `wss`). Designed to run on a single Hetzner VPS.
- `docs/SPEC.md` — full technical reference (data model, protocol, failure
  taxonomy, PostGIS queries). Read this before implementing.
- `docs/BUILD_PLAN.md` — phased checklist. We build one phase at a time.

## Non-negotiable constraints
- The real-time transport is a hand-written `ws` layer. Do NOT add Socket.IO,
  Supabase Realtime, Pusher, Ably, or any managed realtime service.
- Postgres uses the PostGIS extension. Movement analytics are real SQL
  geospatial queries, not numbers computed in JavaScript.
- The whole stack runs with `docker compose up` on one host. No cloud-managed
  databases, queues, or functions.
- Honesty: docs and README describe only behavior that exists in the code. No
  invented latency percentages or cache hit-rates. Describe analytics by the
  queries that actually run, and describe the WS layer by the mechanisms that
  are actually implemented (heartbeat, backpressure check, rate limit, etc.).

## Conventions
- TypeScript strict on the server. ESM.
- Database access via raw `pg`. No heavyweight ORM. Migrations are plain `.sql`
  files run in numeric order.
- Tests with `vitest`. Anything that encodes a claim (room manager, message
  validation, error classifier, PostGIS query builders) MUST have tests.
- Commit after each finished phase, message format `phase N: <summary>`.
  Keep the checkboxes in `docs/BUILD_PLAN.md` current.
- Doc style: plain technical English, no em-dashes (en-dash only for ranges
  like Apr–Aug). Comments explain "why", not "what".

## Commands
- `docker compose -f infra/docker-compose.yml up --build` — run the full stack
- `npm --prefix server run dev` — server in watch mode
- `npm --prefix server run typecheck` — `tsc --noEmit`
- `npm --prefix server test` — run tests
- `npm --prefix server run migrate` — apply SQL migrations in order

## How we work together
This project runs in autonomous mode: implement all phases end to end without
pausing for approval between them. For each phase, read that phase in
`docs/BUILD_PLAN.md` and the relevant parts of `docs/SPEC.md`, implement it, and
prove it works (typecheck + tests, and for infra phases `docker compose up`)
before moving on to the next phase. Keep the checkboxes in `docs/BUILD_PLAN.md`
current and commit after each finished phase (`phase N: <summary>`). When a
choice is genuinely ambiguous, pick the option most faithful to `docs/SPEC.md`
and note it in the commit or docs rather than stopping. The quality bar does not
move: clean and correct code, and docs that honestly reflect only what is built.
