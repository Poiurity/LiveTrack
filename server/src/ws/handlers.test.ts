import { describe, it, expect } from 'vitest';
import { Registry } from './registry.js';
import { Throttle } from './throttle.js';
import { dispatch, handleJoin, handleLeave, handleLocation, type HandlerContext } from './handlers.js';
import { FakeWs, makeConnection } from '../test/fakeWs.js';

function setup() {
  const clock = { t: 0 };
  const registry = new Registry();
  const ctx: HandlerContext = {
    registry,
    throttle: new Throttle(1000),
    maxBuffered: 1_000_000,
    now: () => clock.t,
  };
  return { registry, ctx, clock };
}

const locCount = (c: ReturnType<typeof makeConnection>) =>
  (c.ws as FakeWs).framesOfType('location').length;

describe('handlers', () => {
  it('join broadcasts presence to the whole room', () => {
    const { registry, ctx } = setup();
    const a = makeConnection();
    const b = makeConnection();
    registry.add(a);
    registry.add(b);
    registry.join(b.id, 'g');
    handleJoin(ctx, a, { type: 'join', groupId: 'g' });
    expect((a.ws as FakeWs).framesOfType('presence')).toHaveLength(1);
    const bPresence = (b.ws as FakeWs).framesOfType('presence').at(-1);
    expect((bPresence?.['members'] as unknown[]).length).toBe(2);
  });

  it('location broadcasts to others but not the sender', async () => {
    const { registry, ctx } = setup();
    const a = makeConnection();
    const b = makeConnection();
    registry.add(a);
    registry.add(b);
    registry.join(a.id, 'g');
    registry.join(b.id, 'g');
    await handleLocation(ctx, a, { type: 'location', groupId: 'g', lat: 1, lng: 2 });
    expect(locCount(b)).toBe(1);
    expect(locCount(a)).toBe(0);
    const loc = (b.ws as FakeWs).framesOfType('location')[0];
    expect(loc?.['userId']).toBe(a.userId);
  });

  it('rejects location for a group the sender has not joined', async () => {
    const { registry, ctx } = setup();
    const a = makeConnection();
    registry.add(a);
    await handleLocation(ctx, a, { type: 'location', groupId: 'g', lat: 1, lng: 2 });
    expect((a.ws as FakeWs).lastFrame()).toMatchObject({ type: 'error', code: 'not_joined' });
  });

  it('throttles location to roughly one per interval', async () => {
    const { registry, ctx, clock } = setup();
    const a = makeConnection();
    const b = makeConnection();
    registry.add(a);
    registry.add(b);
    registry.join(a.id, 'g');
    registry.join(b.id, 'g');
    clock.t = 0;
    await handleLocation(ctx, a, { type: 'location', groupId: 'g', lat: 1, lng: 2 });
    clock.t = 500;
    await handleLocation(ctx, a, { type: 'location', groupId: 'g', lat: 1, lng: 2 });
    expect(locCount(b)).toBe(1); // second dropped
    clock.t = 1000;
    await handleLocation(ctx, a, { type: 'location', groupId: 'g', lat: 1, lng: 2 });
    expect(locCount(b)).toBe(2);
  });

  it('leave broadcasts presence to the remaining members', () => {
    const { registry, ctx } = setup();
    const a = makeConnection();
    const b = makeConnection();
    registry.add(a);
    registry.add(b);
    registry.join(a.id, 'g');
    registry.join(b.id, 'g');
    handleLeave(ctx, a, { type: 'leave', groupId: 'g' });
    const bPresence = (b.ws as FakeWs).framesOfType('presence').at(-1);
    expect((bPresence?.['members'] as unknown[]).length).toBe(1);
  });

  it('analytics without a handler returns not_implemented', async () => {
    const { registry, ctx } = setup();
    const a = makeConnection();
    registry.add(a);
    await dispatch(ctx, a, { type: 'analytics', groupId: 'g', window: '1h' });
    expect((a.ws as FakeWs).lastFrame()).toMatchObject({ type: 'error', code: 'not_implemented' });
  });
});
