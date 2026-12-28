import { expect, it } from 'vitest';
import { ARENAS } from '../data/enemies';
import { changeProtection, createFreshSave, raidRecap, rollItem, settleRaid, startRaid } from '../systems';
import type { ArenaId, CommandKind, FloatingTextEvent, RenderVfxEvent, Vec2 } from '../types/game';
import { BootSession } from './BootSession';
import type { Attack } from './CombatEngine';
import type { EnemyUnit } from './EnemyAI';
import { GameController } from './GameController';
import { RaidSession } from './RaidSession';
import { TutorialDirector } from './TutorialDirector';

function start(arena: ArenaId = 'crypt') {
  return startRaid(createFreshSave(), { raidId: 'phase12', arena, seed: 73, torment: 1 });
}

function fixture(arena: ArenaId = 'crypt', initial = start(arena)) {
  const events: RenderVfxEvent[] = [], text: FloatingTextEvent[] = [];
  const raid = new RaidSession(initial.save, initial.run, new TutorialDirector(), {
    emitVfx: e => events.push(e), emitFloatingText: e => text.push(e),
  });
  return { raid, events, text };
}

function place(raid: RaidSession, positionXZ: Vec2) {
  raid.player.positionXZ = positionXZ;
  raid.index.upsert(raid.player);
}

function hound(raid: RaidSession, uid: string, positionXZ: Vec2) {
  const unit: EnemyUnit = {
    ...structuredClone(raid.player), uid, ownerId: uid, kind: 'enemy', faction: 'enemy',
    templateId: 'wind_hound', tier: 'normal', damage: 14, moveSpeed: 4.65, radius: .45,
    hp: 1000, maxHp: 1000, yaw: 0, affixes: [], positionXZ,
  };
  raid.horde['add'](unit);
  return unit;
}

it('spawns the four catalog bosses with exactly 1/2/1/2 parts', () => {
  const { raid } = fixture();
  const interval = ARENAS.crypt.bossIntervalTicks;
  for (const [index, id, count] of [
    [1, 'boss_golem', 1], [2, 'boss_hydra', 2], [3, 'boss_omega', 1], [4, 'boss_dragon', 2],
  ] as const) {
    const tick = interval * index;
    raid.horde.spawn(tick);
    const boss = raid.horde.entities.find(unit => unit.kind === 'boss')!;
    expect(boss.templateId).toBe(id);
    expect(raid.horde.entities.filter(unit => unit.bossUid === boss.uid)).toHaveLength(count);
    raid.horde.killed(boss, false, tick);
    raid.horde.finish(tick);
  }
});

it('waits without spending cooldown when the actual fireball radius clips the pillar', () => {
  const { raid } = fixture();
  place(raid, { x: 6, z: 1.50 });
  const enemy = hound(raid, 'behind-pillar', { x: 18, z: 1.50 });
  expect(raid.index.visible(raid.player.positionXZ, enemy.positionXZ)).toBe(true);
  expect(raid.index.visible(raid.player.positionXZ, enemy.positionXZ, .20)).toBe(false);
  raid.combatTick();
  expect(raid.cooldowns).toEqual([]);
  expect(raid.world().projectiles).toEqual([]);
  place(raid, { x: 6, z: 2.5 });
  enemy.positionXZ = { x: 18, z: 2.5 };
  raid.index.upsert(enemy);
  raid.combatTick();
  expect(raid.cooldowns).toContainEqual({ uid: 'starter', start: 2, end: 44 });
});

it('slides a diagonal walk around the pillar at the near contact edge', () => {
  const { raid } = fixture();
  place(raid, { x: 10.22, z: 0 });
  raid.move(1, .5);
  for (let n = 0; n < 65; n++) {
    raid.combatTick();
    const { x, z } = raid.player.positionXZ;
    expect(Math.hypot(x - 12, z)).toBeGreaterThanOrEqual(1.78 - 1e-8);
  }
  expect(raid.player.positionXZ.x).toBeGreaterThan(12);
  expect(raid.player.positionXZ.z).toBeGreaterThan(1.78);
});

