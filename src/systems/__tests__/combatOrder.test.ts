import { describe, expect, it } from 'vitest';
import { EventQueue, forkCast, type CastIdentity } from '../EventQueue';
import { elementalState, resolveElementHit, tickElectroCharged } from '../ElementalSystem';

const origin: CastIdentity = {
  rootCastId: 'root', castId: 'cast', casterId: 'attacker', sourceId: 'shot', ownerId: 'mage',
  depth: 4, originFlags: { isEcho: true, duoMask: 4 }, chainId: 'chain', segmentId: 'segment',
};
const collision = { ...origin, dueTick: 0, phase: 'collision' as const, targetId: 'victim', payload: 0 };

describe('ordered settlement callbacks', () => {
  it.each(['collision', 'attack'] as const)('rejects runaway %s submissions and preserves mandatory work', phase => {
    const queue = new EventQueue<number>();
    queue.openRoot('root');
    queue.enqueue(collision, 'settlement');
    queue.enqueue({ ...collision, phase: 'reaction', payload: 90 }, 'settlement');
    queue.release('root');
    const observed: number[] = [];
    queue.step(event => {
      observed.push(event.payload);
      if (event.phase !== 'collision') return;
      if (observed.length < 20_000) queue.enqueue({ ...event, phase, payload: event.payload + 1 }, 'settlement');
      if (event.payload === 1) queue.enqueue({ ...event, phase: 'death', payload: 91 }, 'settlement');
    });
    expect(observed).toEqual([0, 1, 90, 91]);
    expect(queue.rejected.samePhase).toBe(1);
    expect(queue.tick).toBe(1);
    expect(queue.activeRoots).toBe(0);
  });

  it('bounds same-phase bursts per tick and does not strand damage or deaths behind the guard', () => {
    const queue = new EventQueue<number>();
    queue.openRoot('root');
    for (const dueTick of [0, 1]) {
      queue.enqueue({ ...collision, dueTick });
      const observed: number[] = [];
      queue.step(event => {
        observed.push(event.payload);
        if (event.payload !== 0) return;
        for (let n = 1; n <= 1200; n++) queue.enqueue({ ...event, payload: n }, 'settlement');
        expect(queue.enqueue({ ...event, phase: 'death', payload: 2000 }, 'settlement')).toBe(true);
      });
      expect(observed).toEqual([...Array.from({ length: 1025 }, (_, i) => i), 2000]);
      expect(queue.rejected.samePhase).toBe(176 * (dueTick + 1));
    }
  });

  it.each(['own callback','other root callback'])('preserves a second root’s lethal impact from its %s', source => {
    const queue = new EventQueue<number>();
    const second = { ...collision, rootCastId:'b', targetId:'target-b' };
    queue.openRoot('a');
    queue.openRoot('b');
    queue.enqueue({ ...collision, rootCastId:'a', targetId:'target-a' });
    queue.release('a');
    if (source === 'own callback') queue.enqueue(second);
    const deaths: (string | null)[] = [];
    let hp = 1;
    queue.step(event => {
      if (event.rootCastId === 'a') {
        if (event.payload === 0) {
          for (let n = 1; n <= 1024; n++) queue.enqueue({ ...event, payload: n }, 'settlement');
          expect(queue.enqueue({ ...event, payload: 1 }, 'settlement')).toBe(false);
        } else if (event.payload === 1024 && source === 'other root callback') {
          expect(queue.enqueue({ ...second, payload: 1 }, 'settlement')).toBe(true);
        }
      } else if (event.phase === 'death') {
        deaths.push(event.targetId);
      } else if (event.payload === 0) {
        expect(queue.enqueue({ ...event, payload: 1 }, 'settlement')).toBe(true);
      } else {
        hp -= event.payload;
        if (hp <= 0) queue.enqueue({ ...event, phase: 'death' }, 'settlement');
      }
    });
    queue.release('b');
    expect(hp).toBe(0);
    expect(deaths).toEqual(['target-b']);
    expect(queue.rejected.samePhase).toBe(1);
    expect(queue.activeRoots).toBe(0);
  });
});

it('freezes delayed charge ownership and depth through refresh and later pulses', () => {
  const flags = { ...origin.originFlags };
  const wet = resolveElementHit(elementalState(), { ...origin, casterId: 'water', tick: 0, element: 'water', units: 1 });
  const charged = resolveElementHit(wet.state, { ...origin, originFlags: flags, tick: 1, element: 'lightning', units: 1 });
  const saved = charged.state.charge!.packet;
  expect(Object.isFrozen(saved)).toBe(true);
  expect(Object.isFrozen(saved.originFlags)).toBe(true);
  expect(saved.originFlags).not.toBe(flags);
  flags.duoMask = 8;
  const refresh = resolveElementHit(charged.state, { ...origin, tick: 25, element: 'lightning', units: 2,
    depth: 0, castId: 'refresh', ownerId: 'other', originFlags: {} });
  const first = tickElectroCharged(refresh.state, 25, 'victim', true);
  const next = tickElectroCharged(first.state, 49, 'victim', true);
  for (const packet of [saved, first.packet, next.packet]) {
    expect(packet).toMatchObject(origin);
    expect(Object.isFrozen(packet)).toBe(true);
    expect(forkCast(packet!, 'illegal')).toBeNull();
  }
});

it('carries spread ancestry into immediate packets with no normal hit or depth reset', () => {
  const fire = resolveElementHit(elementalState(), { ...origin, tick: 0, element: 'fire', units: 1 });
  const reaction = resolveElementHit(fire.state, { ...origin, tick: 24, element: 'lightning', units: 1, isSpread: true });
  expect(reaction.hit).toBe(false);
  expect(reaction.packets[0]).toMatchObject({ ...origin, originFlags: { ...origin.originFlags, isSpread: true } });
  expect(Object.isFrozen(reaction.packets[0])).toBe(true);
});
