import { describe, expect, it } from 'vitest';
import type { CombatEntity, ProjectileOwner } from '../../types/game';
import {
  advanceExtraction, blinkDestination, createArenaLayout, dueBoss, extractionWindow, firstObstacle,
  isLegalDisk, planSpawns, sampleArenaPosition,
} from '../DungeonGenerator';
import { EventQueue, FixedStepClock, durationTicks, forkCast, type CastIdentity } from '../EventQueue';
import {
  admitHitTrigger, admitProjectile, advanceProjectile, beginFusion, fissionSpirits, nextSummonAttack,
  pruneColossus, resolveEntityHit, resolveFusion, selectThreatTarget, terminateProjectile,
  type CombatProjectile, type SummonAttacker, type SummonBody,
} from '../CombatRules';

const origin = { x: 0, z: 0 };
const layout = createArenaLayout();
const cast: CastIdentity = {
  rootCastId: 'r', castId: 'r', casterId: 'hero', sourceId: 'hero', ownerId: 'hero',
  depth: 0, originFlags: {}, chainId: 'link', segmentId: 'segment',
};
const owner: ProjectileOwner = { faction: 'ally', kind: 'player', ownerId: 'hero', sourceId: 'hero', casterId: 'hero' };
const hostile: ProjectileOwner = { faction: 'enemy', kind: 'enemy', ownerId: 'e', sourceId: 'e', casterId: 'e' };
const event = { ...cast, dueTick: 0, phase: 'attack' as const, targetId: 'target', payload: 1 };

function unit(uid: string, x: number, kind: CombatEntity['kind'] = 'enemy'): CombatEntity {
  return {
    uid, kind, faction: kind === 'enemy' ? 'enemy' : 'ally', ownerId: uid, positionXZ: { x, z: 0 },
    radius: 0.5, hp: 50, maxHp: 60, alive: true, targetable: true, shield: 10, armor: 0, targetUid: null,
    resists: { fire: 0, water: 0, ice: 0, lightning: 0, physical: 0, arcane: 0, dark: 0, poison: 0 },
    aura: {}, statuses: [], spawnTick: 0,
  };
}
function projectile(i = 1): CombatProjectile {
  return { uid: 'shot-' + i, serial: i, cast, owner, positionXZ: origin, direction: { x: 1, z: 0 }, radius: 0.2,
    impact: { rawDamage: 75, damageType: 'dark' },
    speed: 600, remaining: 14, pierceCount: 0, chainCount: 0, splitCount: 0, stormfork: false, visited: [], ended: false };
}
function summon(i: number): SummonBody {
  return {
    uid: 'm' + i, spawnTick: i, expires: i === 5 ? 160 : null, template: i === 5 ? 'sum_turret' : 'sum_skelmage',
    origin: { ...cast, depth: 2 }, targetUid: 'enemy', element: 'lightning', hp: 40, maxHp: 80, positionXZ: { x: i, z: 0 },
    attacks: 2, nextAttack: 120, triggerUid: 'shared', multiplier: 1.2, micro: false, locked: false,
  };
}

