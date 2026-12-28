import { expect, it } from 'vitest';
import { createFreshSave, startRaid } from '../systems';
import type { ArenaId, FloatingTextEvent, ProjectileOwner, RenderVfxEvent } from '../types/game';
import type { EnemyUnit } from './EnemyAI';
import { RaidSession } from './RaidSession';
import { TutorialDirector } from './TutorialDirector';

function fixture(templateId: 'boss_hydra' | 'boss_dragon', blades?: number) {
  const { save, run } = startRaid(createFreshSave(), { raidId: 'vfx', seed: 73, arena: 'crypt', torment: 1 });
  if (blades) {
    const link = run.links[1];
    link.capacity = 5;
    link.slots.push({ uid: 'orbit', id: 'core_orbitblades' });
    for (let i = 2; i < blades; i++) link.slots.push({ uid: 'multi-' + i, id: 'mod_multishot' });
    link.slots.push({ uid: 'expand', id: 'mod_expand' });
  }
  const events: RenderVfxEvent[] = [];
  const raid = new RaidSession(save, run, new TutorialDirector(), {
    emitVfx: event => events.push(event), emitFloatingText: () => {},
  });
  const boss: EnemyUnit = {
    ...structuredClone(raid.player), uid: 'boss', ownerId: 'boss', faction: 'enemy', kind: 'boss', tier: 'boss',
    templateId, damage: 10, moveSpeed: 2, yaw: 0, affixes: [], poise: 100,
    positionXZ: blades ? { x: 2.8, z: 0 } : { x: -3, z: -4 },
  };
  raid.horde.ai.add(boss);
  return { raid, boss, events };
}

function battle(arena: ArenaId = 'crypt', researched = false) {
  const { save, run } = startRaid(createFreshSave(), { raidId: 'projection', seed: 73, arena, torment: 1 });
  if (researched) save.permanent.meta.duo = 1;
  const events: RenderVfxEvent[] = [], texts: FloatingTextEvent[] = [];
  const raid = new RaidSession(save, run, new TutorialDirector(), {
    emitVfx: event => events.push(event), emitFloatingText: event => texts.push(event),
  });
  return { raid, events, texts };
}

const hero: ProjectileOwner = { kind: 'player', ownerId: 'hero-4', casterId: 'hero-4', faction: 'ally', sourceId: 'hit' };

function advanceSpells(raid: RaidSession, until: number) {
  while (raid.run.tick < until) {
    raid.run.tick++;
    raid.vm.beginTick();
    raid.vm.step();
    raid.vm.finishTick();
  }
}

it('projects each real boss threshold and distinguishes its broken parts from a defeated body', () => {
  const { raid, texts } = battle();
  for (const [ordinal, thresholds, names] of [
    [1, [.70, .35], ['封印石卫']], [2, [.72, .38], ['左颈', '右颈']],
    [3, [.65, .30], ['供能副机']], [4, [.75, .40], ['左首', '右首']],
  ] as const) {
    const tick = raid.run.tick = ordinal * 10800;
    raid.horde.spawn(tick);
    const boss = raid.horde.entities.find(u => u.kind === 'boss')!;
    boss.hp = boss.maxHp * .63;
    const snapshot = raid.world().bossHud!;
    expect(snapshot.thresholds).toEqual(thresholds);
    expect(snapshot.parts.map(part => part.name)).toEqual(names);
    texts.length = 0;
    raid.horde.poise(boss, 100, tick);
    expect(texts.at(-1)).toMatchObject({ targetUid: boss.uid, kind: 'break', recipeLabel: '首领破韧' });
    for (const part of snapshot.parts) {
      raid['hit'](hero, raid.index.get(part.uid)!, 1e9, 'physical', false);
      expect(texts.at(-1)).toMatchObject({ targetUid: part.uid, kind: 'break', recipeLabel: part.name + '已破坏' });
      expect(raid.world().bossHud?.hpRatio).toBeCloseTo(.63);
      expect(texts.some(e => e.recipeLabel === '击败首领')).toBe(false);
    }
    raid['hit'](hero, boss, 1e9, 'physical', false);
    expect(texts.at(-1)).toMatchObject({ targetUid: boss.uid, kind: 'break', recipeLabel: '击败首领' });
    expect(raid.world().bossHud).toBeNull();
    raid.horde.finish(tick);
  }
  expect(raid.combatRecap().allBossesDefeated).toEqual([1, 2, 3, 4]);
});

it.each([['crypt', 10800, 240], ['citadel', 9000, 144]] as const)(
  'counts the current tick exactly once at the last possible %s entry', (arena, first, required) => {
    const { raid } = battle(arena);
    const end = first + 2400;
    raid.horde.spawn(first);
    const at = (tick: number, held: number) => raid.horde.portal(tick, held, required);
    expect(at(end - required, 1)).toMatchObject({ active: true, heldTicks: 1, requiredTicks: required,
      windowEndExclusive: end, nextOpenTick: first + 7200, canFinish: true });
    expect(at(end - required + 1, 1)).toMatchObject({ canFinish: false, progress: 1 / required });
    expect(at(end - 1, required)).toMatchObject({ active: true, canFinish: true, progress: 1 });
    expect(at(end, required)).toMatchObject({ active: false, canFinish: false, heldTicks: 0, progress: 0 });
  });

