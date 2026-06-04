import type { WsLike } from './types.js';

// A socket is "backed up" when the kernel/ws send buffer holds more than the
// threshold. For high-frequency location frames we skip a backed-up client this
// tick (coalesce to its next position) rather than queueing unboundedly.
export function isBackedUp(ws: WsLike, maxBufferedBytes: number): boolean {
  return ws.bufferedAmount > maxBufferedBytes;
}
