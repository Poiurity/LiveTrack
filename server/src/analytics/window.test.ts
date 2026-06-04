import { describe, it, expect } from 'vitest';
import { windowToInterval } from './window.js';

describe('windowToInterval', () => {
  it('maps valid windows to Postgres intervals', () => {
    expect(windowToInterval('1h')).toBe('1 hours');
    expect(windowToInterval('15m')).toBe('15 minutes');
    expect(windowToInterval('24h')).toBe('24 hours');
    expect(windowToInterval('7d')).toBe('7 days');
  });

  it('rejects invalid or unsafe windows', () => {
    expect(windowToInterval('')).toBeNull();
    expect(windowToInterval('0h')).toBeNull();
    expect(windowToInterval('1w')).toBeNull();
    expect(windowToInterval('abc')).toBeNull();
    expect(windowToInterval('-5m')).toBeNull();
    expect(windowToInterval('1.5h')).toBeNull();
    expect(windowToInterval("1h; drop table users")).toBeNull();
  });
});
