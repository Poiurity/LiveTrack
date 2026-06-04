import { describe, it, expect } from 'vitest';
import { classify, classifyValidation, classifyDbError, errorFrameFromFailure } from './index.js';

describe('failure classifier', () => {
  // One case per cell of the SPEC section 6 taxonomy (3 layers x 3 severities).
  const cells: Array<[string, string, string]> = [
    ['socket_drop', 'network', 'transient'],
    ['dns_failure', 'network', 'permanent'],
    ['high_latency', 'network', 'partial'],
    ['db_unavailable', 'server', 'transient'],
    ['bad_request', 'server', 'permanent'],
    ['analytics_failed', 'server', 'partial'],
    ['gps_unavailable', 'client', 'transient'],
    ['permission_denied', 'client', 'permanent'],
    ['app_backgrounded', 'client', 'partial'],
  ];

  it.each(cells)('classifies %s as %s/%s', (code, layer, severity) => {
    const f = classify(code);
    expect(f.layer).toBe(layer);
    expect(f.severity).toBe(severity);
    expect(f.retryable).toBe(severity !== 'permanent');
  });

  it('falls back to a permanent server failure for an unknown code', () => {
    expect(classify('???')).toMatchObject({ layer: 'server', severity: 'permanent', code: 'unknown' });
  });

  it('maps a protocol validation problem to a permanent bad request', () => {
    expect(classifyValidation('out_of_range', 'lat out of range')).toMatchObject({
      layer: 'server',
      severity: 'permanent',
      code: 'out_of_range',
      retryable: false,
    });
  });

  it('classifies a transient pg error (serialization_failure) as retryable', () => {
    expect(classifyDbError({ code: '40001' }, 'persist')).toMatchObject({
      severity: 'transient',
      retryable: true,
      code: 'db_unavailable',
    });
  });

  it('classifies a pool connection timeout as transient', () => {
    expect(classifyDbError(new Error('timeout exceeded when trying to connect')).severity).toBe(
      'transient',
    );
  });

  it('isolates a non-transient analytics failure as partial', () => {
    expect(classifyDbError(new Error('boom'), 'analytics')).toMatchObject({
      severity: 'partial',
      code: 'analytics_failed',
    });
  });

  it('classifies a constraint violation as a permanent db error', () => {
    expect(classifyDbError({ code: '23503' }, 'persist')).toMatchObject({
      severity: 'permanent',
      code: 'db_error',
    });
  });

  it('builds an error frame carrying severity and retryable', () => {
    expect(errorFrameFromFailure(classify('analytics_failed', 'nope'))).toEqual({
      type: 'error',
      code: 'analytics_failed',
      severity: 'partial',
      retryable: true,
      message: 'nope',
    });
  });
});
