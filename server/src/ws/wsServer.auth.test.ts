import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { SignJWT } from 'jose';
import { attachWsServer, type WsServerHandle } from './wsServer.js';
import { makeAuthenticator, makeTokenVerifier } from '../auth/wsAuth.js';
import { signSession } from '../auth/jwt.js';
import { config } from '../config.js';
import { openClient } from '../test/wsClient.js';

let server: Server | null = null;
let handle: WsServerHandle | null = null;

async function boot(): Promise<number> {
  const httpServer = createServer();
  handle = attachWsServer(httpServer, {
    maxFrameBytes: 8192,
    maxBuffered: 1_000_000,
    heartbeatIntervalMs: 60_000,
    ratePerSec: 1,
    authenticate: makeAuthenticator(),
    verifyToken: makeTokenVerifier(),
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

async function expiredToken(): Promise<string> {
  const secret = new TextEncoder().encode(config.jwtSecret);
  return new SignJWT({ displayName: 'Old' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('user-x')
    .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
    .sign(secret);
}

function closeCode(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    ws.on('close', (code) => resolve(code));
    ws.on('error', () => {
      /* a rejected socket may also surface an error; the close carries the code */
    });
  });
}

describe('ws handshake auth', () => {
  it('rejects a connection with no token (close 4401)', async () => {
    const port = await boot();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    expect(await closeCode(ws)).toBe(4401);
  });

  it('accepts a valid token and welcomes the right user', async () => {
    const port = await boot();
    const token = await signSession('user-42', 'Zoe');
    const c = await openClient(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
    const welcome = await c.next((f) => f['type'] === 'welcome');
    expect(welcome['userId']).toBe('user-42');
    c.close();
  });

  it('rejects an expired token (close 4401)', async () => {
    const port = await boot();
    const token = await expiredToken();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
    expect(await closeCode(ws)).toBe(4401);
  });

  it('re-auth with an invalid token returns an auth_failed error', async () => {
    const port = await boot();
    const token = await signSession('user-7', 'Ann');
    const c = await openClient(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
    await c.next((f) => f['type'] === 'welcome');
    c.send({ type: 'auth', token: 'garbage' });
    const err = await c.next((f) => f['type'] === 'error');
    expect(err['code']).toBe('auth_failed');
    c.close();
  });
});
