import type { ErrorFrame } from '../ws/types.js';

export type Layer = 'network' | 'server' | 'client';
export type Severity = 'transient' | 'permanent' | 'partial';

export interface Failure {
  layer: Layer;
  severity: Severity;
  code: string;
  retryable: boolean;
  message: string;
}

interface CatalogEntry {
  layer: Layer;
  severity: Severity;
  retryable: boolean;
}

// One representative code per cell of the SPEC section 6 taxonomy (3 layers x 3
// severities), plus a couple of server specifics the code paths raise. Severity
// drives the strategy: transient = retry with backoff, permanent = surface and
// stop, partial = degrade and reconcile later.
const CATALOG: Record<string, CatalogEntry> = {
  // network
  socket_drop: { layer: 'network', severity: 'transient', retryable: true },
  dns_failure: { layer: 'network', severity: 'permanent', retryable: false },
  high_latency: { layer: 'network', severity: 'partial', retryable: true },
  // server
  db_unavailable: { layer: 'server', severity: 'transient', retryable: true },
  bad_request: { layer: 'server', severity: 'permanent', retryable: false },
  analytics_failed: { layer: 'server', severity: 'partial', retryable: true },
  // client
  gps_unavailable: { layer: 'client', severity: 'transient', retryable: true },
  permission_denied: { layer: 'client', severity: 'permanent', retryable: false },
  app_backgrounded: { layer: 'client', severity: 'partial', retryable: true },
  // server specifics raised by the code paths
  auth_failed: { layer: 'server', severity: 'permanent', retryable: false },
  db_error: { layer: 'server', severity: 'permanent', retryable: false },
};

export function classify(code: string, message?: string): Failure {
  const entry = CATALOG[code];
  if (!entry) {
    return {
      layer: 'server',
      severity: 'permanent',
      code: 'unknown',
      retryable: false,
      message: message ?? 'unknown failure',
    };
  }
  return {
    layer: entry.layer,
    severity: entry.severity,
    code,
    retryable: entry.retryable,
    message: message ?? code,
  };
}

export function errorFrameFromFailure(failure: Failure): ErrorFrame {
  return {
    type: 'error',
    code: failure.code,
    severity: failure.severity,
    retryable: failure.retryable,
    message: failure.message,
  };
}

// Any protocol validation problem is a permanent bad request. The specific code
// (invalid_json, out_of_range, ...) is kept on the frame for the client.
export function classifyValidation(code: string, message: string): Failure {
  return { layer: 'server', severity: 'permanent', code, retryable: false, message };
}

// Postgres SQLSTATEs and node socket errnos worth exactly one retry.
const TRANSIENT_DB = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '55P03', // lock_not_available
  '57P03', // cannot_connect_now
  '53300', // too_many_connections
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
]);

export type DbContext = 'persist' | 'analytics' | 'general';

/**
 * Classify a database error. Connection/lock/serialization blips and pool
 * timeouts are transient (retry once). A non-transient failure during analytics
 * is partial (isolate that group's recompute, keep serving others); otherwise it
 * is a permanent db_error.
 */
export function classifyDbError(err: unknown, context: DbContext = 'general'): Failure {
  const rawCode = (err as { code?: unknown } | null)?.code;
  const code = typeof rawCode === 'string' ? rawCode : undefined;
  const rawMessage = (err as { message?: unknown } | null)?.message;
  const text = typeof rawMessage === 'string' ? rawMessage : '';

  const transient = (code !== undefined && TRANSIENT_DB.has(code)) || /timeout/i.test(text);
  if (transient) {
    return classify('db_unavailable', `database transient error${code ? ` (${code})` : ''}`);
  }
  if (context === 'analytics') {
    return classify('analytics_failed', 'analytics computation failed');
  }
  return classify('db_error', `database error${code ? ` (${code})` : ''}`);
}
