import { describe, it, expect } from 'vitest';
import { Registry } from './registry.js';
import { FakeWs, makeConnection } from '../test/fakeWs.js';
import type { ServerFrame } from './types.js';

const PRESENCE: ServerFrame = { type: 'presence', groupId: 'g', members: [] };

describe('Registry', () => {
  it('join adds to a room and is idempotent', () => {
    const r = new Registry();
    const a = makeConnection();
    r.add(a);
    expect(r.join(a.id, 'g')).toBe(true);
    expect(r.join(a.id, 'g')).toBe(false);
    expect(r.roomSize('g')).toBe(1);
    expect(a.groups.has('g')).toBe(true);
  });

  it('leave removes from a room and reports membership', () => {
    const r = new Registry();
    const a = makeConnection();
    r.add(a);
    r.join(a.id, 'g');
    expect(r.leave(a.id, 'g')).toBe(true);
    expect(r.leave(a.id, 'g')).toBe(false);
    expect(r.roomSize('g')).toBe(0);
  });

  it('broadcast reaches members, can exclude the sender, and counts sends', () => {
    const r = new Registry();
    const a = makeConnection();
    const b = makeConnection();
    r.add(a);
    r.add(b);
    r.join(a.id, 'g');
    r.join(b.id, 'g');
    const res = r.broadcast('g', PRESENCE, { exceptConnectionId: a.id });
    expect(res.sent).toBe(1);
    expect((b.ws as FakeWs).frames().length).toBe(1);
    expect((a.ws as FakeWs).frames().length).toBe(0);
  });

  it('skips a backed-up client when backpressure is respected', () => {
    const r = new Registry();
    const a = makeConnection();
    r.add(a);
    r.join(a.id, 'g');
    (a.ws as FakeWs).bufferedAmount = 100;
    const res = r.broadcast('g', PRESENCE, { respectBackpressure: true, maxBuffered: 50 });
    expect(res).toEqual({ sent: 0, skipped: 1 });
  });

  it('skips a non-open socket', () => {
    const r = new Registry();
    const a = makeConnection();
    r.add(a);
    r.join(a.id, 'g');
    (a.ws as FakeWs).readyState = 3; // CLOSED
    const res = r.broadcast('g', PRESENCE);
    expect(res).toEqual({ sent: 0, skipped: 1 });
  });

  it('remove cleans the connection out of every room', () => {
    const r = new Registry();
    const a = makeConnection();
    r.add(a);
    r.join(a.id, 'g1');
    r.join(a.id, 'g2');
    const groups = r.remove(a.id).sort();
    expect(groups).toEqual(['g1', 'g2']);
    expect(r.roomSize('g1')).toBe(0);
    expect(r.roomSize('g2')).toBe(0);
    expect(r.get(a.id)).toBeUndefined();
  });

  it('presence has one entry per distinct user, all online', () => {
    const r = new Registry();
    const a1 = makeConnection({ userId: 'u1', displayName: 'Alice' });
    const a2 = makeConnection({ userId: 'u1', displayName: 'Alice' }); // same user, 2 sockets
    const b = makeConnection({ userId: 'u2', displayName: 'Bob' });
    [a1, a2, b].forEach((c) => {
      r.add(c);
      r.join(c.id, 'g');
    });
    const presence = r.presenceFor('g');
    expect(presence).toHaveLength(2);
    expect(presence.every((m) => m.online)).toBe(true);
    expect(presence.map((m) => m.userId).sort()).toEqual(['u1', 'u2']);
  });
});
