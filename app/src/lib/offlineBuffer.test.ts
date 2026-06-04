import { describe, it, expect } from 'vitest';
import { OfflineBuffer, DEFAULT_CAPACITY } from './offlineBuffer.js';

describe('OfflineBuffer', () => {
  it('push/flush preserves FIFO order', () => {
    const b = new OfflineBuffer<number>();
    b.push(1);
    b.push(2);
    b.push(3);
    expect(b.flush()).toEqual([1, 2, 3]);
  });

  it('flush clears the buffer', () => {
    const b = new OfflineBuffer<string>();
    b.push('a');
    expect(b.size).toBe(1);
    expect(b.flush()).toEqual(['a']);
    expect(b.size).toBe(0);
    expect(b.flush()).toEqual([]);
  });

  it('tracks size as items are pushed', () => {
    const b = new OfflineBuffer<number>();
    expect(b.size).toBe(0);
    b.push(10);
    b.push(20);
    expect(b.size).toBe(2);
  });

  it('drops the oldest item when capacity is exceeded', () => {
    const b = new OfflineBuffer<number>(3);
    b.push(1);
    b.push(2);
    b.push(3);
    b.push(4); // evicts 1 (oldest)
    b.push(5); // evicts 2
    expect(b.size).toBe(3);
    expect(b.flush()).toEqual([3, 4, 5]);
  });

  it('defaults to DEFAULT_CAPACITY and never exceeds it', () => {
    const b = new OfflineBuffer<number>();
    expect(b.capacity).toBe(DEFAULT_CAPACITY);
    for (let i = 0; i < DEFAULT_CAPACITY + 50; i++) b.push(i);
    expect(b.size).toBe(DEFAULT_CAPACITY);
    const out = b.flush();
    // Oldest 50 dropped; the newest item is the last pushed.
    expect(out[0]).toBe(50);
    expect(out[out.length - 1]).toBe(DEFAULT_CAPACITY + 49);
  });

  it('clamps a non-positive capacity to 1', () => {
    const b = new OfflineBuffer<number>(0);
    expect(b.capacity).toBe(1);
    b.push(1);
    b.push(2);
    expect(b.flush()).toEqual([2]);
  });
});
