import { describe, it, expect } from 'vitest';
import { retryOnceOnTransient } from './retry.js';

describe('retryOnceOnTransient', () => {
  it('retries once on a transient error, then succeeds', async () => {
    let calls = 0;
    const fn = async (): Promise<string> => {
      calls++;
      if (calls === 1) throw { code: '40001' };
      return 'ok';
    };
    expect(await retryOnceOnTransient(fn, 'persist')).toBe('ok');
    expect(calls).toBe(2);
  });

  it('does not retry a permanent error', async () => {
    let calls = 0;
    const fn = async (): Promise<string> => {
      calls++;
      throw { code: '23503' };
    };
    await expect(retryOnceOnTransient(fn, 'persist')).rejects.toBeTruthy();
    expect(calls).toBe(1);
  });

  it('retries at most once, then rethrows', async () => {
    let calls = 0;
    const fn = async (): Promise<string> => {
      calls++;
      throw { code: '40001' };
    };
    await expect(retryOnceOnTransient(fn)).rejects.toBeTruthy();
    expect(calls).toBe(2);
  });
});
