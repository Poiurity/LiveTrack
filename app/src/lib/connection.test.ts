import { describe, it, expect, beforeEach } from 'vitest';
import {
  ReconnectingClient,
  AUTH_FAILED_CODE,
  type SocketLike,
} from './connection.js';
import type { ClientFrame, LocationFrame } from './protocol.js';

// A hand-rolled fake socket implementing SocketLike. It records everything sent
// and lets the test drive the lifecycle (open/message/close) synchronously.
class FakeSocket implements SocketLike {
  static instances: FakeSocket[] = [];
  url: string;
  sent: ClientFrame[] = [];
  closedWith: number | undefined;
  onopen: ((ev?: unknown) => void) | null = null;
  onclose: ((ev?: { code?: number } | unknown) => void) | null = null;
  onmessage: ((ev: { data?: unknown } | unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ClientFrame);
  }

  close(code?: number): void {
    this.closedWith = code;
  }

  // ----- test drivers -----
  emitOpen(): void {
    this.onopen?.();
  }

  emitMessage(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  // Simulate the server (or network) closing the socket.
  emitClose(code?: number): void {
    this.onclose?.({ code });
  }

  get sentTypes(): string[] {
    return this.sent.map((f) => f.type);
  }
}

// Controllable timer queue so reconnect scheduling is deterministic.
function makeTimers() {
  let seq = 0;
  const pending = new Map<number, () => void>();
  return {
    setTimeoutFn: (fn: () => void, _ms: number): unknown => {
      const id = ++seq;
      pending.set(id, fn);
      return id;
    },
    clearTimeoutFn: (h: unknown): void => {
      pending.delete(h as number);
    },
    // Run the single most-recently scheduled timer (our reconnect).
    runNext(): void {
      const entries = [...pending.entries()];
      if (entries.length === 0) throw new Error('no pending timer');
      const [id, fn] = entries[entries.length - 1]!;
      pending.delete(id);
      fn();
    },
    get count(): number {
      return pending.size;
    },
  };
}

const GROUP = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function loc(lat: number, lng: number): LocationFrame {
  return { type: 'location', groupId: GROUP, lat, lng };
}

describe('ReconnectingClient', () => {
  beforeEach(() => {
    FakeSocket.instances = [];
  });

  function build(overrides: Partial<Parameters<typeof makeClient>[0]> = {}) {
    return makeClient(overrides);
  }

  function makeClient(opts: {
    timers?: ReturnType<typeof makeTimers>;
    states?: string[];
    permanent?: string[];
  }) {
    const timers = opts.timers ?? makeTimers();
    const states: string[] = opts.states ?? [];
    const permanent: string[] = opts.permanent ?? [];
    const client = new ReconnectingClient({
      url: 'ws://test',
      token: 'tok-1',
      createSocket: (url) => new FakeSocket(url),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      now: () => 0,
      rand: () => 0, // delay 0 so reconnect timers are easy to reason about
      onState: (s) => states.push(s),
      onPermanentFailure: (r) => permanent.push(r),
    });
    return { client, timers, states, permanent };
  }

  it('transitions to connected on open and sends join when a group was set', () => {
    const { client, states } = build();
    client.joinGroup(GROUP); // set before connecting
    client.connect();
    expect(client.getState()).toBe('connecting');

    const sock = FakeSocket.instances[0]!;
    expect(sock.url).toContain('token=tok-1');
    sock.emitOpen();
    expect(client.getState()).toBe('connected');

    // Join is only sent once the server welcomes us (room registration order).
    sock.emitMessage({ type: 'welcome', userId: 'u1', serverTime: 'now' });
    expect(sock.sentTypes).toContain('join');
    const join = sock.sent.find((f) => f.type === 'join');
    expect(join).toMatchObject({ type: 'join', groupId: GROUP });
    expect(states).toContain('connected');
  });

  it('buffers location while closed and flushes in order after reconnect + welcome', () => {
    const { client, timers } = build();
    client.joinGroup(GROUP);
    client.connect();
    const sock1 = FakeSocket.instances[0]!;
    sock1.emitOpen();
    sock1.emitMessage({ type: 'welcome', userId: 'u1', serverTime: 't' });

    // Drop the socket (transient). Now sends should buffer, not throw.
    sock1.emitClose(1006);
    expect(client.getState()).toBe('offline');

    client.sendLocation(loc(1, 1));
    client.sendLocation(loc(2, 2));
    client.sendLocation(loc(3, 3));
    expect(client.getBufferedCount()).toBe(3);

    // Reconnect fires; a new socket opens and gets welcomed.
    timers.runNext();
    const sock2 = FakeSocket.instances[1]!;
    expect(sock2).toBeDefined();
    sock2.emitOpen();
    sock2.emitMessage({ type: 'welcome', userId: 'u1', serverTime: 't2' });

    // After welcome: re-join first, then the three buffered locations in order.
    const locs = sock2.sent.filter((f): f is LocationFrame => f.type === 'location');
    expect(locs.map((l) => [l.lat, l.lng])).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
    expect(sock2.sentTypes.indexOf('join')).toBeLessThan(
      sock2.sentTypes.indexOf('location'),
    );
    expect(client.getBufferedCount()).toBe(0);
  });

  it('sends location immediately when connected and welcomed', () => {
    const { client } = build();
    client.joinGroup(GROUP);
    client.connect();
    const sock = FakeSocket.instances[0]!;
    sock.emitOpen();
    sock.emitMessage({ type: 'welcome', userId: 'u1', serverTime: 't' });

    client.sendLocation(loc(10, 20));
    const locs = sock.sent.filter((f) => f.type === 'location');
    expect(locs).toHaveLength(1);
    expect(client.getBufferedCount()).toBe(0);
  });

  it('stops reconnecting on a 4401 close and reports a permanent expired state', () => {
    const { client, timers, permanent } = build();
    client.connect();
    const sock = FakeSocket.instances[0]!;
    sock.emitOpen();

    sock.emitClose(AUTH_FAILED_CODE);

    expect(client.getState()).toBe('offline');
    expect(permanent.length).toBe(1);
    expect(permanent[0]).toMatch(/expired|log in/i);
    // No reconnect was scheduled.
    expect(timers.count).toBe(0);

    // Even a manual connect() stays blocked? connect() resets stopped, so a
    // deliberate re-login can reconnect. But no AUTOMATIC reconnect happened.
    expect(FakeSocket.instances.length).toBe(1);
  });

  it('reconnects on a non-4401 close (e.g. 1001 going away)', () => {
    const { client, timers } = build();
    client.connect();
    const sock = FakeSocket.instances[0]!;
    sock.emitOpen();
    sock.emitClose(1001);
    expect(timers.count).toBe(1);
    timers.runNext();
    expect(FakeSocket.instances.length).toBe(2);
  });

  it('treats a permanent error frame as a stop, even without a close', () => {
    const { client, permanent } = build();
    client.connect();
    const sock = FakeSocket.instances[0]!;
    sock.emitOpen();
    sock.emitMessage({
      type: 'error',
      code: 'auth_expired',
      severity: 'permanent',
      retryable: false,
      message: 'token expired',
    });
    expect(permanent.length).toBe(1);
    expect(client.getState()).toBe('offline');
  });

  it('emits parsed frames to onFrame', () => {
    const frames: string[] = [];
    const timers = makeTimers();
    const client = new ReconnectingClient({
      url: 'ws://test',
      token: 't',
      createSocket: (url) => new FakeSocket(url),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      now: () => 0,
      rand: () => 0,
      onFrame: (f) => frames.push(f.type),
    });
    client.connect();
    const sock = FakeSocket.instances[0]!;
    sock.emitOpen();
    sock.emitMessage({ type: 'welcome', userId: 'u1', serverTime: 't' });
    sock.emitMessage({
      type: 'presence',
      groupId: GROUP,
      members: [{ userId: 'u1', displayName: 'A', online: true }],
    });
    expect(frames).toEqual(['welcome', 'presence']);
  });

  it('goes stale when no frames arrive within the staleness window', () => {
    let clock = 0;
    const timers = makeTimers();
    const client = new ReconnectingClient({
      url: 'ws://test',
      token: 't',
      createSocket: (url) => new FakeSocket(url),
      setTimeoutFn: timers.setTimeoutFn,
      clearTimeoutFn: timers.clearTimeoutFn,
      now: () => clock,
      rand: () => 0,
    });
    client.connect();
    const sock = FakeSocket.instances[0]!;
    sock.emitOpen();
    expect(client.tickStaleness()).toBe('connected');
    clock = 999_999; // well past STALE_AFTER_MS
    expect(client.tickStaleness()).toBe('stale');
    // A fresh frame revives it.
    sock.emitMessage({ type: 'welcome', userId: 'u1', serverTime: 't' });
    expect(client.getState()).toBe('connected');
  });
});
