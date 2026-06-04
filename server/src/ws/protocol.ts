import type { ClientFrame, LocationFrame } from './types.js';

export type ValidationCode =
  | 'too_large'
  | 'invalid_json'
  | 'not_object'
  | 'unknown_type'
  | 'missing_field'
  | 'out_of_range';

export interface ValidationError {
  code: ValidationCode;
  message: string;
}

export type ValidationResult =
  | { ok: true; frame: ClientFrame }
  | { ok: false; error: ValidationError };

const KNOWN_TYPES = new Set(['join', 'leave', 'location', 'analytics', 'auth']);

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function byteLength(raw: string | Buffer): number {
  return typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.length;
}

function fail(code: ValidationCode, message: string): { ok: false; error: ValidationError } {
  return { ok: false, error: { code, message } };
}

function requireGroupId(obj: Record<string, unknown>): string | null {
  const g = obj['groupId'];
  return typeof g === 'string' && g.length > 0 ? g : null;
}

// Returns the validated value, undefined if absent, or null if present-but-invalid.
function optionalNumber(value: unknown, min: number, max: number): number | undefined | null {
  if (value === undefined) return undefined;
  if (!isFiniteNumber(value) || value < min || value > max) return null;
  return value;
}

/**
 * Validate one inbound frame: size guard, JSON parse guard, known type, required
 * fields, and numeric ranges (SPEC section 4). Pure and synchronous so it is
 * trivially unit-testable.
 */
export function validateFrame(raw: string | Buffer, maxBytes: number): ValidationResult {
  if (byteLength(raw) > maxBytes) {
    return fail('too_large', `frame exceeds ${maxBytes} bytes`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    return fail('invalid_json', 'frame is not valid JSON');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return fail('not_object', 'frame must be a JSON object');
  }

  const obj = parsed as Record<string, unknown>;
  const type = obj['type'];
  if (typeof type !== 'string' || !KNOWN_TYPES.has(type)) {
    return fail('unknown_type', `unknown frame type: ${String(type)}`);
  }

  switch (type) {
    case 'join': {
      const groupId = requireGroupId(obj);
      if (!groupId) return fail('missing_field', 'groupId is required');
      return { ok: true, frame: { type: 'join', groupId } };
    }
    case 'leave': {
      const groupId = requireGroupId(obj);
      if (!groupId) return fail('missing_field', 'groupId is required');
      return { ok: true, frame: { type: 'leave', groupId } };
    }
    case 'analytics': {
      const groupId = requireGroupId(obj);
      if (!groupId) return fail('missing_field', 'groupId is required');
      const window = obj['window'];
      if (typeof window !== 'string' || window.length === 0) {
        return fail('missing_field', 'window is required');
      }
      return { ok: true, frame: { type: 'analytics', groupId, window } };
    }
    case 'auth': {
      const token = obj['token'];
      if (typeof token !== 'string' || token.length === 0) {
        return fail('missing_field', 'token is required');
      }
      return { ok: true, frame: { type: 'auth', token } };
    }
    case 'location': {
      const groupId = requireGroupId(obj);
      if (!groupId) return fail('missing_field', 'groupId is required');
      const lat = obj['lat'];
      const lng = obj['lng'];
      if (!isFiniteNumber(lat) || !isFiniteNumber(lng)) {
        return fail('missing_field', 'lat and lng are required numbers');
      }
      if (lat < -90 || lat > 90) return fail('out_of_range', 'lat must be within -90..90');
      if (lng < -180 || lng > 180) return fail('out_of_range', 'lng must be within -180..180');

      const accuracy = optionalNumber(obj['accuracy'], 0, 1_000_000);
      if (accuracy === null) return fail('out_of_range', 'accuracy must be >= 0');
      const speed = optionalNumber(obj['speed'], 0, 10_000);
      if (speed === null) return fail('out_of_range', 'speed must be within 0..10000');
      const heading = optionalNumber(obj['heading'], 0, 360);
      if (heading === null) return fail('out_of_range', 'heading must be within 0..360');
      const battery = optionalNumber(obj['battery'], 0, 100);
      if (battery === null) return fail('out_of_range', 'battery must be within 0..100');

      let ts: string | undefined;
      const rawTs = obj['ts'];
      if (rawTs !== undefined) {
        if (typeof rawTs !== 'string' || Number.isNaN(Date.parse(rawTs))) {
          return fail('out_of_range', 'ts must be an ISO 8601 string');
        }
        ts = rawTs;
      }

      const frame: LocationFrame = { type: 'location', groupId, lat, lng };
      if (accuracy !== undefined) frame.accuracy = accuracy;
      if (speed !== undefined) frame.speed = speed;
      if (heading !== undefined) frame.heading = heading;
      if (battery !== undefined) frame.battery = battery;
      if (ts !== undefined) frame.ts = ts;
      return { ok: true, frame };
    }
    default:
      return fail('unknown_type', `unhandled type: ${type}`);
  }
}