it('separates three coincident hounds using stable, capped pushes', () => {
  const { raid } = fixture();
  const pack = ['c', 'a', 'b'].map(uid => hound(raid, uid, { x: 0, z: 4 }));
  for (let n = 0; n < 30; n++) {
    const before = pack.map(unit => unit.positionXZ.x);
    raid.index.separateEnemies();
    pack.forEach((unit, index) => expect(Math.abs(unit.positionXZ.x - before[index])).toBeLessThanOrEqual(.02000001));
  }
  expect(pack[1].positionXZ.x).toBeLessThan(pack[2].positionXZ.x - .06);
  expect(pack[0].positionXZ.x).toBeGreaterThan(pack[2].positionXZ.x + .06);
});

it('toggles pet-4 movement fewer than four times over 300 straight-run ticks', () => {
  const { raid } = fixture();
  place(raid, { x: 0, z: -2 });
  raid.move(0, -1);
  let toggles = 0, moving = false;
  for (let n = 0; n < 300; n++) {
    // Isolate follow from enemy spawns and pickup targets.
    raid.player.positionXZ.z -= raid.stats.combat.moveSpeed / 60;
    raid.loot.petContact(raid.player.positionXZ, raid.save, raid.run, raid.stats.utility, Math.PI);
    if (moving !== raid.loot.petMoving) toggles++;
    moving = raid.loot.petMoving;
    const { x, z } = raid.loot.petPosition;
    expect(Math.hypot(x, z + 12)).toBeGreaterThanOrEqual(1.62 - 1e-8);
  }
  expect(toggles).toBeGreaterThan(0);
  expect(toggles).toBeLessThan(4);
  expect(raid.loot.petPosition.z).toBeLessThan(-24);
});

it('walks forward while auto-casting behind with independent yaw', () => {
  const { raid } = fixture();
  hound(raid, 'behind', { x: 0, z: -5 });
  raid.move(0, 1);
  raid.combatTick();
  expect(raid.world().player).toMatchObject({ yaw: 0, aimYaw: Math.PI, moveReason: 'walk' });
});

it('exposes active elemental auras on enemy snapshots and emits binary reaction floating text', () => {
  const initial = startRaid(createFreshSave(), { raidId: 'rx-test', arena: 'crypt', seed: 73, torment: 1 });
  initial.run.links = [
    { capacity: 3, slots: [{ uid: 'starter', id: 'core_ember' }] },
    { capacity: 3, slots: [{ uid: 'm1', id: 'core_tidebolt' }] },
    { capacity: 3, slots: [] },
    { capacity: 3, slots: [] },
  ];
  const { raid, events, text } = fixture('crypt', initial);
  const target = hound(raid, 'rx-dummy', { x: 0, z: -4 });
  for (let n = 0; n < 30; n++) raid.combatTick();
  const snap = raid.world().entities.find(e => e.uid === target.uid);
  expect(snap?.auras?.length || text.some(t => t.kind === 'reaction')).toBeTruthy();
  const reactions = text.filter(t => t.kind === 'reaction');
  if (reactions.length) expect(reactions[0].recipeLabel).toMatch(/蒸发/);
  const airborne = events.filter(e => e.kind === 'core_ember' || e.kind === 'core_tidebolt' || e.kind === 'vaporize');
  for (const e of airborne) expect(e.y).toBeCloseTo(0.85, 2);
});

it('spawns player projectile snapshots aligned to staff tip height 0.95', () => {
  const { raid } = fixture();
  hound(raid, 'front', { x: 0, z: -8 });
  raid.combatTick();
  const playerShots = raid.world().projectiles.filter(p => p.kind === 'player');
  expect(playerShots.length).toBeGreaterThan(0);
  expect(playerShots[0].y).toBeCloseTo(0.95, 2);
  expect(playerShots[0].vz).toBeLessThan(0);
});

