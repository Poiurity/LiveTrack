import { classifyDbError, type DbContext } from '../failures/index.js';

/**
 * Run a database operation, retrying exactly once when the failure classifies as
 * a transient server failure (pool busy, transient lock, connection blip, pool
 * timeout). Permanent and partial failures are rethrown without a blind retry.
 */
export async function retryOnceOnTransient<T>(
  fn: () => Promise<T>,
  context: DbContext = 'general',
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const failure = classifyDbError(err, context);
    if (failure.severity === 'transient' && failure.retryable) {
      return fn();
    }
    throw err;
  }
}
