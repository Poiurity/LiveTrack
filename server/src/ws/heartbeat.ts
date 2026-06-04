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

export function startHeartbeat(
  getConns: () => Iterable<Pingable>,
  intervalMs: number,
): () => void {
  const timer = setInterval(() => {
    runHeartbeatTick(getConns());
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}
