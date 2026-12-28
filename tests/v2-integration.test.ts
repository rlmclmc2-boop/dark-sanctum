import { describe, expect, it } from 'vitest';
import vfxSource from '../src/engine/VfxManager.ts?raw';
import { ACHIEVEMENTS } from '../src/data/achievements';
import { BOSS_DEFS, REGULAR_ENEMIES, TORMENTS } from '../src/data/enemies';
import { META_TREE } from '../src/data/metaTree';
import {
  SaveSystemV2, advanceTutorial, collectXp, compileLinks, computeStats, createArenaLayout,
  createFreshSave, createRaidPortalTracker, dueBoss, encounterStats, expectedSalvage,
  rollLevelUpOffer, rollRaidDrop, sampleArenaPosition, sanctuaryAction, startRaid,
  withinPickupRadius, xpNext,
  type GroundDisk, type LockPort, type LootStreams, type RaidSimulationFrame, type StorageLike,
} from '../src/systems';
import type { ArenaId } from '../src/types/game';

const arenas = ['crypt', 'marsh', 'foundry', 'citadel'] as const;
const tiers = [1, 2, 3, 4, 5, 6] as const;
const bosses = ['boss_golem', 'boss_hydra', 'boss_omega', 'boss_dragon'] as const;
const departure = { raidId: 'v2-qa', seed: 73, arena: 'crypt', torment: 1 } as const;
const half = () => 0.5;
const streams: LootStreams = {
  count: half, rarity: half, slot: half, level: half, affix: half, crystal: half, module: half,
};

// Only the storage medium and lock are in memory. Boot, validation, revisions and readback are real.
function isolatedStore(read?: () => RaidSimulationFrame | null) {
  const bytes = new Map<string, string>();
  const storage: StorageLike = {
    getItem: key => bytes.get(key) ?? null,
    setItem: (key, value) => { bytes.set(key, value); },
  };
  const locks: LockPort = { request: (_name, _options, callback) => callback({}) };
  return () => new SaveSystemV2(storage, locks, undefined, read);
}

