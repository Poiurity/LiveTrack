import { SignJWT, jwtVerify, errors } from 'jose';
import { config } from '../config.js';

const secret = new TextEncoder().encode(config.jwtSecret);

export interface SessionClaims {
  userId: string;
  displayName: string;
}

export type VerifyResult =
  | { ok: true; claims: SessionClaims }
  | { ok: false; reason: 'expired' | 'invalid' };

/** Issue a short-lived HS256 session token (SPEC section 8). */
export async function signSession(userId: string, displayName: string): Promise<string> {
  return new SignJWT({ displayName })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(config.jwtTtl)
    .sign(secret);
}

/**
 * Verify a session token. The caller distinguishes `expired` (a permanent
 * failure on the client: trigger re-auth, do not silently retry) from `invalid`.
 */
export async function verifySession(token: string): Promise<VerifyResult> {
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    const userId = payload.sub;
    const displayName = payload['displayName'];
    if (typeof userId !== 'string' || typeof displayName !== 'string') {
      return { ok: false, reason: 'invalid' };
    }
    return { ok: true, claims: { userId, displayName } };
  } catch (err) {
    if (err instanceof errors.JWTExpired) return { ok: false, reason: 'expired' };
    return { ok: false, reason: 'invalid' };
  }
}
