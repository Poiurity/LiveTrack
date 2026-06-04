import { describe, it, expect } from 'vitest';
import { config } from './config.js';

// Phase 0 smoke test: the config module loads with safe defaults and does not
// throw at import time (pure-unit tests must not require a database).
describe('config', () => {
  it('loads numeric defaults', () => {
    expect(config.port).toBeGreaterThan(0);
    expect(config.rateLimitPerSec).toBeGreaterThan(0);
    expect(config.maxFrameBytes).toBeGreaterThan(0);
    expect(config.heartbeatIntervalMs).toBeGreaterThan(0);
  });

  it('exposes a database url string', () => {
    expect(typeof config.databaseUrl).toBe('string');
    expect(config.databaseUrl.length).toBeGreaterThan(0);
  });
});