describe('V2 departure and progression (01 sections 1, 2, 7)', () => {
  it('locks the free attack, counts the pet once, then levels from collected XP gems', () => {
    const fresh = createFreshSave();
    expect(fresh.permanent).toMatchObject({
      classId: 'hero-4', highestTorment: 1, selectedPetId: 'pet-4', stash: [], meta: {},
      currency: { gold: 0, shards: 0, embers: 0, crystals: 0 },
    });
    const { save, run } = startRaid(fresh, departure);
    expect(run).toMatchObject({ level: 1, xp: 0, hp: 120, shield: 0, blinkCharges: 2, pool: [] });
    expect(run.links.map(c => c.capacity)).toEqual([3, 3, 3, 3]);
    expect(run.links[0].slots).toEqual([{ uid: 'starter', id: 'core_ember' }]);
    const compiled = compileLinks(run.links);
    expect(compiled.ok).toBe(true);
    const empty = structuredClone(run.links);
    empty[0].slots.length = 0;
    expect(compileLinks(empty).ok).toBe(false);
    expect(() => sanctuaryAction(fresh, { kind: 'editLinks', links: empty, pool: [] })).toThrow();
    const tampered = structuredClone(fresh);
    tampered.permanent.starter = empty;
    expect(() => startRaid(tampered, departure)).toThrow();

    for (const id of ['core_meteor', 'trig_hit', 'sum_imp'] as const) {
      tampered.permanent.starter[0].slots = [{ uid: 'starter', id }];
      expect(compileLinks(tampered.permanent.starter).ok).toBe(false);
      expect(() => sanctuaryAction(fresh, { kind: 'editLinks', links: tampered.permanent.starter, pool: [] })).toThrow(/余烬火球/);
      expect(() => startRaid(tampered, departure)).toThrow(/余烬火球/);
    }
    expect(fresh.permanent.starter[0].slots[0]).toEqual({ uid: 'starter', id: 'core_ember' });

    const inputs = { petId: save.activeRaid!.petId, meta: save.permanent.meta };
    const { combat, utility } = computeStats(inputs);
    expect(combat).toMatchObject({ maxHp: 120, spellPower: 20, armor: 6, moveSpeed: 5.4 });
    expect(utility).toMatchObject({ pickupRadius: 4, bagCapacity: 12, xpGain: 0.1 });
    expect(JSON.stringify({ run, combat, utility, compiled })).not.toMatch(/"(?:mp|maxMp|mpRegen|mpCost|mana|orb_mp|dropMpOrb)":/i);
    expect(withinPickupRadius(4, 0, utility)).toBe(true);
    expect(withinPickupRadius(0, 4.01, utility)).toBe(false);
    expect([1, 5, 10, 15, 20].map(xpNext)).toEqual([57, 225, 615, 1205, 1995]);

    let current = run;
    for (let i = 0; i < 7; i++) {
      const gem = rollRaidDrop(save, { source: 'normal', uid: 'mob-' + i, tick: 60 * (i + 1), playerKill: true }, streams);
      expect(gem.xp).toBe(8);
      current = collectXp(current, gem.xp, utility.xpGain, inputs).run;
      if (i === 5) expect(current).toMatchObject({ level: 1, xp: 52.8, pendingChoices: [] });
    }
    expect(current).toMatchObject({ level: 2, xp: 4.6, hp: 134, pendingChoices: [2] });
    expect(computeStats({ ...inputs, level: current.level }).combat).toMatchObject({ spellPower: 23, armor: 7 });
    const { offer } = rollLevelUpOffer(current, inputs.meta, compiled, half);
    expect(offer.level).toBe(2);
    expect(offer.choices).toHaveLength(3);
    const boss = rollRaidDrop(save, { source: 'boss', uid: 'king', tick: 10800, bossSerial: 1, playerKill: true }, streams);
    expect(boss.xp).toBe(220);
    // One 242 XP pickup pays 57 + 87 and queues both choices in order.
    expect(collectXp(run, boss.xp, utility.xpGain, inputs).run)
      .toMatchObject({ level: 3, xp: 98, hp: 148, pendingChoices: [2, 3] });
  });

  it.each(['skipped', 'completed'] as const)('persists the %s tutorial without changing rewards', async terminal => {
    const openStore = isolatedStore();
    const store = openStore();
    const baseline = createFreshSave();
    try {
      expect((await store.open()).status).toBe('missing');
      expect(store.createNew(true)).toBe(true);
      const fresh = store.snapshot!;
      expect(fresh.tutorial).toEqual({ active: true, step: 1, stepsDone: [], completed: false, skipped: false });
      expect(advanceTutorial(fresh.tutorial, 2)).toEqual(fresh.tutorial);
      const actions = terminal === 'skipped' ? [1, 'skip'] as const : [1, 2, 3, 4, 5] as const;
      for (const action of actions) {
        const next = store.snapshot!;
        next.tutorial = advanceTutorial(next.tutorial, action);
        expect(store.commit(next, next.revision), store.reason).toBe(true);
        expect(store.snapshot!.permanent).toEqual(baseline.permanent);
      }
    } finally { await store.release(); }
    const restored = openStore();
    try {
      const { status, save } = await restored.open();
      expect(status).toBe('valid');
      const tutorial = save!.tutorial;
      expect(tutorial).toEqual(terminal === 'skipped'
        ? { active: false, skipped: true, completed: false, step: 2, stepsDone: [1] }
        : { active: false, skipped: false, completed: true, step: 5, stepsDone: [1, 2, 3, 4, 5] });
      expect(advanceTutorial(tutorial, 1)).toEqual(tutorial);
      expect(advanceTutorial(tutorial, 'replay')).toEqual(baseline.tutorial);
      expect(save!.permanent).toEqual(baseline.permanent);
      const sample = (input: typeof baseline) => {
        const raid = startRaid(input, departure);
        const chest = rollRaidDrop(raid.save, { source: 'chest', uid: 'chest', tick: 5400, playerKill: false }, streams);
        return { run: raid.run, chest };
      };
      expect(sample(save!)).toEqual(sample(baseline));
    } finally { await restored.release(); }
  });
});

