// WebSocket close codes. 1000/1001 are standard. 4400-range are application
// protocol violations; 4401 is auth failure (Phase 3) so the client can tell
// "reconnect" from "stop reconnecting". See SPEC section 5.
export const CloseCode = {
  NORMAL: 1000,
  GOING_AWAY: 1001, // graceful server shutdown
  PROTOCOL_VIOLATION: 4400, // malformed / unknown / oversized frame
  AUTH_FAILED: 4401, // missing / invalid / expired token
} as const;

export type CloseCodeValue = (typeof CloseCode)[keyof typeof CloseCode];
