import { expect, it } from 'vitest';
import { createFreshSave, startRaid } from '../systems';
import type { RenderVfxEvent } from '../types/game';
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
