// Thin wrapper around expo-location for foreground GPS streaming. This is the
// client side of the "client" layer in the failure taxonomy (SPEC section 6):
//  - permission DENIED is a PERMANENT failure: we cannot proceed, surface a prompt.
//  - GPS momentarily unavailable is TRANSIENT: watchPositionAsync simply keeps
//    the last fix and resumes; we do not treat a gap as fatal.
//
// We do not buffer here. The caller pipes each fix into the connection's
// sendLocation(), and the connection's OfflineBuffer handles the
// backgrounded/offline buffering and reconcile-on-reconnect.

import * as Location from 'expo-location';
import type { LocationFrame } from './lib/protocol';

export type LocationFix = Omit<LocationFrame, 'type' | 'groupId'>;

export interface LocationWatcher {
  stop: () => void;
}

export class LocationPermissionDeniedError extends Error {
  constructor() {
    super('Location permission denied');
    this.name = 'LocationPermissionDeniedError';
  }
}

/**
 * Ask for foreground location permission. Throws LocationPermissionDeniedError
 * (a permanent failure) if the user declines, so the UI can show a prompt
 * instead of silently doing nothing.
 */
export async function ensurePermission(): Promise<void> {
  const { status } = await Location.requestForegroundPermissionsAsync();
  if (status !== 'granted') {
    throw new LocationPermissionDeniedError();
  }
}

/**
 * Start streaming foreground location. Calls `onFix` for each position with the
 * fields the server's `location` frame expects. Returns a handle whose stop()
 * tears down the native subscription.
 *
 * Must be called after ensurePermission() has resolved.
 */
export async function startWatching(onFix: (fix: LocationFix) => void): Promise<LocationWatcher> {
  const subscription = await Location.watchPositionAsync(
    {
      accuracy: Location.Accuracy.High,
      // Send a fix roughly once a second; the server throttles to ~1/s anyway,
      // so going faster just wastes battery and bandwidth.
      timeInterval: 1_000,
      distanceInterval: 1, // ...or whenever we move at least a metre
    },
    (pos) => {
      const c = pos.coords;
      const fix: LocationFix = {
        lat: c.latitude,
        lng: c.longitude,
        // Stamp capture time so buffered fixes carry their real sample moment,
        // not the (later) flush moment.
        ts: new Date(pos.timestamp).toISOString(),
      };
      // expo-location may report null for these; only include real numbers so we
      // never send NaN/null (the server validates numeric ranges).
      if (typeof c.accuracy === 'number') fix.accuracy = Math.max(0, c.accuracy);
      if (typeof c.speed === 'number' && c.speed >= 0) fix.speed = c.speed;
      if (typeof c.heading === 'number' && c.heading >= 0) fix.heading = c.heading;
      onFix(fix);
    },
  );

  return { stop: () => subscription.remove() };
}
