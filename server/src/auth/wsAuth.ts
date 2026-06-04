import type { IncomingMessage } from 'node:http';
import { verifySession } from './jwt.js';
import type { Identity } from '../ws/types.js';

/** Read the token from `?token=` (preferred) or the Sec-WebSocket-Protocol header. */
export function tokenFromRequest(req: IncomingMessage): string | null {
  try {
    const url = new URL(req.url ?? '', 'http://localhost');
    const q = url.searchParams.get('token');
    if (q) return q;
  } catch {
    /* fall through to header */
  }
  const proto = req.headers['sec-websocket-protocol'];
  if (typeof proto === 'string' && proto.trim().length > 0) {
    return proto.split(',')[0]?.trim() ?? null;
  }
  return null;
}

type Verifier = typeof verifySession;

/** Authenticate a WS upgrade request from its token. Returns null if absent/invalid/expired. */
export function makeAuthenticator(verify: Verifier = verifySession) {
  return async (req: IncomingMessage): Promise<Identity | null> => {
    const token = tokenFromRequest(req);
    if (!token) return null;
    const result = await verify(token);
    return result.ok
      ? { userId: result.claims.userId, displayName: result.claims.displayName }
      : null;
  };
}

/** Verify a token supplied mid-connection for the re-auth path. */
export function makeTokenVerifier(verify: Verifier = verifySession) {
  return async (token: string): Promise<Identity | null> => {
    const result = await verify(token);
    return result.ok
      ? { userId: result.claims.userId, displayName: result.claims.displayName }
      : null;
  };
}
