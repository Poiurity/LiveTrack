import { describe, it, expect } from 'vitest';
import { validateFrame } from './protocol.js';

const MAX = 8192;
const v = (o: unknown) => validateFrame(JSON.stringify(o), MAX);

describe('validateFrame', () => {
  it('accepts a valid join', () => {
    expect(v({ type: 'join', groupId: 'g' }).ok).toBe(true);
  });

  it('accepts a valid location with optional fields', () => {
    const r = v({
      type: 'location',
      groupId: 'g',
      lat: 37.5,
      lng: 127.0,
      speed: 1.2,
      heading: 90,
      accuracy: 5,
      battery: 80,
      ts: '2026-01-01T00:00:00.000Z',
    });
    expect(r.ok).toBe(true);
  });

  it('rejects invalid JSON', () => {
    expect(validateFrame('{ not json', MAX)).toMatchObject({
      ok: false,
      error: { code: 'invalid_json' },
    });
  });

  it('rejects a non-object frame', () => {
    expect(validateFrame('123', MAX)).toMatchObject({ ok: false, error: { code: 'not_object' } });
  });

  it('rejects oversized frames', () => {
    const big = JSON.stringify({ type: 'join', groupId: 'x'.repeat(100) });
    expect(validateFrame(big, 20)).toMatchObject({ ok: false, error: { code: 'too_large' } });
  });

  it('rejects an unknown type', () => {
    expect(v({ type: 'nope', groupId: 'g' })).toMatchObject({
      ok: false,
      error: { code: 'unknown_type' },
    });
  });

  it('requires groupId', () => {
    expect(v({ type: 'join' })).toMatchObject({ ok: false, error: { code: 'missing_field' } });
  });

  it('requires lat/lng for location', () => {
    expect(v({ type: 'location', groupId: 'g' })).toMatchObject({
      ok: false,
      error: { code: 'missing_field' },
    });
  });

  it('rejects out-of-range lat and lng', () => {
    expect(v({ type: 'location', groupId: 'g', lat: 200, lng: 0 })).toMatchObject({
      ok: false,
      error: { code: 'out_of_range' },
    });
    expect(v({ type: 'location', groupId: 'g', lat: 0, lng: 999 })).toMatchObject({
      ok: false,
      error: { code: 'out_of_range' },
    });
  });

  it('rejects an out-of-range optional field', () => {
    expect(v({ type: 'location', groupId: 'g', lat: 0, lng: 0, heading: 400 })).toMatchObject({
      ok: false,
      error: { code: 'out_of_range' },
    });
  });

  it('rejects a malformed ts', () => {
    expect(v({ type: 'location', groupId: 'g', lat: 0, lng: 0, ts: 'not-a-date' })).toMatchObject({
      ok: false,
      error: { code: 'out_of_range' },
    });
  });

  it('requires window for analytics', () => {
    expect(v({ type: 'analytics', groupId: 'g' })).toMatchObject({
      ok: false,
      error: { code: 'missing_field' },
    });
  });
});
