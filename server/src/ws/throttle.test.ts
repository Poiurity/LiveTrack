import { describe, it, expect } from 'vitest';
import { Throttle } from './throttle.js';

describe('Throttle', () => {
  it('allows the first, drops within the interval, allows after', () => {
    const t = new Throttle(1000);
    expect(t.allow('u', 0)).toBe(true);
    expect(t.allow('u', 500)).toBe(false);
    expect(t.allow('u', 1000)).toBe(true);
    expect(t.allow('u', 1500)).toBe(false);
    expect(t.allow('u', 2000)).toBe(true);
  });

  it('tracks keys independently', () => {
    const t = new Throttle(1000);
    expect(t.allow('a', 0)).toBe(true);
    expect(t.allow('b', 0)).toBe(true);
    expect(t.allow('a', 100)).toBe(false);
  });

  it('fromRatePerSec maps rate to an interval', () => {
    const t = Throttle.fromRatePerSec(2); // 500 ms
    expect(t.allow('u', 0)).toBe(true);
    expect(t.allow('u', 400)).toBe(false);
    expect(t.allow('u', 500)).toBe(true);
  });

  it('forget resets a key', () => {
    const t = new Throttle(1000);
    expect(t.allow('u', 0)).toBe(true);
    t.forget('u');
    expect(t.allow('u', 1)).toBe(true);
  });
});
