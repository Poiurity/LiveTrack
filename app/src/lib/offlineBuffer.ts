// Bounded FIFO buffer for location updates produced while the socket is down or
// while the app is backgrounded. This is the "offline ping buffer" from the
// failure taxonomy (SPEC section 6): transient/partial network failures keep
// buffering instead of dropping data, and we reconcile (flush in order) once the
// socket is back. The cap keeps memory bounded; past the cap we drop the OLDEST
// item, because for live tracking the freshest positions matter most.
// Pure module: no react-native / expo imports.

export const DEFAULT_CAPACITY = 200;

export class OfflineBuffer<T> {
  private items: T[] = [];
  readonly capacity: number;

  constructor(capacity: number = DEFAULT_CAPACITY) {
    // A non-positive capacity would make the buffer useless; clamp to 1.
    this.capacity = capacity > 0 ? capacity : 1;
  }

  /** Append one item. When full, drop the oldest to make room (bounded memory). */
  push(item: T): void {
    if (this.items.length >= this.capacity) {
      this.items.shift();
    }
    this.items.push(item);
  }

  /** Return all buffered items in FIFO order and clear the buffer. */
  flush(): T[] {
    const out = this.items;
    this.items = [];
    return out;
  }

  /** Current number of buffered items. */
  get size(): number {
    return this.items.length;
  }
}