describe('V2 battlefield and Torment (01 section 8)', () => {
  it('scales real encounters and drop tiers, including the separate boss HP coefficients', () => {
    let previous = { maxHp: 0, damage: 0, quality: 0 };
    for (const tier of tiers) {
      const i = tier - 1;
      const stats = encounterStats(REGULAR_ENEMIES.slime, 'normal', tier, 'crypt', 0);
      expect(stats.maxHp).toBeCloseTo(32 * [1, 1.65, 2.7, 4.4, 7.2, 12][i], 8);
      expect(stats.damage).toBeCloseTo(6 * [1, 1.25, 1.55, 1.95, 2.45, 3.1][i], 8);
      const quality = TORMENTS[tier].dropMultiplier;
      expect(quality).toBe([1, 1.25, 1.6, 1.95, 2.35, 2.8][i]);
      expect(stats.maxHp).toBeGreaterThan(previous.maxHp);
      expect(stats.damage).toBeGreaterThan(previous.damage);
      expect(quality).toBeGreaterThan(previous.quality);
      previous = { ...stats, quality };
      const index = [1, 2, 2, 3, 4, 4][i];
      const boss = encounterStats(BOSS_DEFS[bosses[index - 1]], 'boss', tier, 'crypt', 10800 * index);
      expect(BOSS_DEFS[bosses[index - 1]].baseHp).toBe([2064, 3200, 4900, 7200][index - 1]);
      expect(boss.maxHp).toBeCloseTo([4232.46, 20064, 32832, 85983.05, 377395.20, 628992][i], 2);
    }
  });

  it.each(arenas)('%s has legal pillars, a reachable exit and disjoint spawns', (arena: ArenaId) => {
    const layout = createArenaLayout(arena);
    expect(layout).toMatchObject({ id: arena, min: -50, max: 50, spawn: { x: 0, z: 0 } });
    expect(layout.pillars).toHaveLength(8);
    const occupied: GroundDisk[] = [{ ...layout.spawn, radius: 0.4 }];
    function reserve(disk: GroundDisk) {
      expect(Math.max(Math.abs(disk.x), Math.abs(disk.z)) + disk.radius).toBeLessThanOrEqual(50);
      const clearance = Math.min(...occupied.map(p => Math.hypot(p.x - disk.x, p.z - disk.z) - p.radius));
      expect(clearance).toBeGreaterThanOrEqual(disk.radius - 1e-9);
      occupied.push(disk);
    }
    for (const p of layout.pillars) {
      expect(p.radius).toBe(1.4);
      reserve(p);
    }
    const d = 28 / Math.SQRT2;
    for (const [x, z] of [[12, 0], [-12, 0], [0, 12], [0, -12], [d, d], [-d, d], [d, -d], [-d, -d]]) {
      expect(layout.pillars.some(p => Math.hypot(p.x - x, p.z - z) < 1e-8)).toBe(true);
    }
    // Repeated identical draws force the deterministic placement fallback after a collision.
    for (const kind of ['extraction', 'boss', 'chest', ...Array<'enemy'>(12).fill('enemy')] as const) {
      const radius = kind === 'boss' ? 1.52 : 0.5;
      const disk = sampleArenaPosition(layout, layout.spawn, kind, half, occupied, radius);
      expect(disk, kind).not.toBeNull();
      expect(disk!.radius).toBe(kind === 'extraction' ? 3.2 : radius);
      const distance = Math.hypot(disk!.x, disk!.z);
      const [min, max] = { extraction: [6, 10], boss: [14, 18], chest: [6, 12], enemy: [12, 18] }[kind];
      expect(distance).toBeGreaterThanOrEqual(min - 1e-9);
      expect(distance).toBeLessThanOrEqual(max + 1e-9);
      reserve(disk!);
    }
  });

  it.each(arenas)('%s queues four distinct bosses and wraps only after the fourth', arena => {
    const interval = (arena === 'citadel' ? 150 : 180) * 60;
    for (let n = 0; n < 5; n++) {
      const tick = interval * (n + 1);
      expect(dueBoss(arena, tick - 1, n, false)).toBeNull();
      expect(dueBoss(arena, tick, n, true)).toBeNull();
      expect(dueBoss(arena, tick, n, false, tick)).toBeNull();
      expect(dueBoss(arena, tick + 1, n, false, tick))
        .toEqual({ serial: n + 1, bossId: bosses[n % 4], firstCycle: n < 4 });
    }
  });
});

