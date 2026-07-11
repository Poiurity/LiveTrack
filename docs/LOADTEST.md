# Load testing

`server/scripts/loadtest.ts` is a reproducible load harness for the WS layer.
It speaks the real protocol end to end: `POST /sessions` for a JWT per virtual
user, `ws://.../?token=`, `join`, then `location` frames at a configured rate.
It inserts its own group fixtures directly in the database (persistence has a
foreign key on `groups`) and deletes them when the run ends.

Any number quoted in the README or elsewhere must come from a run of this
script, stated together with the host spec and the network path. Numbers
without both are not citable.

## Scenarios

Steady state: N connections in groups of G stream locations for a fixed
window. Reported: broadcast delivery latency (sender send time to peer receive
time, one clock because all virtual clients share the process), deliveries per
second, an estimate of accepted (post-throttle) frames, persisted row count,
error frames, unexpected closes.

```
npm --prefix server run loadtest -- steady \
  --connections 100 --group-size 5 --rate 0.8 --duration 60 \
  --http http://localhost:8080 --ws ws://localhost:8080 \
  --db postgres://livetrack:livetrack@localhost:5433/livetrack
```

Reconnect storm: after a warmup, a fraction of the connections is
`terminate()`d in the same tick (no close frame, like a dropped mobile link),
then all of them reconnect simultaneously reusing their JWTs. Reported:
per-connection recovery time (terminate to welcome + rejoin presence),
failures/timeouts, and broadcast delivery rate before vs after the storm.

```
npm --prefix server run loadtest -- storm \
  --connections 100 --group-size 5 --warmup 10 --kill-fraction 1
```

## Interpreting results honestly

- `loadgenLoopLagMs` is the harness's own event-loop lag. If its p95 grows
  past a few tens of ms, the load generator is saturated and the latency
  numbers describe the client machine, not the server. Shard across processes
  or use a bigger loadgen host before quoting anything.
- The server throttles `location` per user (`RATE_LIMIT_PER_SEC`, default 1)
  by minimum spacing, and drops silently. The default `--rate 0.8` stays under
  it; `throttleDropEstimate` shows how many sends were eaten.
- `--group-size` matters as much as `--connections`: fan-out per accepted
  frame is G-1, so total delivery work is roughly `N * rate * (G-1)`. Quote
  both.
- Frames produced while a client is disconnected are lost by design. The
  server keeps no session state and replays nothing; reconciliation is the
  client's job (offline buffer). The storm scenario measures recovery time,
  not delivery of missed data.

## Procedure for a citable VPS number

1. Deploy the stack on the VPS per `DEPLOY.md`. Record the VPS spec (vCPU,
   RAM, provider plan) and `docker --version`.
2. Run the harness from a second machine against `wss://...` (realistic
   network path), or on the VPS itself against `ws://localhost:8080`
   (isolates server capacity from the WAN). State which one.
3. Steady: start at `--connections 50` and double until broadcast p95 rises
   sharply, error frames appear, or `docker stats` shows the server container
   pinned at CPU limit. Record the last healthy step and the first degraded
   step. Sample `docker stats --no-stream` during each window.
4. Storm: at the last healthy N, run `--kill-fraction 1` and record
   `recoveryMs` p95 and `reconnectFailedOrTimedOut`.
5. Quote as: "sustained N concurrent connections in groups of G at R
   updates/s each on a <spec> VPS, broadcast p95 X ms (loadgen on <path>);
   full reconnect of N connections in Y s". Keep the JSON output with the run
   date next to these claims.