it('publishes four acid rain applications under one weather ID, then starts a new instance', () => {
  const { raid, events } = battle('marsh');
  raid.run.tick = 1198;
  raid.horde['spawnUnit']('troll', 'normal', raid.run.tick);
  const segment = raid.vm.compiled.chains[0].segments[0];
  const cast = raid.vm['root'](0, segment.uid)!;
  raid.vm['combat'].hit(raid.vm['snapshot'](segment, cast, 1), raid.horde.entities[0], { x: 1, z: 0 });
  raid.vm['queue'].release(cast.rootCastId);
  for (const tick of [1199, 1200, 1289, 1290, 1380, 1470, 1559, 1560, 2400]) {
    raid.run.tick = tick;
    raid.horde.step(tick);
  }
  const ids = events.filter(e => e.kind === 'acid_rain_pulse').map(e => e.fieldId);
  expect(ids).toHaveLength(5);
  expect(ids[0]).toBeTruthy();
  expect(new Set(ids.slice(0, 4)).size).toBe(1);
  expect(ids[4]).not.toBe(ids[0]);
  expect(events.find(e => e.kind === 'vaporize')?.fieldId).toBe(ids[0]);
  expect(raid.combatRecap().reactions).toBe(0);
});

it('preserves the molten death source after removing the caster and reports actual health lost', () => {
  const { raid } = battle();
  const enemy: EnemyUnit = { ...structuredClone(raid.player), uid: 'troll', ownerId: 'troll',
    kind: 'enemy', tier: 'elite', faction: 'enemy', templateId: 'molten_troll', damage: 1000,
    moveSpeed: 0, yaw: 0, affixes: ['molten'] };
  const { ai } = raid.horde;
  ai.add(enemy);
  ai.killed(enemy, 0);
  ai.remove(enemy.uid);
  raid.player.shield = 20;
  const hp = raid.player.hp;
  ai.step(60);
  expect(raid.combatRecap().recentDamage).toEqual([{ source: '熔火爆炸', amount: hp }]);
});

it('distinguishes co-located rain batches and their pulses from a gravity collapse', () => {
  const { raid, boss, events } = fixture('boss_hydra');
  boss.hp = boss.maxHp = 1e6;
  raid.run.links[1].slots.push({ id: 'core_rain', uid: 'a' }, { id: 'mod_multishot', uid: 'multi' });
  raid.run.links[2].slots.push({ id: 'core_rain', uid: 'b' }, { id: 'mod_expand', uid: 'wide' });
  raid.run.links[3].slots.push({ id: 'core_gravity', uid: 'c' }, { id: 'mod_pierce_chain', uid: 'repeat' });
  raid.vm.recompile();
  advanceSpells(raid, 1);
  const active = raid.world().activeEffects;
  const ids = active.filter(e => e.kind === 'core_rain').map(e => e.fieldId);
  const gravityId = active.find(e => e.kind === 'core_gravity')!.fieldId;
  expect(ids).toHaveLength(3);
  expect(active.every(e => !!e.fieldId)).toBe(true);
  expect(new Set(active.map(e => e.fieldId)).size).toBe(4);
  expect(active.filter(e => e.x === -3 && e.z === -4)).toHaveLength(3);
  advanceSpells(raid, 30);
  expect(raid.world().activeEffects.map(e => e.fieldId)).toEqual(active.map(e => e.fieldId));
  expect(events.some(e => e.kind === 'core_rain_pulse')).toBe(false);
  advanceSpells(raid, 31);
  expect(events.filter(e => e.kind === 'core_rain_pulse').map(e => e.fieldId)).toEqual(ids);
  advanceSpells(raid, 271);
  const pulses = events.filter(e => e.kind === 'core_rain_pulse');
  expect(ids.map(id => pulses.filter(e => e.fieldId === id).length)).toEqual([7, 7, 9]);
  expect(events.filter(e => e.fieldId === gravityId && e.kind.startsWith('core_')).map(e => e.kind))
    .toEqual(['core_gravity_collapse', 'core_gravity_pulse']);
  expect(raid.world().activeEffects).toEqual([]);
});

it('retires only the oldest multishot batch on the fourth rain cast', () => {
  const { raid, boss } = fixture('boss_hydra');
  boss.hp = boss.maxHp = 1e6;
  raid.stats.combat.castSpeed = 2;
  raid.stats.combat.cooldownReduction = .7;
  raid.run.links[1].slots.push({ id: 'core_rain', uid: 'rain' }, { id: 'mod_multishot', uid: 'multi' });
  raid.vm.recompile();
  const rains = () => raid.world().activeEffects.filter(e => e.kind === 'core_rain').map(e => e.fieldId);
  advanceSpells(raid, 87);
  const previous = rains();
  expect(new Set(previous).size).toBe(6);
  advanceSpells(raid, 88);
  expect(rains()).toHaveLength(6);
  expect(rains().filter(id => previous.includes(id))).toEqual(previous.slice(2));
});

