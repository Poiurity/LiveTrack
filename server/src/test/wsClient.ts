import { WebSocket } from 'ws';

export type Frame = Record<string, unknown>;
type Matcher = (f: Frame) => boolean;

/**
 * Test WebSocket client that buffers frames from construction, so a frame the
 * server sends immediately on connect (welcome) is never missed by a later
 * `next()` call.
 */
export class TestClient {
  private readonly buffer: Frame[] = [];
  private readonly waiters: Array<{ match: Matcher; resolve: (f: Frame) => void }> = [];

  constructor(readonly ws: WebSocket) {
    ws.on('message', (data: unknown) => {
      const frame = JSON.parse(String(data)) as Frame;
      const idx = this.waiters.findIndex((w) => w.match(frame));
      if (idx >= 0) {
        const [w] = this.waiters.splice(idx, 1);
        w?.resolve(frame);
      } else {
        this.buffer.push(frame);
      }
    });
  }

  next(match: Matcher, timeoutMs = 2000): Promise<Frame> {
    const idx = this.buffer.findIndex(match);
    if (idx >= 0) {
      const [frame] = this.buffer.splice(idx, 1);
      return Promise.resolve(frame as Frame);
    }
    return new Promise<Frame>((resolve, reject) => {
      const waiter = { match, resolve };
      this.waiters.push(waiter);
      setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error('timed out waiting for frame'));
      }, timeoutMs);
    });
  }

  send(obj: unknown): void {
    this.ws.send(JSON.stringify(obj));
  }
  close(): void {
    this.ws.close();
  }
}

export function openClient(url: string): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const client = new TestClient(ws); // attach message listener before any I/O
    ws.on('open', () => resolve(client));
    ws.on('error', reject);
  });
}