describe('single clock and causal budgets', () => {
  it('delivers exactly one step per ideal 60 Hz frame', () => {
    const clock = new FixedStepClock();
    const step = () => {};
    clock.frame(0, step);
    for (let frame = 1; frame <= 600; frame++) expect(clock.frame(1000 * frame / 60, step)).toBe(1);
    expect(clock.tick).toBe(600);
  });

  it('uses exact decimal durations and preserves debt while paused without counting hidden time', () => {
    expect([0.1, 0.14, 0.55, 0.7, 1.15, 1.4, 2.05].map(d => durationTicks(d))).toEqual([6, 9, 33, 42, 69, 84, 123]);
    expect(durationTicks(35, 100)).toBe(21);
    const clock = new FixedStepClock();
    const ticks: number[] = [];
    const step = (tick: number) => ticks.push(tick);
    clock.frame(0, step);
    expect(clock.frame(200, step)).toBe(5);
    expect(clock.backlog).toBe(7);
    clock.pause();
    expect(clock.frame(4000, step)).toBe(0);
    clock.resume();
    expect(clock.frame(5000, step)).toBe(5);
    expect(clock.frame(5000, step)).toBe(2);
    expect(ticks).toEqual(Array.from({ length: 12 }, (_, i) => i));
  });

  it('drains by tick, phase and sequence, moving only past optional work to the next tick', () => {
    const queue = new EventQueue<number>();
    queue.openRoot('r');
    queue.enqueue({ ...event, phase: 'reaction', payload: 2 });
    queue.enqueue({ ...event, payload: 1 });
    queue.enqueue({ ...event, phase: 'reaction', payload: 3 });
    const order: number[] = [];
    queue.step(e => {
      order.push(e.payload);
      if (e.payload === 2) {
        queue.enqueue({ ...event, payload: 5 });
        queue.enqueue({ ...event, payload: 4 }, 'settlement');
      }
    });
    expect(order).toEqual([1, 2, 3, 4]);
    queue.release('r');
    expect(queue.activeRoots).toBe(1);
    queue.step(e => order.push(e.payload));
    expect(order).toEqual([1, 2, 3, 4, 5]);
    expect(queue.activeRoots).toBe(0);
  });

  it('rolls P=1.35 once per batch and writes the lock only after full admission', () => {
    const queue = new EventQueue<number>();
    queue.openRoot('r');
    const admit = (n: number) => queue.enqueue({ ...event, depth: 1, payload: n }, 'cast', n);
    const stats = { triggerChance: 1 };
    let rolls = 0;
    const rng = () => { rolls++; return 0.34; };
    expect(admitHitTrigger(0, 0, cast, stats, rng, admit)).toEqual({ count: 2, ready: 15 });
    expect(admitHitTrigger(0, 15, cast, stats, rng, admit)).toEqual({ count: 0, ready: 15 });
    expect(rolls).toBe(1);
    expect(admit(125)).toBe(true);
    expect(admitHitTrigger(0, 0, cast, stats, rng, admit)).toEqual({ count: 0, ready: 0 });
    expect(admitHitTrigger(0, 0, cast, stats, () => 0.35, admit)).toEqual({ count: 1, ready: 15 });
    let total = 0;
    for (let i = 0; i < 60; i++) {
      if (i === 59) expect(queue.enqueue({ ...event, dueTick: i }, 'cast')).toBe(false);
      queue.step(e => total += e.payload);
    }
    expect(total).toBe(128);
    expect(queue.enqueue({ ...event, dueTick: 60 }, 'cast')).toBe(true);
  });

  it('reserves mandatory work at full optional capacity and rejects the 1025th live root', () => {
    const queue = new EventQueue<number>();
    for (let i = 0; i < 1024; i++) expect(queue.openRoot('r' + i)).toBe(true);
    expect(queue.openRoot('overflow')).toBe(false);
    for (let i = 0; i < 3072; i++) queue.enqueue({ ...event, rootCastId: 'r' + (i % 1024) });
    expect(queue.enqueue({ ...event, rootCastId: 'r0' })).toBe(false);
    for (let i = 0; i < 1024; i++) queue.enqueue({ ...event, rootCastId: 'r' + i, phase: 'death' }, 'settlement');
    expect(queue.reservedSize).toBe(4096);
    let settled = 0;
    queue.step(() => settled++);
    expect(settled).toBe(4096);
    expect(queue.rejected.tick).toBe(1);
  });

  it('bounds pending work, ages exactly 60 ticks of credit and always admits accepted damage', () => {
    const queue = new EventQueue<number>();
    queue.openRoot('r');
    for (let t = 0; t < 8; t++) {
      for (let i = 0; i < 255; i++) queue.enqueue({ ...event, dueTick: t });
      expect(queue.enqueue({ ...event, dueTick: t })).toBe(false);
      queue.step(() => {});
    }
    for (let i = 0; i < 8; i++) expect(queue.enqueue({ ...event, dueTick: 8 })).toBe(true);
    expect(queue.enqueue({ ...event, dueTick: 8 })).toBe(false);
    expect(queue.rejected).toMatchObject({ pending: 8, events: 1 });
    for (let i = 0; i < 5; i++) queue.enqueue({ ...event, dueTick: 8, payload: 100 }, 'settlement');
    expect(queue.reservedSize).toBe(9);
    let total = 0;
    queue.step(e => total += e.payload);
    expect(total).toBe(508);
    while (queue.tick < 59) queue.step(() => {});
    expect(queue.enqueue({ ...event, dueTick: 59 })).toBe(false);
    queue.step(() => {});
    expect(queue.enqueue({ ...event, dueTick: 60 })).toBe(true);
  });

  it('retains exact ordering within and across root packets and does not reuse a tick reservation', () => {
    const queue = new EventQueue<number>();
    queue.openRoot('r');
    queue.openRoot('s');
    for (const [index, rootCastId] of ['s', 'r', 'r', 's', 'r', 's'].entries()) {
      queue.enqueue({ ...event, rootCastId, payload: index }, index === 2 ? 'optional' : 'settlement');
    }
    queue.release('r');
    queue.release('s');
    const observed: number[] = [];
    queue.step(e => {
      observed.push(e.payload);
      if (e.payload === 0) queue.enqueue({ ...event, phase: 'death', payload: 6 }, 'settlement');
    });
    expect(observed).toEqual([0,1,2,3,4,5,6]);
    expect(queue.activeRoots).toBe(0);
    for (let i = 0; i < 1024; i++) {
      queue.openRoot('tiny' + i);
      queue.release('tiny' + i);
    }
    expect(queue.openRoot('extra')).toBe(false);
    queue.step(() => {});
    expect(queue.openRoot('extra')).toBe(true);
  });

  it('keeps 4096 queue slots out of the optional pool even when work is scheduled ahead', () => {
    const queue = new EventQueue<number>();
    for (let i = 0; i < 64; i++) queue.openRoot('r' + i);
    for (let i = 0; i < 12288; i++) {
      queue.enqueue({ ...event, rootCastId: 'r' + (i % 64), dueTick: Math.floor(i / 3072) });
    }
    expect(queue.enqueue({ ...event, rootCastId: 'r0', dueTick: 4 })).toBe(false);
    expect(queue.rejected.queue).toBe(1);
    expect(queue.enqueue({ ...event, rootCastId: 'r0', dueTick: 4 }, 'settlement')).toBe(true);
    let actions = 0;
    for (let i = 0; i < 5; i++) queue.step(() => actions++);
    expect(actions).toBe(12289);
  });

  it('lands delayed depth-four damage, unions flags and refuses another derivation', () => {
    const queue = new EventQueue<number>();
    queue.openRoot('r');
    const fourth = forkCast({ ...cast, depth: 3, originFlags: { isLoop: true, duoMask: 1 } }, 'four', { duoMask: 4 })!;
    expect(fourth.originFlags).toEqual({ isLoop: true, duoMask: 5 });
    expect(forkCast(fourth, 'five')).toBeNull();
    queue.enqueue({ ...event, ...fourth, phase: 'collision', dueTick: 21, payload: 75 }, 'settlement');
    queue.release('r');
    let target = unit('target', 0);
    for (let tick = 0; tick <= 21; tick++) {
      expect(target.alive).toBe(true);
      queue.step(e => {
        expect(e.depth).toBe(4);
        expect(e.rootCastId).toBe('r');
        target = resolveEntityHit(owner, target, e.payload, 'fire')!.target;
      });
    }
    expect(target.alive).toBe(false);
    expect(queue.activeRoots).toBe(0);
  });

  it('keeps a permanent attacker live beyond a lifetime of 2048 attacks with no ancestry reset', () => {
    const queue = new EventQueue<number>();
    queue.openRoot('r');
    queue.retain('r');
    queue.release('r');
    let a: SummonAttacker = summon(1);
    const ids = new Set<string>();
    for (let tick = 0; tick < 63000; tick++) {
      const next = nextSummonAttack(a, tick, 1, false);
      if (next) {
        a = next.attacker!;
        queue.enqueue({ ...event, ...next.cast, dueTick: tick });
      }
      queue.step(e => ids.add(e.castId));
    }
    expect(ids.size).toBe(2096);
    expect(a.origin.depth).toBe(2);
    expect(a.origin.rootCastId).toBe('r');
    queue.release('r');
    expect(queue.activeRoots).toBe(0);
  });
});

