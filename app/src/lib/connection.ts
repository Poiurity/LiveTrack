// ReconnectingClient owns the whole WebSocket lifecycle and the client side of
// the failure taxonomy (SPEC section 6): reconnect with exponential backoff +
// full jitter, an offline ping buffer that flushes on reconnect, a connection
// state machine (connected | connecting | stale | offline), and the permanent
// stop on a 4401 auth-failed close.
//
// Pure module: it does NOT import react-native. Instead it takes a `createSocket`
// factory, so production code passes a real WebSocket and tests pass a fake.

import { nextDelay } from './backoff.js';
import { OfflineBuffer } from './offlineBuffer.js';
import {
  parseServerFrame,
  type ClientFrame,
  type LocationFrame,
  type ServerFrame,
} from './protocol.js';

// Minimal surface we need from a socket, compatible with the global WebSocket
// and with React Native's WebSocket. Event handlers are nullable properties
// (assigned, not addEventListener) so a hand-rolled fake is trivial.
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev?: unknown) => void) | null;
  onclose: ((ev?: { code?: number; reason?: string } | unknown) => void) | null;
  onmessage: ((ev: { data?: unknown } | unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
}

export type ConnectionState = 'connected' | 'connecting' | 'stale' | 'offline';

// 4401 = auth failed / token expired. Per the taxonomy this is a PERMANENT
// failure: we stop reconnecting and the user must re-authenticate. Mirrors the
// server's CloseCode.AUTH_FAILED.
export const AUTH_FAILED_CODE = 4401;

// If we go this long without any server frame while "connected", we downgrade
// to "stale" (the partial-failure indicator).
export const STALE_AFTER_MS = 12_000;

export interface ReconnectingClientOptions {
  // Base WS URL without the token query param, e.g. "ws://10.0.0.5:8080".
  url: string;
  token: string;
  createSocket: (url: string) => SocketLike;

  // Injected so tests can drive time deterministically. Default to the globals.
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  now?: () => number;
  rand?: () => number;

  // Observability callbacks. All optional so the class is easy to test.
  onState?: (state: ConnectionState) => void;
  onFrame?: (frame: ServerFrame) => void;
  // Fired on a permanent failure (4401). The UI surfaces "session expired".
  onPermanentFailure?: (reason: string) => void;
  // Bounded offline buffer capacity; defaults to OfflineBuffer's default (200).
  bufferCapacity?: number;
}

export class ReconnectingClient {
  private url: string;
  private token: string;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private readonly now: () => number;
  private readonly rand: () => number;
  private readonly onState?: (state: ConnectionState) => void;
  private readonly onFrame?: (frame: ServerFrame) => void;
  private readonly onPermanentFailure?: (reason: string) => void;

  private socket: SocketLike | null = null;
  private state: ConnectionState = 'offline';
  private attempt = 0;
  private reconnectTimer: unknown = null;
  private stopped = false; // set on permanent failure; blocks all reconnects

  // The single group this client streams to. Re-sent automatically after every
  // (re)connect so the server re-registers us in the room before we flush.
  private groupId: string | null = null;
  private welcomed = false; // becomes true after the server `welcome` frame

  private readonly buffer: OfflineBuffer<LocationFrame>;
  private lastFrameAt = 0; // timestamp of the last server frame (for staleness)

  constructor(opts: ReconnectingClientOptions) {
    this.url = opts.url;
    this.token = opts.token;
    this.createSocket = opts.createSocket;
    this.setTimeoutFn = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = opts.clearTimeoutFn ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.now = opts.now ?? (() => Date.now());
    this.rand = opts.rand ?? Math.random;
    this.onState = opts.onState;
    this.onFrame = opts.onFrame;
    this.onPermanentFailure = opts.onPermanentFailure;
    this.buffer = new OfflineBuffer<LocationFrame>(opts.bufferCapacity);
  }

  getState(): ConnectionState {
    return this.state;
  }

  /** Number of location frames currently buffered (offline). Useful for the UI. */
  getBufferedCount(): number {
    return this.buffer.size;
  }

  /** Open the socket and begin the connect/reconnect lifecycle. */
  connect(): void {
    this.stopped = false;
    this.openSocket();
  }

  /**
   * Set the group to stream to. If already connected and welcomed, join now;
   * otherwise the join is sent automatically after the next welcome.
   */
  joinGroup(groupId: string): void {
    this.groupId = groupId;
    if (this.socket && this.state === 'connected' && this.welcomed) {
      this.rawSend({ type: 'join', groupId });
    }
  }

  /** Leave the current group (best-effort) and forget it. */
  leaveGroup(): void {
    if (this.groupId && this.socket && this.state === 'connected') {
      this.rawSend({ type: 'leave', groupId: this.groupId });
    }
    this.groupId = null;
  }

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

  /**
   * Send a location update. When connected we send immediately; otherwise we
   * buffer it (bounded FIFO) and flush in order after the next reconnect +
   * welcome + re-join. This is the offline-buffer half of the taxonomy.
   */
  sendLocation(frame: LocationFrame): void {
    if (this.socket && this.state === 'connected' && this.welcomed) {
      this.rawSend(frame);
    } else {
      this.buffer.push(frame);
    }
  }

  /** Request analytics for the current group over a window like "1h". */
  requestAnalytics(window: string): void {
    if (this.groupId && this.socket && this.state === 'connected') {
      this.rawSend({ type: 'analytics', groupId: this.groupId, window });
    }
  }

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

  /** Permanently stop: close the socket and cancel any pending reconnect. */
  dispose(): void {
    this.stopped = true;
    this.cancelReconnect();
    if (this.socket) {
      try {
        this.socket.close(1000, 'client dispose');
      } catch {
        // ignore: socket may already be closed
      }
      this.detach(this.socket);
      this.socket = null;
    }
    this.setState('offline');
  }

  // ----- internals -----

  private openSocket(): void {
    if (this.stopped) return;
    this.cancelReconnect();
    this.welcomed = false;
    this.setState('connecting');

    const url = `${this.url}/?token=${encodeURIComponent(this.token)}`;
    let sock: SocketLike;
    try {
      sock = this.createSocket(url);
    } catch {
      // Construction itself failed (e.g. bad URL); treat as a transient drop.
      this.scheduleReconnect();
      return;
    }
    this.socket = sock;

    sock.onopen = () => {
      // TCP/WS is up, but we are not "ready" until the server welcomes us. We
      // still report connected so the UI shows progress; sends wait for welcome.
      this.attempt = 0;
      this.lastFrameAt = this.now();
      this.setState('connected');
    };

    sock.onmessage = (ev: { data?: unknown } | unknown) => {
      const data = (ev as { data?: unknown })?.data ?? ev;
      if (typeof data !== 'string') return;
      this.lastFrameAt = this.now();
      // Any inbound frame means the link is live again.
      if (this.state === 'stale') this.setState('connected');

      const frame = parseServerFrame(data);
      if (!frame) return;

      if (frame.type === 'welcome') {
        this.onWelcome();
      } else if (frame.type === 'error' && frame.severity === 'permanent') {
        // A permanent error frame (e.g. auth) should also stop us, even if the
        // socket has not closed yet.
        this.failPermanently(frame.message || frame.code);
        return;
      }

      this.onFrame?.(frame);
    };

    sock.onerror = () => {
      // Errors are followed by a close on every WS implementation we target, so
      // we let onclose drive reconnect and avoid double-scheduling here.
    };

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
  }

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

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = nextDelay(this.attempt, this.rand);
    this.attempt += 1;
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private failPermanently(reason: string): void {
    this.stopped = true;
    this.cancelReconnect();
    if (this.socket) {
      this.detach(this.socket);
      try {
        this.socket.close(1000, 'permanent failure');
      } catch {
        // ignore
      }
      this.socket = null;
    }
    this.welcomed = false;
    this.setState('offline');
    this.onPermanentFailure?.(reason);
  }

  private rawSend(frame: ClientFrame): void {
    if (!this.socket) return;
    try {
      this.socket.send(JSON.stringify(frame));
    } catch {
      // A send can throw if the socket closed between our state check and here.
      // Buffer location frames so they are not lost; other frames are
      // idempotent on reconnect (join is re-sent, auth uses the latest token).
      if (frame.type === 'location') this.buffer.push(frame);
    }
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.onState?.(state);
  }

  // Null out handlers so a stale socket can never call back into us after we
  // have moved on to a new one.
  private detach(sock: SocketLike): void {
    sock.onopen = null;
    sock.onclose = null;
    sock.onmessage = null;
    sock.onerror = null;
  }
}
