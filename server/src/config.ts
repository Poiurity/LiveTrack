import 'dotenv/config';

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env var ${name} must be a number, got: ${v}`);
  return n;
}

export interface Config {
  databaseUrl: string;
  testDatabaseUrl: string | undefined;
  jwtSecret: string;
  jwtTtl: string;
  port: number;
  heartbeatIntervalMs: number;
  rateLimitPerSec: number;
  maxFrameBytes: number;
}

// Defaults keep the module import-safe for pure-unit tests that never touch the
// database. Real deployments set everything via env (see .env.example).
export const config: Config = {
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgres://livetrack:livetrack@localhost:5432/livetrack',
  testDatabaseUrl: process.env.TEST_DATABASE_URL || undefined,
  jwtSecret: process.env.JWT_SECRET ?? 'dev-secret-change-me',
  jwtTtl: process.env.JWT_TTL ?? '12h',
  port: num('PORT', 8080),
  heartbeatIntervalMs: num('HEARTBEAT_INTERVAL_MS', 30000),
  rateLimitPerSec: num('RATE_LIMIT_PER_SEC', 1),
  maxFrameBytes: num('MAX_FRAME_BYTES', 8192),
};