describe('arena and targeting', () => {
  it('shares eight pillars and a full-disk fallback between placement, sight lines and blink', () => {
    expect(layout.pillars).toHaveLength(8);
    expect(layout.pillars.map(p => Math.round(Math.hypot(p.x, p.z)))).toEqual([12, 12, 12, 12, 28, 28, 28, 28]);
    expect(firstObstacle(layout, origin, { x: 20, z: 0 })).toBeCloseTo(10.6 / 20);
    expect(blinkDestination(layout, { x: 9, z: 0 }, 0.5, { x: 1, z: 0 })?.x).toBeCloseTo(10.1);
    expect(blinkDestination(layout, { x: 10.05, z: 0 }, 0.5, { x: 1, z: 0 })).toBeNull();
    expect(blinkDestination(layout, origin, 0.5, origin)).toEqual({ x: 0, z: -5.2 });
    let draws = 0;
    const disk = sampleArenaPosition(layout, { x: 49, z: 49 }, 'extraction', () => { draws++; return 0; })!;
    expect(draws).toBe(64);
    expect(disk.radius).toBe(3.2);
    expect(isLegalDisk(layout, disk)).toBe(true);
    expect(Math.hypot(disk.x - 49, disk.z - 49)).toBeCloseTo(6);
  });

  it('keeps queued citadel bosses in order while both maps keep their own windows', () => {
    expect(dueBoss('citadel', 8999, 0, false)).toBeNull();
    expect(dueBoss('citadel', 9000, 0, false)?.bossId).toBe('boss_golem');
    expect(dueBoss('citadel', 27000, 1, true)).toBeNull();
    expect(dueBoss('citadel', 27000, 1, false, 27000)).toBeNull();
    expect(dueBoss('citadel', 27001, 1, false, 27000)).toEqual({ serial: 2, bossId: 'boss_hydra', firstCycle: true });
    expect(dueBoss('citadel', 45000, 4, false)?.firstCycle).toBe(false);
    expect(extractionWindow('citadel', 300 * 60)).toEqual({ start: 270 * 60, end: 310 * 60 });
    expect(extractionWindow('crypt', 360 * 60)).toBeNull();
    expect(extractionWindow('crypt', 420 * 60)?.start).toBe(420 * 60);
    expect(advanceExtraction('crypt', 220 * 60 - 1, 239, true, 240).complete).toBe(true);
    expect(advanceExtraction('crypt', 220 * 60, 239, true, 240).heldTicks).toBe(0);
    expect(advanceExtraction('crypt', 220 * 60 - 1, 239, true, 240, true).complete).toBe(false);
    expect(advanceExtraction('crypt', 219 * 60, 239, false, 240).heldTicks).toBe(0);
  });

  it('reserves one boss body, ignores parts and replaces only the farthest regular enemies', () => {
    const live = Array.from({ length: 79 }, (_, i) => ({ uid: 'm' + i, tier: 'normal' as const, positionXZ: { x: i / 2, z: 0 } }));
    const wave = planSpawns('crypt', 10800, origin, [...live, { uid: 'part', tier: 'part', positionXZ: origin }], 0, true);
    expect(wave).toMatchObject({ normal: false, elites: 2, displaced: ['m78', 'm77'], boss: { serial: 1 } });
    const allElite = live.map(e => ({ ...e, tier: 'elite' as const }));
    expect(planSpawns('crypt', 21600, origin, allElite, 1, true).elites).toBe(0);
  });

  it('reassesses threat on schedule and immediately replaces a dead target, excluding pets', () => {
    const e = { ...unit('enemy', 0), targetUid: 'hero' };
    const hero = unit('hero', 1, 'player');
    const golem = { ...unit('golem', 5, 'minion'), template: 'sum_golem' as const };
    const list = [hero, golem, unit('pet', 0.2, 'pet')];
    expect(selectThreatTarget(e, list, 14, () => true)).toBe('hero');
    expect(selectThreatTarget(e, list, 15, () => true)).toBe('golem');
    hero.alive = false;
    expect(selectThreatTarget(e, list, 16, () => true)).toBe('golem');
    expect(selectThreatTarget(e, list, 16, () => false)).toBeNull();
  });
});

