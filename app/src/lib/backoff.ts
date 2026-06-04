// Exponential backoff with full jitter for WebSocket reconnects. This is the
// client side of the "transient network failure" strategy in the failure
// taxonomy (SPEC section 6): a dropped socket reconnects with a growing,
// jittered delay so a fleet of clients does not stampede the server after an
// outage. Pure module: no react-native / expo imports so it is unit-testable.

// Base delay for the first retry, in milliseconds.
export const BASE_MS = 500;
// Each successive attempt multiplies the window by this factor.
export const FACTOR = 2;
// Hard ceiling so the delay never grows without bound.
export const CAP_MS = 15_000;

/**
 * Delay before retry `attempt` (0-based: attempt 0 is the first reconnect).
 *
 * We use "full jitter": compute the exponential window for this attempt,
 * cap it, then pick a uniformly random delay in [0, window]. Full jitter
 * (rather than equal jitter) gives the widest spread and the best protection
 * against synchronized reconnect storms.
 *
 * `rand` is injectable so tests can pin it: rand=()=>0 yields 0 (the floor),
 * rand=()=>1 yields the full capped window for that attempt.
 */
export function nextDelay(attempt: number, rand: () => number = Math.random): number {
  // Guard against negative inputs; treat them as the first attempt.
  const safeAttempt = attempt < 0 ? 0 : attempt;
  const window = Math.min(CAP_MS, BASE_MS * Math.pow(FACTOR, safeAttempt));
  return Math.floor(rand() * window);
}