describe('V2 settlement and star map (01 sections 8 to 10)', () => {
  it.each(['death', 'extracted'] as const)('settles four boss drops once on %s', async outcome => {
    let frame: RaidSimulationFrame | null = null;
    const openStore = isolatedStore(() => frame);
    const store = openStore();
    try {
      await store.open();
      expect(store.createNew(true)).toBe(true);
      const { save, run } = startRaid(store.snapshot!, departure);
      expect(store.commit(save, save.revision)).toBe(true);
      const raid = store.snapshot!;
      const drops: RaidSimulationFrame['drops'][number][] = [];
      for (let n = 0; n < 4; n++) {
        const tick = (n + 1) * 10800;
        const boss = dueBoss('crypt', tick, n, false)!;
        const bundle = rollRaidDrop(raid, { source: 'boss', playerKill: true, bossSerial: boss.serial,
          tick, uid: boss.bossId }, streams);
        expect(bundle.items.map(i => i.rarity)).toEqual(['blue', 'blue', 'blue']);
        drops.push({ bundle, collected: ['gold', 'shards'] });
        run.items.push(...bundle.items);
        run.currency.gold += bundle.gold;
        run.currency.shards += bundle.shards;
        run.progress.kills++;
        run.progress.firstCycleBosses.push(boss.serial);
        run.progress.allBossesDefeated.push(bosses.indexOf(boss.bossId) + 1);
      }
      const track = createRaidPortalTracker(raid);
      const layout = createArenaLayout(raid.activeRaid!.arena);
      const exit = sampleArenaPosition(layout, layout.spawn, 'extraction', () => 0.25)!;
      const player = { x: exit.x, z: exit.z };
      frame = { run, phase: 'combat', playerDead: false, player, pickup: null, portal: null, drops };
      const start = 13 * 3600;
      for (let tick = start; tick < start + 240; tick++) {
        run.tick = tick;
        frame.portal = track(tick, player, player, false);
        if (tick === start + 238) expect(store.commitRaidSettlement(run.raidId, 'extracted')).toBeNull();
      }
      expect(frame.portal?.complete).toBe(true);
      frame.playerDead = outcome === 'death';
      const receipt = store.commitRaidSettlement(run.raidId, 'extracted');
      expect(receipt, store.reason).toMatchObject({ outcome, unlocked: outcome === 'death' ? 1 : 2 });
      const settled = store.snapshot!;
      expect(store.commitRaidSettlement(run.raidId, 'extracted')).toEqual(receipt);
      expect(store.snapshot).toEqual(settled);
      if (outcome === 'death') {
        expect(settled.permanent).toEqual(createFreshSave().permanent);
        return;
      }
      const p = settled.permanent;
      expect(p.achievements).toMatchObject({ earned: [1, 10], claimed: [], kills: 4 });
      expect(p.currency).toEqual({ gold: 400, shards: 20, embers: 0, crystals: 0 });
      expect(p.stash).toHaveLength(12);
      expect(store.commitSanctuary({ kind: 'salvage', uids: p.stash.map(i => i.uid) }, settled.revision, 'sell')).toBe(true);
      expect(store.snapshot!.permanent.currency).toEqual({ gold: 1120, shards: 116, embers: 60, crystals: 0 });
      const magnet = { kind: 'buyNode', id: 'magnet' } as const;
      expect(store.commitSanctuary(magnet, store.snapshot!.revision, 'short')).toBe(false);
      expect(store.commitSanctuary({ kind: 'claim', id: 1 }, store.snapshot!.revision, 'first')).toBe(true);
      expect(store.commitSanctuary(magnet, store.snapshot!.revision, 'buy')).toBe(true);
      expect(store.commitSanctuary({ kind: 'claim', id: 10 }, store.snapshot!.revision, 'four')).toBe(true);
      expect(store.commitSanctuary({ kind: 'claim', id: 10 }, store.snapshot!.revision, 'twice')).toBe(false);
      const after = store.snapshot!.permanent;
      expect(after.currency).toEqual({ gold: 1120, shards: 116, embers: 280, crystals: 4 });
      expect(computeStats({ meta: after.meta, petId: after.selectedPetId }).utility.pickupRadius).toBe(4.5);
    } finally { await store.release(); }
  });

  it('matches extraction-conditioned salvage and the non-paragon progression budget', () => {
    const sample = expectedSalvage({ normal: 280, enhanced: 27, elite: 12, chest: 4, boss: 2 }, 18, 3, 0.2);
    expect(sample.keep).toBeCloseTo(79.16, 2);
    expect(sample.duplicates).toBeCloseTo(83.48, 2);
    expect(sample.all).toBeCloseTo(127.09, 2);
    expect(sample.crystals).toBeCloseTo(1.16, 8);
    let save = createFreshSave();
    save.permanent.currency = { gold: 0, shards: 0, embers: 25220, crystals: 135 };
    expect(() => sanctuaryAction(save, { kind: 'buyNode', id: 'duo' })).toThrow();
    for (const tier of ['beginner', 'forbidden'] as const) {
      if (tier === 'forbidden') save.permanent.highestTorment = 3;
      const nodes = META_TREE.filter(n => n.tier === tier);
      expect(nodes).toHaveLength(7);
      for (const node of nodes) {
        for (const _price of node.costs) save = sanctuaryAction(save, { kind: 'buyNode', id: node.id });
        expect(() => sanctuaryAction(save, { kind: 'buyNode', id: node.id })).toThrow();
      }
      expect(save.permanent.currency.embers).toBe(tier === 'beginner' ? 10300 : 0);
    }
    expect(save.permanent.currency.crystals).toBe(0);
    expect(computeStats({ meta: save.permanent.meta }).utility)
      .toMatchObject({ pickupRadius: 7, bagCapacity: 30, extractionTicks: 144 });
    expect(ACHIEVEMENTS).toHaveLength(16);
    expect(ACHIEVEMENTS.reduce(([e, c], a) => [e + a.reward.embers, c + a.reward.crystals], [0, 0]))
      .toEqual([3170, 44]);
    expect([Math.ceil(10300 / sample.keep), Math.ceil(135 / sample.crystals)]).toEqual([131, 117]);
  });
});

it('keeps all seven raw VFX primitives out of the production manager (03 section 1)', () => {
  expect(vfxSource.trim()).not.toBe('');
  const forbidden = /\b(?:Octahedron|Sphere|Cone|Cylinder|Torus|Box|Icosahedron)Geometry\b/g;
  const violations = vfxSource.split(/\r?\n/).flatMap((line, i) =>
    (line.match(forbidden) ?? []).map(name => name + ' at line ' + (i + 1)));
  expect(violations).toEqual([]);
});