describe('projectile and summon lifetimes', () => {
  it.each(['chainCount', 'pierceCount'] as const)('resolves fireball casualties before following %s', path => {
    const units = [unit('far', 5), unit('splash', 2.5), unit('first', 2)];
    if (path === 'chainCount') {
      // A turn toward the closer splash victim would miss the survivor.
      units[0].positionXZ = { x: 1.3, z: 4 };
      units[1].positionXZ.z = -1;
    }
    const shot = { ...projectile(), [path]: 1,
      impact: { rawDamage: 75, damageType: 'fire' as const, explosionRadius: 1.8 } };
    const result = advanceProjectile(layout, shot, units);
    expect(result.contacts.map(c => c.uid)).toEqual(['first', 'far']);
    expect(result.contacts[0].hits.map(h => [h.target.uid, h.killed])).toEqual([['first', true], ['splash', true]]);
    expect(result.contacts[1].hits.map(h => h.target.uid)).toEqual(['far']);
    expect(result.units.every(u => !u.alive && !u.targetable && u.hp === 0)).toBe(true);
    expect(units.every(u => u.alive && u.hp === 50)).toBe(true);
  });

  it('excludes explosion casualties from splits, resolves one hit per UID and never detonates on empty travel', () => {
    const splash = unit('splash', 2.5);
    const units = [splash, unit('first', 2), splash, unit('survivor', 4)];
    const shot = { ...projectile(), splitCount: 2, stormfork: true,
      impact: { rawDamage: 75, damageType: 'fire' as const, explosionRadius: 1.8 } };
    const result = advanceProjectile(layout, shot, units);
    expect(result.contacts[0].hits.map(h => h.target.uid)).toEqual(['first', 'splash']);
    expect(result.children.map(c => c.targetUid)).toEqual(['survivor']);
    const child = advanceProjectile(layout, result.children[0].shot, result.units);
    expect(child.contacts[0].hits[0]).toMatchObject({ damage: 30, absorbed: 10, loss: 20 });
    expect(child.children).toHaveLength(0);
    const ended = advanceProjectile(layout, { ...shot, remaining: 1 }, units);
    expect(ended.contacts).toHaveLength(0);
    expect(ended.units).toEqual(units);
  });

  it('lets an enemy bolt hit a minion, with separate shield, loss, overkill and one kill', () => {
    const m = unit('m', 2, 'minion');
    const result = advanceProjectile(layout, { ...projectile(), owner: hostile }, [unit('pet', 1, 'pet'), m, unit('hero', 4, 'player')]);
    expect(result.contacts.map(c => c.uid)).toEqual(['m']);
    const hit = result.contacts[0].hits[0];
    expect(result.units[1]).toBe(hit.target);
    expect(hit).toMatchObject({ absorbed: 10, loss: 50, overkill: 15, killed: true });
    expect(resolveEntityHit(hostile, hit.target, 75, 'dark')).toBeNull();
    expect(resolveEntityHit({ ...hostile, kind: 'boss' }, m, 60, 'fire', { area: true })?.loss).toBe(20);
  });

  it('sweeps through one target, chains to another and terminates exactly once with distinct secondary targets', () => {
    const units = [unit('a', 2), unit('b', 3), unit('c', 4), unit('d', 5), unit('e', 6), unit('f', 7)];
    const shot = { ...projectile(), pierceCount: 1, chainCount: 1, splitCount: 1, stormfork: true };
    const end = advanceProjectile(layout, shot, units);
    expect(end.contacts.map(c => c.uid)).toEqual(['a', 'b', 'c']);
    expect(end.terminated).toBe(true);
    expect(end.children.map(c => [c.targetUid, c.multiplier])).toEqual([['d', 0.4], ['e', 0.6], ['f', 0.6]]);
    expect(terminateProjectile(layout, end.shot, units).terminated).toBe(false);
    expect(terminateProjectile(layout, end.children[0].shot, units).children).toHaveLength(0);
    expect(advanceProjectile(layout, { ...shot, cast: { ...cast, depth: 4 } }, units).children).toHaveLength(0);
    const blocked = advanceProjectile(layout, { ...shot, speed: 1200 }, [unit('behind', 14)]);
    expect(blocked.contacts).toHaveLength(0);
    expect(blocked.shot.positionXZ.x).toBeCloseTo(10.4);
  });

  it('evicts the lowest-priority and then newest projectile including the 241st candidate', () => {
    const live = Array.from({ length: 240 }, (_, i) => projectile(i));
    expect(admitProjectile(live, projectile(240), 30).eviction?.uid).toBe('shot-240');
    live[4].cast = { ...cast, originFlags: { isSecondary: true } };
    const result = admitProjectile(live, { ...projectile(240), owner: hostile }, 30);
    expect(result.eviction).toMatchObject({ uid: 'shot-4', reason: 'capacity', rootCastId: 'r', tick: 30 });
    expect(result.live).toHaveLength(240);
  });

  it('cancels fusion at exact expiry without substitution, preserving all attack clocks when valid', () => {
    const units = [5, 4, 3, 2, 1, 6].map(summon);
    const channel = beginFusion(units, 100, true, 0, null)!;
    expect(channel.members).toEqual(['m1', 'm2', 'm3', 'm5']);
    expect(beginFusion(units, 100, true, 0, channel)).toBeNull();
    expect(resolveFusion(channel, units, 160, true, p => p).state).toBe('cancelled');
    expect(nextSummonAttack(units[0], 160, 0, true)).toBeNull();
    expect(resolveFusion(channel, units, 159, false, p => p).state).toBe('cancelled');
    const fusion = resolveFusion(beginFusion(units, 99, true, 0, null)!, units, 159, true, p => p);
    expect(fusion.state).toBe('fused');
    const body = fusion.colossus!;
    expect(body).toMatchObject({ hp: 200, maxHp: 400, height: 3.6 });
    expect(body.attackers[3]).toMatchObject({ uid: 'm5', triggerUid: 'shared', attacks: 2, nextAttack: 120, expires: 160 });
    expect(pruneColossus(body, 160, true)).toMatchObject({ hp: 150, maxHp: 300 });
    expect(pruneColossus(body, 160, false)).toBeNull();
  });

  it('caps micro spirits at six and forbids recursive fission or rewards for expiry or fusion', () => {
    const source = summon(1);
    expect(fissionSpirits(source, 'killed', 100, 4, true)).toHaveLength(2);
    expect(fissionSpirits(source, 'detonated', 100, 5, true)).toMatchObject([{ expires: 460, micro: true, cost: 0 }]);
    expect(fissionSpirits(source, 'killed', 100, 6, true)).toHaveLength(0);
    expect(fissionSpirits({ ...source, micro: true }, 'killed', 100, 0, true)).toHaveLength(0);
    for (const reason of ['expired', 'dismissed', 'fused'] as const) expect(fissionSpirits(source, reason, 100, 0, true)).toHaveLength(0);
  });
});
