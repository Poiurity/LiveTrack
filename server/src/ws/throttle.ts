// Per-key rate limiter. We do not trust the client to limit its own send rate,
// so accepted `location` frames are throttled server-side (SPEC section 4).
export class Throttle {
  private readonly last = new Map<string, number>();

  constructor(private readonly minIntervalMs: number) {}

  /** Returns true if a frame for `key` is accepted at time `now`, else false (drop). */
  allow(key: string, now: number): boolean {
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < this.minIntervalMs) return false;
    this.last.set(key, now);
    return true;
  }

  /** Forget a key (e.g. on disconnect) so the map does not grow unbounded. */
  forget(key: string): void {
    this.last.delete(key);
  }

  static fromRatePerSec(ratePerSec: number): Throttle {
    const safeRate = ratePerSec > 0 ? ratePerSec : 1;
    return new Throttle(Math.floor(1000 / safeRate));
  }
}
