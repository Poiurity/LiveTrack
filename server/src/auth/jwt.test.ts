import { describe, it, expect } from 'vitest';
import { SignJWT } from 'jose';
import { signSession, verifySession } from './jwt.js';
import { config } from '../config.js';

describe('jwt', () => {
  it('signs and verifies a session token', async () => {
    const token = await signSession('user-1', 'Alice');
    const result = await verifySession(token);
    expect(result).toEqual({ ok: true, claims: { userId: 'user-1', displayName: 'Alice' } });
  });

  it('rejects a garbage token as invalid', async () => {
    expect(await verifySession('not.a.jwt')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects an expired token with reason expired', async () => {
    const secret = new TextEncoder().encode(config.jwtSecret);
    const token = await new SignJWT({ displayName: 'Old' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('user-x')
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(secret);
    expect(await verifySession(token)).toEqual({ ok: false, reason: 'expired' });
  });
});
