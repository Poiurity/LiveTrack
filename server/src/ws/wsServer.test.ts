import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { attachWsServer, type WsServerHandle } from './wsServer.js';
import { openClient } from '../test/wsClient.js';

let server: Server | null = null;
let handle: WsServerHandle | null = null;

// No `authenticate` option -> anonymous identities, so these tests focus on the
// room/protocol behaviour (auth is covered in wsServer.auth.test.ts).
async function boot(): Promise<number> {
  const httpServer = createServer();
  handle = attachWsServer(httpServer, {
    maxFrameBytes: 8192,
    maxBuffered: 1_000_000,
    heartbeatIntervalMs: 60_000,
    ratePerSec: 1,
  });
  server = httpServer;
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  return (httpServer.address() as AddressInfo).port;
}

afterEach(async () => {
  handle?.close();
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
  server = null;
  handle = null;
});

const url = (port: number): string => `ws://127.0.0.1:${port}`;

describe('attachWsServer (integration)', () => {
  it('sends a welcome frame on connect', async () => {
    const port = await boot();
    const a = await openClient(url(port));
    const welcome = await a.next((f) => f['type'] === 'welcome');
    expect(typeof welcome['userId']).toBe('string');
    a.close();
  });

  it('broadcasts a location to other members only', async () => {
    const port = await boot();
    const a = await openClient(url(port));
    const b = await openClient(url(port));
    await a.next((f) => f['type'] === 'welcome');
    await b.next((f) => f['type'] === 'welcome');
    a.send({ type: 'join', groupId: 'g' });
    b.send({ type: 'join', groupId: 'g' });
    await b.next((f) => f['type'] === 'presence' && (f['members'] as unknown[]).length === 2);

    a.send({ type: 'location', groupId: 'g', lat: 37.5, lng: 127 });
    const loc = await b.next((f) => f['type'] === 'location');
    expect(loc['lat']).toBe(37.5);
    expect(loc['userId']).toBeTypeOf('string');
    a.close();
    b.close();
  });

  it('rejects an invalid frame with an error and close code 4400', async () => {
    const port = await boot();
    const a = await openClient(url(port));
    await a.next((f) => f['type'] === 'welcome');
    const closeP = new Promise<number>((resolve) => a.ws.on('close', (code) => resolve(code)));
    (a.ws as WebSocket).send('{ not json');
    const err = await a.next((f) => f['type'] === 'error');
    expect(err['code']).toBe('invalid_json');
    expect(err['severity']).toBe('permanent');
    expect(err['retryable']).toBe(false);
    expect(await closeP).toBe(4400);
  });
});