it('projects a frozen kill as one winter pool with five real pulses and no rain canopy', () => {
  const { raid, events } = battle('crypt', true);
  const vm = raid.vm;
  raid.run.duos.push('duo_permafrost');
  raid.run.links[1].slots.push({ id: 'core_tidebolt', uid: 'water' });
  raid.run.links[2].slots.push({ id: 'core_icelance', uid: 'ice' });
  vm.recompile();
  const target: EnemyUnit = { ...structuredClone(raid.player), uid: 'victim', ownerId: 'victim',
    kind: 'enemy', tier: 'normal', faction: 'enemy', templateId: 'slime', damage: 1, moveSpeed: 0,
    yaw: 0, affixes: [], positionXZ: { x: .6, z: 0 } };
  raid.horde['add'](target);
  for (const i of [1, 2]) {
    raid.run.tick += 24;
    const segment = vm.compiled.chains[i].segments[0];
    const cast = vm['root'](i, segment.uid)!;
    vm['combat'].hit(vm['snapshot'](segment, cast, 1), target, { x: 1, z: 0 });
    vm['queue'].release(cast.rootCastId);
  }
  expect(target.statuses.some(s => s.kind === 'frozen')).toBe(true);
  target.hp = 1;
  const start = raid.run.tick + 1;
  advanceSpells(raid, start);
  expect(target.alive).toBe(false);
  const [pool] = vm.activeEffects;
  expect(pool).toMatchObject({ kind: 'duo_permafrost', radius: 3, element: 'water' });
  expect(pool.fieldId).toBeTruthy();
  for (let i = 1; i <= 5; i++) {
    advanceSpells(raid, start + 42 * i - 1);
    expect(vm.activeEffects).toEqual([pool]);
    expect(events.filter(e => e.kind === 'duo_permafrost_pulse')).toHaveLength(i - 1);
    advanceSpells(raid, start + 42 * i);
    expect(events.at(-1)).toMatchObject({ kind: 'duo_permafrost_pulse', fieldId: pool.fieldId });
  }
  expect(vm.activeEffects).toEqual([]);
});

it.each([2, 3, 4, 5])('publishes the simulated radius, phase and count for %i blades', count => {
  const { raid, boss } = fixture('boss_hydra', count);
  raid.combatTick();
  expect(boss.hp).toBeLessThan(boss.maxHp);
  raid.move(0, 1);
  raid.combatTick();
  const world = raid.world();
  const blades = world.activeEffects.filter(e => e.kind === 'core_orbitblades');
  expect(blades).toHaveLength(1);
  expect(blades[0]).toMatchObject({ x: world.player.x, z: world.player.z, radius: 2.8,
    label: String(count), element: 'ice' });
  expect(blades[0].scale).toBeCloseTo(.45 * 1.4);
  expect(blades[0].yaw).toBeCloseTo(world.tick / 60 * 2 * Math.PI * 1.4);
});

it.each([
  ['boss_hydra', 69, 8, 'poison'],
  ['boss_dragon', 84, 10.5, 'fire'],
] as const)('releases one %s breath at the warning position even after a dodge', (id, windup, radius, element) => {
  const { raid, boss, events } = fixture(id);
  const ai = raid.horde.ai;
  ai.step(1);
  const [warning] = ai.telegraphs(1);
  expect(warning).toMatchObject({ shape: 'cone', x: -3, z: -4, radius, yaw: Math.atan2(3, 4) });
  raid.player.positionXZ = { x: -6, z: -8 };
  raid.index.upsert(raid.player);
  boss.positionXZ = { x: -2, z: -3 };
  boss.yaw = 0;
  raid.index.upsert(boss);
  ai.step(windup);
  expect(events).toHaveLength(0);
  ai.step(windup + 1);
  ai.step(windup + 2);
  expect(raid.player.hp).toBe(raid.player.maxHp);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ kind: 'boss_breath', x: warning.x, y: 0.85, z: warning.z,
    radius, yaw: warning.yaw, element });
  expect(events[0].endX).toBeCloseTo(-3 + .6 * radius);
  expect(events[0].endZ).toBeCloseTo(-4 + .8 * radius);
});

it('does not release an interrupted cone', () => {
  const { raid, boss, events } = fixture('boss_hydra');
  const ai = raid.horde.ai;
  ai.step(1);
  expect(ai.telegraphs(1)[0].shape).toBe('cone');
  ai.poise(boss, 100, 2);
  ai.step(70);
  expect(events.some(e => e.kind === 'boss_breath')).toBe(false);
});
