import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson, readJsonBody } from './respond.js';
import { createOrReuseUser } from '../db/users.js';
import { signSession } from '../auth/jwt.js';

export interface SessionDeps {
  createUser: (displayName: string) => Promise<{ id: string; displayName: string }>;
  signToken: (userId: string, displayName: string) => Promise<string>;
}

const defaultDeps: SessionDeps = { createUser: createOrReuseUser, signToken: signSession };

/**
 * POST /sessions: take a displayName, create/reuse a user, return a short-lived
 * JWT. Dependencies are injected so the handler is unit-testable without a DB.
 */
export function createSessionHandler(deps: SessionDeps = defaultDeps) {
  return async function handleCreateSession(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: 'invalid_or_large_body' });
    }

    const displayName =
      typeof body === 'object' && body !== null
        ? (body as Record<string, unknown>)['displayName']
        : undefined;

    if (typeof displayName !== 'string' || displayName.trim().length === 0 || displayName.length > 100) {
      return sendJson(res, 400, { error: 'displayName is required (1..100 chars)' });
    }

    const user = await deps.createUser(displayName.trim());
    const token = await deps.signToken(user.id, user.displayName);
    return sendJson(res, 200, { token, userId: user.id, displayName: user.displayName });
  };
}
