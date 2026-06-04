import { describe, it, expect } from 'vitest';
import { runHeartbeatTick, type Pingable } from './heartbeat.js';

function fake(isAlive: boolean): Pingable & { ws: { pings: number; terminated: boolean } } {
  return {
    isAlive,
    ws: {
      pings: 0,
      terminated: false,
      ping(this: { pings: number }) {
        this.pings++;
      },
      terminate(this: { terminated: boolean }) {
        this.terminated = true;
      },
    },
  };
}

describe('runHeartbeatTick', () => {
  it('pings an alive socket and flips it to not-alive', () => {
    const c = fake(true);
    const res = runHeartbeatTick([c]);
    expect(res).toEqual({ pinged: 1, terminated: 0 });
    expect(c.ws.pings).toBe(1);
    expect(c.isAlive).toBe(false);
  });

  it('terminates a socket that did not pong', () => {
    const c = fake(false);
    const res = runHeartbeatTick([c]);
    expect(res).toEqual({ pinged: 0, terminated: 1 });
    expect(c.ws.terminated).toBe(true);
  });

  it('terminates after two ticks without a pong', () => {
    const c = fake(true);
    runHeartbeatTick([c]); // ping, isAlive -> false
    const res = runHeartbeatTick([c]); // not alive -> terminate
    expect(res.terminated).toBe(1);
    expect(c.ws.terminated).toBe(true);
  });
});
