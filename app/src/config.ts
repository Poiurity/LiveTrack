// Endpoints for the LiveTrack backend.
//
// IMPORTANT (device testing): "localhost" only works in a simulator running on
// the same machine as the server. On a REAL phone over Expo Go, localhost points
// at the phone itself, not your dev machine, so you MUST replace the host below
// with your dev machine's LAN IP (e.g. 192.168.1.42). Find it with:
//   macOS:  ipconfig getifaddr en0
//   Linux:  hostname -I
// Then set HOST to that IP. The server listens on port 8080 by default (see the
// server's .env / docker-compose). Keep API_BASE (http) and WS_BASE (ws) on the
// same host and port; the server serves both REST and the WebSocket upgrade.
//
// In production behind the nginx reverse proxy these become https:// and wss://.

const HOST = 'localhost';
const PORT = 8080;

export const API_BASE = `http://${HOST}:${PORT}`;
export const WS_BASE = `ws://${HOST}:${PORT}`;

// The seeded demo group (join code DEMO42). The JoinScreen defaults to this so
// the app connects to something on first run without any setup.
export const DEFAULT_GROUP_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
export const DEFAULT_JOIN_CODE = 'DEMO42';

// How often the map asks the server to recompute analytics, in milliseconds.
export const ANALYTICS_INTERVAL_MS = 10_000;
export const ANALYTICS_WINDOW = '1h';

// How often the UI re-checks connection staleness, in milliseconds.
export const STALENESS_TICK_MS = 4_000;