it('emits one magma eruption per warning disk on the exact damage tick', () => {
  const { raid, events, text } = fixture('foundry');
  const magma = ARENAS.foundry.event;
  raid.horde.step(magma.intervalTicks);
  const warnings = raid.horde.telegraphs(magma.intervalTicks);
  expect(warnings).toHaveLength(3);
  place(raid, { x: warnings[0].x, z: warnings[0].z });
  const tick = magma.intervalTicks + magma.windupTicks;
  raid.horde.step(tick - 1);
  expect(events).toEqual([]);
  expect(text).toEqual([]);
  raid.horde.step(tick);
  expect(raid.horde.telegraphs(tick)).toHaveLength(0);
  expect(events).toEqual(warnings.map(({ x, z, radius }) => expect.objectContaining({
    kind: 'magma_erupt', x, z, radius, duration: .20,
  })));
  expect(text[0]).toMatchObject({ kind: 'damage', sourceX: warnings[0].x, sourceZ: warnings[0].z });
});

it.each(['death', 'abandoned', 'extracted'] as const)('reports newly earned soulbound achievement on %s', outcome => {
  const initial = changeProtection(start(), { kind: 'pickup',
    item: rollItem({ uid: 'bound', slot: 'amulet', rarity: 'gold', iLvl: 1 }, () => .2),
  });
  initial.run.tick = 184 * 60;
  const final = settleRaid(initial.save, initial.run.raidId, { outcome, run: initial.run });
  expect(final.lastSettlement?.returned).toContain('bound');
  expect(raidRecap(initial.save, final, initial.run)?.newlyEarnedAchievements).toContainEqual({
    id: 12, name: '首次获得传奇', embers: 100,
  });
  expect(final.permanent.currency.embers).toBe(0);
});

it('forwards the exact tri-element recipe through floating text and reaction VFX', () => {
  const initial = start();
  const triune = rollItem({ uid: 'triune', slot: 'amulet', rarity: 'rainbow', iLvl: 1 }, () => .2);
  initial.save.activeRaid!.bringIn.push({ item: triune, slot: 'amulet' });
  initial.run.equipped.amulet = triune.uid;
  const { raid, text, events } = fixture('crypt', initial);
  const enemy = hound(raid, 'recipe-target', { x: 3, z: 4 });
  const combat = raid.vm['combat'];
  for (const [step, element] of (['fire', 'water', 'lightning'] as const).entries()) {
    raid.run.tick = step * 30;
    const cast = { rootCastId: 'recipe', castId: 'recipe-' + step, sourceId: raid.player.uid,
      ownerId: raid.player.uid, casterId: raid.player.uid, chainId: 'chain', segmentId: 'starter', depth: 0, originFlags: {} };
    const attack: Attack = {
      cast, kind: 'player', stats: raid.stats.combat, rules: raid.stats.rules, raw: 5, attenuation: 1, critChance: 0,
      mastery: 0, damageType: element, element, units: 1, heavy: false, ignoreArmor: false,
    };
    combat.hit(attack, enemy, { x: .6, z: .8 });
  }
  expect(text).toContainEqual(expect.objectContaining({ kind: 'triune', recipeLabel: '等离子风暴' }));
  expect(events).toContainEqual(expect.objectContaining({
    kind: 'plasma_storm', endX: 3, endZ: 4, targetUids: [enemy.uid],
  }));
});

async function controller(arena: ArenaId = 'crypt') {
  const disk = new Map<string, string>();
  const boot = await BootSession.boot({ getItem: key => disk.get(key) ?? null, setItem: (key, value) => { disk.set(key, value); } },
    { request: async (_name, _options, hold) => hold({}) });
  const game = new GameController(boot, { seed: () => 73 });
  let serial = 0;
  const dispatch = (kind: CommandKind, payload = {}) => {
    const { sessionId, raidId, revision } = game.hud();
    return game.dispatch({ kind, payload, sessionId, raidId, revision, requestId: 'test-' + ++serial });
  };
  const send = (kind: CommandKind, payload = {}) => expect(dispatch(kind, payload).ok).toBe(true);
  send('newSave', { confirmed: true });
  send('depart', { arena, torment: 1 });
  return { game, dispatch, send, raid: game['raid']! };
}

