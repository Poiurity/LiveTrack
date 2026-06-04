import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createSessionHandler } from './sessions.js';
import { signSession, verifySession } from '../auth/jwt.js';

let server: Server | null = null;

// Inject a fake user creator so the handler is exercised without a database.
async function boot(): Promise<number> {
  const handler = createSessionHandler({
    createUser: async (displayName) => ({ id: `id-for-${displayName}`, displayName }),
    signToken: signSession,
  });
  const httpServer = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/sessions') {
      void handler(req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server = httpServer;
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  return (httpServer.address() as AddressInfo).port;
}

afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
  server = null;
});

describe('POST /sessions', () => {
  it('issues a verifiable token for a display name', async () => {
    const port = await boot();
    const res = await fetch(`http://127.0.0.1:${port}/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Zoe' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; userId: string; displayName: string };
    expect(body.userId).toBe('id-for-Zoe');
    expect(body.displayName).toBe('Zoe');
    expect(await verifySession(body.token)).toMatchObject({
      ok: true,
      claims: { userId: 'id-for-Zoe', displayName: 'Zoe' },
    });
  });

  it('rejects a missing display name with 400', async () => {
    const port = await boot();
    const res = await fetch(`http://127.0.0.1:${port}/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });
});
