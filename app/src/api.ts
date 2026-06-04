// Tiny REST client. The only HTTP call the app makes is POST /sessions to trade
// a display name for a short-lived JWT (SPEC section 8); everything else is over
// the WebSocket.

export interface Session {
  token: string;
  userId: string;
  displayName: string;
}

/**
 * Create (or reuse) a user and get back a JWT. Throws a readable Error on a
 * non-2xx response or a network failure so the JoinScreen can surface it.
 */
export async function createSession(apiBase: string, displayName: string): Promise<Session> {
  let res: Response;
  try {
    res = await fetch(`${apiBase}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName }),
    });
  } catch (err) {
    // Network-level failure (server down, wrong LAN IP). This is the most common
    // first-run mistake, so the message points at the likely cause.
    throw new Error(
      `Could not reach the server at ${apiBase}. On a real device, set your LAN IP in app/src/config.ts. (${String(err)})`,
    );
  }

  if (!res.ok) {
    let detail = '';
    try {
      const body = (await res.json()) as { error?: string };
      detail = body?.error ? `: ${body.error}` : '';
    } catch {
      // body was not JSON; ignore
    }
    throw new Error(`Sign-in failed (${res.status})${detail}`);
  }

  return (await res.json()) as Session;
}