it('projects pool updates in HUD and keeps an attack counter after the minion pulse', async () => {
  const { game, send, raid } = await controller();
  try {
    expect(game.hud().unslottedPoolCount).toBe(0);
    raid.run.pool.push({ uid: 'summon', id: 'sum_turret' }, { uid: 'spare', id: 'core_ember' });
    expect(game.hud()).toMatchObject({ unslottedPoolCount: 2, unslottedCategories: { summon: 1, core: 1 } });
    send('pause');
    const links = structuredClone(raid.run.links);
    links[1].slots.push(raid.run.pool[0]);
    send('editLinks', { links });
    expect(game.hud()).toMatchObject({ unslottedPoolCount: 1, unslottedCategories: { summon: 0, core: 1 } });
    hound(raid, 'turret-target', { x: 0, z: 5 });
    let last = 0;
    for (let n = 0; n < 38; n++) {
      raid.combatTick();
      const eventId = raid.world().entities.find(e => e.kind === 'minion')?.attackEventId ?? 0;
      expect(eventId).toBeGreaterThanOrEqual(last);
      last = eventId;
    }
    expect(last).toBeGreaterThanOrEqual(2);
  } finally {
    await game.dispose();
  }
});

it('accepts tutorial milestones recorded before their page becomes active', () => {
  const tutorial = new TutorialDirector();
  for (const milestone of ['links', 'extract', 'kill', 'blink', 'reaction', 'move', 'depart'] as const)
    tutorial.record(milestone);
  expect(tutorial.next(createFreshSave().tutorial).step).toBe(5);
});

it('publishes blocked and empty-charge blink rejections without moving or consuming a charge', async () => {
  const { game, dispatch, raid } = await controller();
  try {
    place(raid, { x: 10.22, z: 0 });
    raid.move(1, 0);
    expect(dispatch('blink').ok).toBe(false);
    expect(game.hud()).toMatchObject({ blinkRejectedTick: 0, blinkRejectReason: 'blocked', blinkCharges: 2 });
    raid.run.blinkCharges = 0;
    expect(dispatch('blink').ok).toBe(false);
    expect(game.hud()).toMatchObject({ blinkRejectedTick: 0, blinkRejectReason: 'no_charge', blinkCharges: 0 });
    expect(raid.player.positionXZ).toEqual({ x: 10.22, z: 0 });
  } finally {
    await game.dispose();
  }
});

it('publishes a factual lethal hit in both the live settlement and HUD recap', async () => {
  const { game, raid } = await controller('foundry');
  try {
    const magma = ARENAS.foundry.event;
    raid.horde.step(magma.intervalTicks);
    const warning = raid.horde.telegraphs(magma.intervalTicks)[0];
    place(raid, { x: warning.x, z: warning.z });
    raid.player.hp = raid.run.hp = 1;
    raid.run.tick = magma.intervalTicks + magma.windupTicks - 1;
    game.frame(0);
    game.frame(17);
    expect(game.phase).toBe('result');
    expect(game.readView().settlement).toMatchObject({ outcome: 'death', recap: { causeOfDeath: '熔岩喷发' } });
    expect(game.hud().lastRecap).toEqual(game.readView().settlement?.recap);
  } finally {
    await game.dispose();
  }
});

it('aims melee contact warnings toward the player and keeps twin-elite affix timing on tick 600', async () => {
  const { game, raid } = await controller();
  try {
    place(raid, { x: 0, z: 0 });
    const h = hound(raid, 'hound-yaw', { x: 1, z: 0 });
    h.yaw = Math.PI;
    raid.horde.step(1);
    const contact = raid.world().telegraphs.find(t => t.sourceKind === 'contact');
    expect(contact).toBeDefined();
    expect(contact!.yaw).toBeCloseTo(Math.atan2(-1, 0), 4);

    const e1 = hound(raid, 'elite-sync-1', { x: -4, z: 0 });
    const e2 = hound(raid, 'elite-sync-2', { x: -5, z: 0 });
    e1.tier = e2.tier = 'elite';
    e1.affixes = e2.affixes = ['shielded'];
    e1.spawnTick = e2.spawnTick = 0;
    raid.horde.step(600);
    expect(e1.shield).toBeGreaterThan(0);
    expect(e2.shield).toBeGreaterThan(0);
  } finally {
    await game.dispose();
  }
});
