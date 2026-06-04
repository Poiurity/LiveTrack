import { describe, it, expect } from 'vitest';
import { nextDelay, BASE_MS, FACTOR, CAP_MS } from './backoff.js';

describe('nextDelay', () => {
  it('with rand=()=>0 returns the floor (0) for every attempt', () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      expect(nextDelay(attempt, () => 0)).toBe(0);
    }
  });

  it('with rand=()=>1 returns the full exponential window before the cap', () => {
    // window = base * factor^attempt, floored, until it hits the cap.
    expect(nextDelay(0, () => 1)).toBe(BASE_MS); // 500
    expect(nextDelay(1, () => 1)).toBe(BASE_MS * FACTOR); // 1000
    expect(nextDelay(2, () => 1)).toBe(BASE_MS * FACTOR * FACTOR); // 2000
    expect(nextDelay(3, () => 1)).toBe(4000);
    expect(nextDelay(4, () => 1)).toBe(8000);
  });

  it('grows monotonically then caps at CAP_MS', () => {
    // 500,1000,2000,4000,8000,16000->capped 15000, then stays 15000.
    expect(nextDelay(5, () => 1)).toBe(CAP_MS); // 16000 would exceed, capped
    expect(nextDelay(6, () => 1)).toBe(CAP_MS);
    expect(nextDelay(50, () => 1)).toBe(CAP_MS);
  });

  it('never exceeds the cap for any attempt or jitter value', () => {
    for (let attempt = 0; attempt < 40; attempt++) {
      for (const r of [0, 0.25, 0.5, 0.9999, 1]) {
        const d = nextDelay(attempt, () => r);
        expect(d).toBeGreaterThanOrEqual(0);
        expect(d).toBeLessThanOrEqual(CAP_MS);
      }
    }
  });

  it('returns a value within [0, window] for mid-range jitter', () => {
    // attempt 2 window is 2000; rand 0.5 -> 1000.
    expect(nextDelay(2, () => 0.5)).toBe(1000);
  });

  it('treats negative attempts as the first attempt', () => {
    expect(nextDelay(-3, () => 1)).toBe(BASE_MS);
  });
});
