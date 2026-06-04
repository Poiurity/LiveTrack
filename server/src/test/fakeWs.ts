import type { Connection, WsLike } from '../ws/types.js';

/** In-memory WsLike for unit tests: records sent frames, pings, close/terminate. */
export class FakeWs implements WsLike {
  sent: string[] = [];
  bufferedAmount = 0;
  readyState = 1; // OPEN
  pings = 0;
  terminated = false;
  closed: { code?: number; reason?: string } | null = null;

  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    this.readyState = 3; // CLOSED
  }
  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }
  ping(): void {
    this.pings++;
  }

  frames(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
  framesOfType(type: string): Array<Record<string, unknown>> {
    return this.frames().filter((f) => f['type'] === type);
  }
  lastFrame(): Record<string, unknown> | undefined {
    return this.frames().at(-1);
  }
}

let counter = 0;

export function makeConnection(partial: Partial<Connection> = {}): Connection {
  counter++;
  return {
    id: partial.id ?? `c${counter}`,
    userId: partial.userId ?? `u${counter}`,
    displayName: partial.displayName ?? `User ${counter}`,
    ws: partial.ws ?? new FakeWs(),
    groups: partial.groups ?? new Set<string>(),
    isAlive: partial.isAlive ?? true,
  };
}
