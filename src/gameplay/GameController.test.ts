import { expect, it } from 'vitest';
import type { CommandKind, FloatingTextEvent, HudSnapshot, Torment, Vec2 } from '../types/game';
import { LEGENDARIES, MODULE_BY_ID } from '../data';
import { createFreshSave, SAVE_KEY, type LockPort, type StorageLike } from '../systems';
import { BootSession, GameController, type GameControllerOptions } from './index';

function fixture(seed = 73, pet?: 'pet-0' | 'pet-2' | 'pet-5', onHud?: (hud: HudSnapshot) => void, torment: Torment = 1) {
  const disk = new Map<string, string>();
  if (pet || torment > 1) {
    const save = createFreshSave();
    save.revision = 1;
    save.permanent.highestTorment = torment;
    if (pet) {
      save.permanent.unlockedPets.push(pet);
      save.permanent.selectedPetId = pet;
    }
    disk.set(SAVE_KEY, JSON.stringify(save));
  }
  let fail = false, serial = 0, interruptReadback = false, unreadable = false;
  const storage: StorageLike = {
    getItem(key) {
      if (unreadable && key === SAVE_KEY) {
        unreadable = false;
        throw new Error('readback unavailable');
      }
      return disk.get(key) ?? null;
    },
    setItem(key, bytes) {
      if (fail && key === SAVE_KEY) throw new Error('quota');
      disk.set(key, bytes);
      if (interruptReadback && key === SAVE_KEY) {
        interruptReadback = false;
        unreadable = true;
      }
    },
  };
  let owned = false;
  const locks: LockPort = {
    async request(_name, _options, hold) {
      if (owned) return hold(null);
      owned = true;
      try { await hold({}); } finally { owned = false; }
    },
  };
  async function open(engine?: GameControllerOptions['engine'], fromHistory = false) {
    const session = await BootSession.boot(storage, locks, fromHistory);
    const game = new GameController(session, { seed: () => seed, onHud, engine });
    const send = (kind: CommandKind, payload = {}, requestId = 'test-' + ++serial) => {
      const { sessionId, raidId, revision } = game.hud();
      const receipt = game.dispatch({ kind, requestId, sessionId, raidId, revision, payload });
      if (!receipt.ok) throw new Error(kind + ' ' + receipt.reason);
      return receipt;
    };
    return { game, send };
  }
  async function depart(engine?: GameControllerOptions['engine']) {
    const client = await open(engine);
    if (client.game.phase === 'boot') client.send('newSave', { confirmed: true });
    client.send('depart', { arena: 'crypt', torment });
    client.game.frame(0);
    return client;
  }
  return { open, depart, saved: () => disk.get(SAVE_KEY), failWrite: (value: boolean) => { fail = value; },
    failNextReadback: () => { interruptReadback = true; } };
}

type Client = Awaited<ReturnType<ReturnType<typeof fixture>['open']>>;
function choose({ send }: Client, hud: HudSnapshot) {
  const offer = hud.levelUpOffer!;
  const power = offer.choices.findIndex(c => c.kind === 'stat' && c.stat === 'spellPower');
  const stat = offer.choices.findIndex(c => c.kind === 'stat');
  send('choose', { offerId: offer.offerId, generation: offer.generation, index: power >= 0 ? power : Math.max(0, stat) });
}

function unlockReaction(client: Client, hud: HudSnapshot) {
  const offer = hud.levelUpOffer!;
  const eligible = ['core_tidebolt', 'core_rain', 'core_icelance', 'core_chainlightning', 'core_frostnova',
    'core_thunderpillar', 'sum_skelmage', 'sum_turret', 'core_orbitblades'];
  const index = offer.choices.findIndex(c => c.kind === 'module' && eligible.includes(c.id));
  if (index < 0) return choose(client, hud);
  const { game, send } = client;
  send('choose', { offerId: offer.offerId, generation: offer.generation, index });
  if (game.phase !== 'combat') return;
  send('pause');
  game.visit('links');
  const run = game.readView().run!;
  const links = run.links.map(link => ({ ...link, slots: [...link.slots] }));
  const empty = links.find(link => !link.slots.length);
  if (empty) {
    empty.slots.push(run.pool.find(m => m.uid === 'upgrade:' + offer.offerId)!);
    send('editLinks', { links });
  }
  send('resume');
}

function orbit(p: Vec2, target: Vec2, radius: number, angle: number) {
  return { x: target.x + Math.cos(angle) * radius - p.x, z: target.z + Math.sin(angle) * radius - p.z };
}

it('extracts a new save through actual auto-casts, ground pickups, level choices and continuous portal defense', async () => {
  const f = fixture(), client = await f.depart();
  const { game, send } = client;
  send('blink');
  let picked = false, killed = false, progress = 0, angle = 0;
  for (let frame = 1; frame <= 2800 && game.phase !== 'result'; frame++) {
    const hud = game.hud();
    if (hud.phase === 'levelUp') { unlockReaction(client, hud); continue; }
    if (hud.phase === 'fullBag') { send('decline', { uid: hud.fullBagOffer!.candidate.uid }); continue; }
    if (hud.phase !== 'combat') throw new Error(hud.phase + ' ' + hud.readOnlyReason);
    const { player, portal } = game.world()!;
    killed ||= hud.kills > 0;
    picked ||= hud.currency.gold > 0 && hud.xp > 0;
    let dir = orbit(player, { x: 0, z: 0 }, 7, Math.atan2(player.z, player.x) + 0.32);
    if (portal.active) {
      progress = Math.max(progress, portal.progress);
      const dx = portal.x - player.x, dz = portal.z - player.z;
      dir = Math.hypot(dx, dz) > 2.7 ? { x: dx, z: dz } : orbit(player, portal, 2.4, angle += 0.16);
    }
    const length = Math.max(1, Math.hypot(dir.x, dir.z));
    send('move', { x: dir.x / length, z: dir.z / length });
    game.frame(frame * 5000 / 60);
  }
  const result = game.readView().save!.lastSettlement;
  expect(killed && picked).toBe(true);
  expect(result?.outcome, JSON.stringify({ progress, hud: game.hud() })).toBe('extracted');
  expect(progress).toBeGreaterThan(0.95);
  expect(result!.currency.gold).toBeGreaterThan(0);
  expect(game.hud().tutorial.step).toBe(5);
  send('return');
  game.visit('forge');
  game.visit('stars');
  game.frame(250000);
  const expected = game.readView().save!;
  expect(expected.tutorial).toMatchObject({ active: false, completed: true, stepsDone: [1, 2, 3, 4, 5] });
  expect(expected.permanent.achievements.kills).toBeGreaterThan(0);
  expect(expected.permanent.currency).toEqual(result!.currency);
  await game.dispose();
  const reloaded = await f.open();
  expect(reloaded.game.readView().save).toEqual(expected);
  await reloaded.game.dispose();
}, 30000);

it('lets live enemies kill the mage and reloads without crediting picked currency', async () => {
  const f = fixture(), client = await f.depart();
  const { game } = client;
  let picked = false;
  for (let frame = 1; frame < 1000 && game.phase !== 'result'; frame++) {
    const hud = game.hud();
    if (hud.phase === 'levelUp') choose(client, hud);
    picked ||= hud.currency.gold > 0 && hud.kills > 0;
    game.frame(frame * 5000 / 60);
  }
  expect(picked).toBe(true);
  const save = game.readView().save!;
  expect(save.lastSettlement?.outcome).toBe('death');
  expect(game.hud().lastRecap).toMatchObject({ damageWindowSeconds: 5, recentDamage: expect.arrayContaining([
    { source: expect.any(String), amount: expect.any(Number) },
  ]) });
  expect(game.hud().lastRecap).toEqual(game.readView().settlement?.recap);
  expect(f.saved()).not.toContain('"recentDamage"');
  expect(save.permanent.currency.gold).toBe(0);
  expect(save.activeRaid).toBeNull();
  await game.dispose();
  const next = await f.open();
  expect(next.game.readView().save).toEqual(save);
  await next.game.dispose();
});

it('ranks five seconds of actual health loss, excluding old hits, shield absorption and overkill', async () => {
  const { game } = await fixture().depart();
  const raid = game['raid']!;
  const owner = { kind: 'enemy', faction: 'enemy', ownerId: 'foe', casterId: 'foe', sourceId: 'shot' } as const;
  const hit = (amount: number, cause: string) =>
    raid['hit'](owner, raid.player, amount * (100 + raid.player.armor) / 100, 'physical', false, undefined, cause);
  hit(10, '早先受击');
  raid.run.tick = 1;
  raid.player.shield = raid.run.shield = 10;
  hit(10, '护盾完全吸收');
  hit(10, '地精');
  raid.run.tick = 299;
  hit(20, '地精');
  hit(1000, '野猪');
  game['tick']();
  expect(game.phase).toBe('result');
  expect(game.hud().lastRecap).toMatchObject({ causeOfDeath: '野猪', damageWindowSeconds: 5,
    recentDamage: [{ source: '野猪', amount: 80 }, { source: '地精', amount: 30 }] });
  await game.dispose();
});

it('does not recover in a second tab and settles an interrupted raid exactly once on next boot', async () => {
  const f = fixture(), { game } = await f.depart();
  for (let i = 1; i <= 100; i++) game.frame(i * 5000 / 60);
  expect(game.hud().currency.gold).toBeGreaterThan(0);
  const raidId = game.hud().raidId;
  const second = await f.open();
  expect(second.game.phase).toBe('readonly');
  expect(second.game.hud().raidId).toBe(raidId);
  await second.game.dispose();
  await game.dispose();
  const recovery = await f.open();
  const saved = recovery.game.readView().save!;
  expect(recovery.game.phase).toBe('result');
  expect(saved.lastSettlement).toMatchObject({ outcome: 'interrupted', raidId });
  expect(saved.permanent.currency.gold).toBe(0);
  await recovery.game.dispose();
  const again = await f.open();
  expect(again.game.readView().save).toEqual(saved);
  await again.game.dispose();
});

it.each(['observer', 'sanctuary', 'previous raid'])('keeps a cached %s tab from settling another session', async origin => {
  const f = fixture();
  let cached: Client, writer: Client;
  if (origin === 'observer') {
    writer = await f.depart();
    cached = await f.open();
    expect(cached.game.phase).toBe('readonly');
    cached.game['hide']();
  } else {
    cached = await f.open();
    cached.send('newSave', { confirmed: true });
    if (origin === 'previous raid') cached.send('depart', { arena: 'crypt', torment: 1 });
    cached.game['hide']();
    await cached.game['releasing'];
    writer = await f.open();
    if (origin === 'previous raid') writer.send('return');
    writer.send('depart', { arena: 'crypt', torment: 1 });
  }
  writer.game.frame(0);
  writer.game.frame(100);
  writer.game['hide']();
  await writer.game['releasing'];
  const bytes = f.saved(), before = writer.game.readView();
  await cached.game['restorePage']();
  expect(f.saved()).toBe(bytes);
  expect(cached.game.phase).toBe('readonly');
  expect(cached.game.readView().run).toBeNull();
  await writer.game['restorePage']();
  expect(writer.game.phase).toBe('paused');
  expect(writer.game.readView()).toEqual(before);
  writer.send('resume');
  writer.game.frame(60000);
  expect(writer.game.hud().tick).toBe(before.run!.tick + 1); // one previously accumulated tick
  await cached.game.dispose();
  await writer.game.dispose();
});

it('opens an evicted history entry read-only while the original raid is cached', async () => {
  const f = fixture(), writer = await f.depart();
  writer.game['hide']();
  await writer.game['releasing'];
  const bytes = f.saved();
  const observer = await f.open(undefined, true);
  expect(observer.game.phase).toBe('readonly');
  expect(f.saved()).toBe(bytes);
  await writer.game['restorePage']();
  writer.send('resume');
  expect(writer.game.phase).toBe('combat');
  await observer.game.dispose();
  await writer.game.dispose();
});

it('allows a history entry with no active marker to depart and resume its own raid', async () => {
  const f = fixture(), client = await f.open(undefined, true);
  client.send('newSave', { confirmed: true });
  client.send('depart', { arena: 'crypt', torment: 1 });
  client.game['hide']();
  await client.game['restorePage']();
  expect(client.game.phase).toBe('paused');
  client.send('resume');
  await client.game.dispose();
});

it.each([false, true])('collects every loose drop behind the first full-bag item (extraction: %s)', async extracting => {
  const f = fixture(73, undefined, undefined, 6), client = await f.depart();
  const { game } = client, raid = game['raid']!;
  // Stage an open window and six earned chests. Use real rolls, contact sorting, ledger and settlement.
  raid.run.tick = 32401;
  raid.horde.spawn(raid.run.tick);
  const center = raid.layout.extraction!;
  raid.player.positionXZ = { ...center };
  raid.index.upsert(raid.player);
  for (let i = 1; i <= 6; i++) {
    raid.loot.drop(raid.save, raid.run, { uid: 'box-' + i, tick: i * 5400, source: 'chest', playerKill: false }, center);
  }
  game.frame(17);
  expect(game.hud()).toMatchObject({ phase: 'combat', bagCount: 12, bagUsed: 12, currency: { gold: 120 } });
  const batch = game.hud().pickupFeed!;
  expect(batch.filter(n => n.kind === 'equipment').map(n => n.bagUsed)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  expect(batch.filter(n => n.kind === 'module')).toHaveLength(6);
  if (extracting) {
    for (let held = 1; held < raid.stats.utility.extractionTicks - 1; held++) {
      raid.run.tick++;
      expect(raid.advancePortal()).toBe(false);
    }
  }
  // For the non-extracting case leave the circle, keeping all drops in contact at the new position.
  const at = extracting ? center : { x: center.x + 3.21, z: center.z };
  raid.player.positionXZ = { ...at };
  raid.index.upsert(raid.player);
  // T6 bosses always drop a crystal. Position equipment ahead of both piles of currency.
  for (const serial of [1, 2]) {
    raid.loot.drop(raid.save, raid.run, { uid: 'boss-' + serial, tick: raid.run.tick - 2 + serial,
      source: 'boss', bossSerial: serial, playerKill: true },
      { x: at.x + 0.32 + serial - 1, z: at.z + 0.06 });
  }
  const first = raid.loot.contacts(at, raid.stats.utility)[0];
  expect(first.kind).toBe('equipment');
  game.frame(34);
  const payout = { gold: 320, shards: 10, crystals: 2, embers: 0 };
  expect(raid.run.currency).toEqual(payout);
  expect(raid.run.pool).toHaveLength(10);
  expect(raid.run.level).toBe(5);
  expect(raid.loot.contacts(at, raid.stats.utility).map(d => d.kind)).toEqual(Array(6).fill('equipment'));
  if (extracting) {
    const saved = game.readView().save!;
    expect(game.phase).toBe('result');
    expect(saved.lastSettlement).toMatchObject({ outcome: 'extracted', currency: payout });
    expect(saved.permanent.currency).toEqual(payout);
    expect(saved.permanent.stash).toHaveLength(12);
    expect(game.hud().lastRecap).toMatchObject({ allBossesDefeated: [1, 2], reactions: raid.run.progress.reactions });
  } else {
    expect(game.phase).toBe('levelUp');
    for (let level = 2; level <= 5; level++) choose(client, game.hud());
    expect(game.phase).toBe('fullBag');
    expect(game.hud().fullBagOffer?.candidate.uid).toBe(first.uid);
  }
  await game.dispose();
});

it('publishes both confirmed legendaries and the module from a single real chest in the same tick', async () => {
  const seen: HudSnapshot[] = [];
  const { game } = await fixture(4934, undefined, hud => seen.push(hud)).depart();
  const raid = game['raid']!;
  raid.run.tick = 5400;
  raid.loot.drop(raid.save, raid.run, { uid: 'box', tick: 5400, source: 'chest', playerKill: false }, raid.player.positionXZ);
  const before = game.hud();
  expect(before.pickupFeed).toEqual([]);
  const cursors = new Map(raid.streams.cursors);
  game['collect'](raid.loot.contacts(raid.player.positionXZ, raid.stats.utility));
  game.publish();
  const hud = seen.at(-1)!, feed = hud.pickupFeed!;
  expect(hud).toMatchObject({ bagUsed: 2, protectedCount: 2, volatileCount: 0 });
  expect(raid.streams.cursors).toEqual(cursors);
  expect(before.pickupFeed).toEqual([]);
  expect(feed.map(n => n.seq)).toEqual([1, 2, 3]);
  expect(feed.every(n => n.sessionId === hud.sessionId && n.raidId === hud.raidId && n.tick === 5400)).toBe(true);
  const gear = feed.filter(n => n.kind === 'equipment');
  expect(gear.map(n => n.bagUsed)).toEqual([1, 2]);
  expect(new Set(gear.map(n => n.requestId)).size).toBe(2);
  for (const { item } of raid.save.activeRaid!.protected) {
    expect(gear).toContainEqual(expect.objectContaining({ uid: item.uid, displayId: item.legendaryId, rarity: 'gold',
      label: LEGENDARIES.find(l => l.id === item.legendaryId)!.name, source: 'player', protection: 'soul' }));
  }
  const module = raid.run.pool[0];
  expect(feed).toContainEqual(expect.objectContaining({ kind: 'module', uid: module.uid, source: 'player',
    displayId: module.id, label: MODULE_BY_ID[module.id].name }));
  expect(game.hud().pickupFeed).toBe(feed);
  expect(Object.isFrozen(feed) && feed.every(Object.isFrozen)).toBe(true);
  await game.dispose();
});

it('withholds the first soul notice on unknown write and resumes the rest of the same tick exactly once', async () => {
  const f = fixture(4934), { game, send } = await f.depart();
  const raid = game['raid']!;
  raid.run.tick = 5400;
  raid.loot.drop(raid.save, raid.run, { uid: 'box', tick: 5400, source: 'chest', playerKill: false }, raid.player.positionXZ);
  f.failNextReadback();
  game['collect'](raid.loot.contacts(raid.player.positionXZ, raid.stats.utility));
  const id = game.readView().pendingRequestId!;
  expect(JSON.parse(f.saved()!).activeRaid.protected).toHaveLength(1);
  expect(game.hud()).toMatchObject({ phase: 'committing', pickupFeed: [], bagUsed: 0 });
  expect(() => send('retry', {}, 'wrong-receipt')).toThrow();
  expect(game.hud().pickupFeed).toEqual([]);
  send('retry', {}, id);
  const hud = game.hud();
  expect(hud).toMatchObject({ phase: 'paused', tick: 5400, bagUsed: 2, protectedCount: 2 });
  expect(hud.pickupFeed!.map(n => n.kind)).toEqual(['equipment', 'equipment', 'module']);
  expect(hud.pickupFeed![0].requestId).toBe(id);
  expect(() => send('retry', {}, id)).toThrow();
  expect(game.hud().pickupFeed).toBe(hud.pickupFeed);
  expect(JSON.parse(f.saved()!).activeRaid.protected).toHaveLength(2);
  await game.dispose();
});

it('reports the actual collecting pet and never treats a ground candidate as an acquisition', async () => {
  const { game } = await fixture(73, 'pet-0').depart();
  const raid = game['raid']!;
  raid.run.tick = 5400;
  raid.loot.drop(raid.save, raid.run, { uid: 'pet-box', tick: 5400, source: 'chest', playerKill: false }, { x: 6, z: 0 });
  const item = game.world()!.lootDrops.find(d => d.kind === 'equipment' && ['green', 'blue'].includes(d.rarity!))!;
  Object.assign(raid.loot.petPosition, { x: item.x, z: item.z });
  game.frame(17);
  expect(game.hud().pickupFeed).toEqual([expect.objectContaining({ source: 'pet', uid: item.uid, label: item.label,
    protection: 'volatile', bagUsed: 1, bagCapacity: 12 })]);
  expect(game.hud().equipped).toEqual({});
  await game.dispose();
});

it('assigns a new event to a displaced item on re-entry and records each successful swap once', async () => {
  const { game, send } = await fixture().depart();
  const raid = game['raid']!;
  raid.run.tick = 37800;
  for (let i = 1; i <= 7; i++) raid.loot.drop(raid.save, raid.run,
    { uid: 'box-' + i, tick: i * 5400, source: 'chest', playerKill: false }, raid.player.positionXZ);
  game['collect'](raid.loot.contacts(raid.player.positionXZ, raid.stats.utility));
  const hud = game.hud(), { candidate, replaceableUids } = hud.fullBagOffer!;
  expect(hud.pickupFeed!.some(n => n.uid === candidate.uid)).toBe(false);
  const replaceUid = replaceableUids[0];
  send('swap', { uid: candidate.uid, replaceUid }, 'swap-1');
  expect(game.hud().pickupFeed!.at(-1)).toMatchObject({ source: 'swap', requestId: 'swap-1', uid: candidate.uid, bagUsed: 12 });
  expect(raid.loot.contacts(raid.player.positionXZ, raid.stats.utility).some(d => d.uid === replaceUid)).toBe(false);
  raid.loot.contacts({ x: 15, z: 15 }, raid.stats.utility);
  const reentered = raid.loot.contacts(raid.player.positionXZ, raid.stats.utility).find(d => d.uid === replaceUid)!;
  game['collect']([reentered]);
  send('swap', { uid: replaceUid, replaceUid: replaceableUids[1] }, 'swap-2');
  const notices = game.hud().pickupFeed!.filter(n => n.uid === replaceUid);
  expect(notices.map(n => n.source)).toEqual(['player', 'swap']);
  expect(notices[1].seq).toBeGreaterThan(notices[0].seq);
  expect(game.hud().bagUsed).toBe(12);
  await game.dispose();
});

it.each([0, 1])('counts the current portal tick exactly once when entering %i ticks late', async late => {
  const { game } = await fixture().depart();
  const raid = game['raid']!, end = 13200;
  raid.run.tick = end - 240 + late;
  raid.horde.spawn(raid.run.tick);
  raid.player.positionXZ = { ...raid.layout.extraction! };
  for (let i = 1; raid.run.tick < end; raid.run.tick++, i++) {
    expect(raid.advancePortal()).toBe(i === 240);
    expect(game.hud().portal).toMatchObject({ active: true, heldTicks: i, requiredTicks: 240,
      windowEndExclusive: end, nextOpenTick: 18000, canFinish: !late });
  }
  raid.horde.spawn(end);
  expect(raid.advancePortal()).toBe(false);
  expect(game.world()!.portal).toMatchObject({ active: false, heldTicks: 0, progress: 0, nextOpenTick: 18000 });
  await game.dispose();
});

it('keeps pending choices through a continuous hold and pause, then offers them in order on leaving', async () => {
  const { game, send } = await fixture().depart();
  const raid = game['raid']!;
  raid.run.tick = 10800;
  raid.horde.spawn(raid.run.tick);
  raid.player.positionXZ = { ...raid.layout.extraction! };
  raid.index.upsert(raid.player);
  raid.addXp(135);
  game['finishTick']();
  expect(game.hud()).toMatchObject({ phase: 'combat', levelUpOffer: null, portal: { heldTicks: 1 } });
  expect(raid.run.pendingChoices).toEqual([2, 3]);
  send('pause');
  send('resume');
  expect(game.phase).toBe('combat');
  expect(raid.streams.cursors.has('upgrade')).toBe(false);
  raid.player.positionXZ = { x: 0, z: 0 };
  raid.run.tick++;
  game['finishTick']();
  expect(game.hud()).toMatchObject({ phase: 'levelUp', levelUpOffer: { level: 2 }, portal: { heldTicks: 0 } });
  const offer = game.hud().levelUpOffer!, index = offer.choices.findIndex(c => c.kind === 'module');
  const choice = offer.choices[index];
  if (choice.kind !== 'module') throw new Error('expected a module');
  send('choose', { offerId: offer.offerId, generation: offer.generation, index }, 'choose-2');
  expect(game.hud().pickupFeed).toEqual([expect.objectContaining({ source: 'levelUp', requestId: 'choose-2',
    uid: 'upgrade:' + offer.offerId, kind: 'module', displayId: choice.id, label: MODULE_BY_ID[choice.id].name })]);
  expect(game.hud().levelUpOffer?.level).toBe(3);
  choose({ game, send }, game.hud());
  expect(game.phase).toBe('combat');
  await game.dispose();
});

it('distinguishes a destroyed seal, stagger and a real boss kill on the floating text port', async () => {
  const text: FloatingTextEvent[] = [];
  const { game } = await fixture().depart({
    setPaused() {}, applySettings() {}, emitVfx() {}, emitFloatingText(e) { text.push(e); }, render() {}, dispose() {},
  });
  const raid = game['raid']!;
  raid.run.tick = 10800;
  raid.horde.spawn(raid.run.tick);
  const boss = raid.horde.entities.find(u => u.kind === 'boss')!, part = raid.horde.entities.find(u => u.kind === 'part')!;
  const owner = { faction: 'ally', ownerId: 'hero-4', casterId: 'hero-4', sourceId: 'starter', kind: 'player' } as const;
  raid['hit'](owner, part, 100000, 'fire', false);
  expect(game.hud().bossHud).toMatchObject({ hpRatio: 1, thresholds: [0.7, 0.35] });
  expect(text.filter(t => t.kind === 'break').map(t => t.recipeLabel)).toEqual(['封印石卫已破坏']);
  raid.run.tick += 240;
  raid.horde.poise(boss, 100, raid.run.tick);
  raid['hit'](owner, boss, 100000, 'fire', false);
  expect(text.filter(t => t.kind === 'break').map(t => t.recipeLabel)).toEqual(['封印石卫已破坏', '首领破韧', '首领击败']);
  await game.dispose();
});

it('bounds mutation history and retains no inspections or volume previews across 20 raids', async () => {
  const { game, send } = await fixture().open();
  send('newSave', { confirmed: true });
  const baseline = game['processed'].size;
  for (let i = 0; i < 20; i++) {
    for (let q = 0; q < 25; q++) {
      send('inspect');
      send('previewVolume', { volume: 0.5 });
    }
    expect(game['processed'].size).toBe(baseline);
    send('depart', { arena: 'crypt', torment: 1 });
    for (let k = 0; k < 70; k++) send('move', { x: 0, z: 1 });
    expect(game['processed'].size).toBeLessThanOrEqual(64);
    send('move', { x: 0, z: 0 }, 'once-' + i);
    expect(() => send('move', { x: 1, z: 0 }, 'once-' + i)).toThrow();
    send('pause');
    send('abandon', { confirmed: true });
    send('return');
    expect(game['processed'].size).toBe(baseline);
  }
  await game.dispose();
});

it('freezes the same volatile raid through repeated graphics loss, including queued input and clock credit', async () => {
  const f = fixture(), { game, send } = await f.depart();
  for (let i = 1; i <= 100; i++) game.frame(i * 5000 / 60);
  expect(game.hud().currency.gold).toBeGreaterThan(0);
  send('blink');
  game.frame(8500);
  send('move', { x: 1, z: 0 });
  send('blink');
  const before = game.readView(), player = game.world()!.player, bytes = f.saved(), backlog = game.backlog;
  expect(backlog).toBeGreaterThan(0);
  game.pauseForGraphics();
  game.pauseForGraphics();
  game.frame(500000);
  expect(game.phase).toBe('paused');
  expect(() => send('resume')).toThrow();
  expect(() => send('abandon', { confirmed: true })).toThrow();
  expect(game.readView()).toEqual(before);
  expect(f.saved()).toBe(bytes);
  expect(game.backlog).toBe(backlog);
  game.continueAfterGraphics();
  game.frame(600000);
  expect(game.phase).toBe('combat');
  expect(game.backlog).toBe(backlog - 5);
  expect(game.hud()).toMatchObject({ tick: before.run!.tick + 5, raidId: before.run!.raidId,
    blinkCharges: before.run!.blinkCharges });
  expect(game.world()!.player).toMatchObject({ x: player.x, z: player.z });
  send('pause');
  game.pauseForGraphics();
  game.continueAfterGraphics();
  expect(game.phase).toBe('paused');
  await game.dispose();
});

it('prepares the selected party and arena, and routes accepted UI, chest, gold and level cues', async () => {
  const prepared: string[][] = [], sounds: string[] = [];
  const { game, send } = await fixture(73, 'pet-2').depart({
    async prepare(ids) { prepared.push([...ids]); },
    audio: { playSfx: id => sounds.push(id), playUi: id => sounds.push('ui/' + id) },
    setPaused() {}, applySettings() {}, emitVfx() {}, emitFloatingText() {}, render() {}, dispose() {},
  });
  expect(prepared).toEqual([['hero-4', 'pet-2', 'enemy-0_slime', 'enemy-3_goblin', 'enemy-2_ghost', 'enemy-stone-beetles']]);
  send('pause');
  send('inspect');
  send('previewVolume', { volume: 0.5 });
  send('resume');
  expect(sounds).toEqual(['ui/sfx_ui_click', 'ui/sfx_ui_panel_open', 'ui/sfx_ui_panel_close']);
  const raid = game['raid']!;
  raid.run.tick = 5400;
  raid.horde.spawn(raid.run.tick);
  raid.player.positionXZ = { ...raid.layout.chests[0] };
  raid.index.upsert(raid.player);
  game.frame(17);
  game.frame(34);
  expect(sounds.slice(3)).toEqual(['sfx_chest_open', 'sfx_gold_collect']);
  for (const uid of ['first', 'second'])
    raid.loot.drop(raid.save, raid.run, { uid, tick: raid.run.tick, source: 'elite', playerKill: true }, raid.player.positionXZ);
  game.frame(51);
  expect(game.phase).toBe('levelUp');
  expect(sounds.at(-1)).toBe('ui/sfx_level_up');
  game.pauseForGraphics();
  game.continueAfterGraphics();
  expect(game.phase).toBe('levelUp');
  expect(sounds.filter(id => id === 'ui/sfx_level_up')).toHaveLength(1);
  await game.dispose();
});

it('retains five-step backlog, resets resume time, and never executes a canceled blink', async () => {
  const { game, send } = await fixture().depart();
  send('move', { x: 1, z: 1 });
  game.frame(1000);
  expect(game.hud().tick).toBe(5);
  expect(game.backlog).toBe(55);
  const before = game.world()!.player;
  expect(Math.hypot(before.x, before.z)).toBeCloseTo(0.45);
  send('blink');
  send('pause');
  send('tutorial', { action: 'skip' });
  game.frame(50000);
  expect(game.hud().tick).toBe(5);
  send('resume');
  game.frame(60000);
  expect(game.hud().tick).toBe(10);
  expect(game.backlog).toBe(50);
  expect(game.hud().blinkCharges).toBe(2);
  send('blink');
  game.frame(60001);
  expect(game.hud().blinkCharges).toBe(1);
  expect(game.world()!.player.x - before.x).toBeCloseTo(5.2 / Math.sqrt(2));
  expect(game.hud().tutorial.skipped).toBe(true);
  await game.dispose();
});

it('limits routine HUD publication to ten per second and publishes inputs and pause immediately', async () => {
  const seen: HudSnapshot[] = [];
  const { game, send } = await fixture(73, undefined, hud => seen.push(hud)).depart();
  seen.length = 0;
  for (let ms = 1; ms < 1000; ms++) game.frame(ms);
  expect(seen.map(h => h.tick)).toEqual([6, 12, 18, 24, 30, 36, 42, 48, 54]);
  send('move', { x: 0, z: -1 });
  expect(seen.at(-1)?.tick).toBe(59);
  send('pause');
  expect(seen.at(-1)?.phase).toBe('paused');
  await game.dispose();
});

it('retries the original frozen settlement after a failed write without simulating another hit', async () => {
  const f = fixture(), { game, send } = await f.depart();
  f.failWrite(true);
  for (let i = 1; i < 350 && game.phase === 'combat'; i++) game.frame(i * 5000 / 60);
  expect(game.phase).toBe('committing');
  const view = game.readView();
  expect(view.save?.lastSettlement).toBeNull();
  game.frame(99000);
  expect(game.hud().tick).toBe(view.run!.tick);
  f.failWrite(false);
  send('retry', {}, view.pendingRequestId!);
  expect(game.readView().save?.lastSettlement?.outcome).toBe('death');
  await game.dispose();
});

it('keeps an unconfirmed soul pickup on the ground and protects exactly once after retry and interruption', async () => {
  // This seed produces a special item on the first natural roll. No injected drops or modified odds.
  const f = fixture(96308), { game, send } = await f.depart();
  f.failWrite(true);
  for (let i = 1; i < 400 && game.phase === 'combat'; i++) {
    const { player, lootDrops } = game.world()!;
    const gear = lootDrops.find(d => d.kind === 'equipment');
    if (gear) {
      const dx = gear.x - player.x, dz = gear.z - player.z, length = Math.max(1, Math.hypot(dx, dz));
      send('move', { x: dx / length, z: dz / length });
    }
    game.frame(i * 5000 / 60);
  }
  expect(game.phase).toBe('committing');
  const pending = game.readView();
  const gear = game.world()!.lootDrops.find(d => d.kind === 'equipment')!;
  expect(gear?.rarity).toMatch(/^(gold|rainbow)$/);
  expect(pending.save!.activeRaid!.protected).toEqual([]);
  expect(game.hud().pickupFeed).toEqual([]);
  expect(game.hud().bagCount).toBe(0);
  f.failWrite(false);
  send('retry', {}, pending.pendingRequestId!);
  expect(game.world()!.lootDrops.some(d => d.uid === gear.uid)).toBe(false);
  expect(game.hud().bagCount).toBe(1);
  expect(game.hud().protectedCount).toBe(1);
  expect(game.hud().pickupFeed).toEqual([expect.objectContaining({ uid: gear.uid,
    protection: 'soul', requestId: pending.pendingRequestId, source: 'player', bagUsed: 1, bagCapacity: 12 })]);
  expect(game.readView().save!.activeRaid!.protected[0].item).toMatchObject({ uid: gear.uid, unextracted: true });
  await game.dispose();
  const next = await f.open();
  expect(next.game.readView().save!.lastSettlement).toMatchObject({ outcome: 'interrupted', returned: [gear.uid] });
  expect(next.game.readView().save!.permanent.stash).toHaveLength(1);
  await next.game.dispose();
});

it('does not share mutable projections or accept stale input, and persists skip until explicit replay', async () => {
  const f = fixture(), { game, send } = await f.depart();
  const hud = game.hud();
  const copy = game.readView();
  Reflect.set(copy.run!, 'hp', 0);
  Reflect.set(hud.stats, 'maxHp', 0);
  Reflect.set(game.world()!.player, 'x', 49);
  expect(game.hud().hp).toBe(120);
  expect(game.hud().stats.maxHp).toBe(120);
  expect(game.world()!.player.x).toBe(0);
  expect(hud.tutorial.step).toBe(2);
  send('tutorial', { action: 'skip' });
  const { sessionId, revision, raidId } = hud;
  expect(game.dispatch({ kind: 'blink', payload: {}, sessionId, revision, raidId, requestId: 'stale' }).ok).toBe(false);
  send('pause');
  send('abandon', { confirmed: true });
  await game.dispose();
  const next = await f.open();
  expect(next.game.hud().tutorial).toMatchObject({ active: false, skipped: true });
  next.send('tutorial', { action: 'replay' });
  expect(next.game.hud().tutorial).toMatchObject({ active: true, skipped: false, step: 1, stepsDone: [] });
  expect(next.game.hud().currency).toEqual({ gold: 0, shards: 0, embers: 0, crystals: 0 });
  await next.game.dispose();
});

async function acquireItem(pet: 'pet-2' | 'pet-5') {
  const f = fixture(36, pet), client = await f.depart();
  const { game, send } = client;
  let frame = 0;
  while (frame < 300 && game.phase === 'combat' && !game.hud().bagCount) {
    const { player, lootDrops } = game.world()!;
    const gear = lootDrops.find(d => d.kind === 'equipment');
    if (gear) {
      const dx = gear.x - player.x, dz = gear.z - player.z, length = Math.max(1, Math.hypot(dx, dz));
      send('move', { x: dx / length, z: dz / length });
    }
    game.frame(++frame * 5000 / 60);
  }
  expect(game.hud().bagCount).toBe(1);
  send('pause');
  return { f, client, uid: game.readView().run!.items[0].uid };
}

it('revokes alpaca protection synchronously on take-back', async () => {
  const { f, client: { game, send }, uid } = await acquireItem('pet-2');
  send('bagStore', { uid });
  expect(game.hud()).toMatchObject({ bagCount: 0, bagUsed: 0, protectedCount: 1 });
  expect(game.readView().save!.activeRaid!.protected[0]).toMatchObject({ reason: 'bag', item: { uid } });
  send('bagTake', { uid });
  expect(game.hud()).toMatchObject({ bagCount: 1, protectedCount: 0 });
  await game.dispose();
  const next = await f.open();
  expect(next.game.readView().save!.permanent.stash).toEqual([]);
  await next.game.dispose();
});

it('keeps an escort volatile for exactly 600 combat ticks, then persists the transfer before releasing its slot', async () => {
  const { f, client, uid } = await acquireItem('pet-5');
  const { game, send } = client;
  const start = game.hud().tick;
  send('escort', { uids: [uid] });
  game.frame(60000);
  expect(game.hud().tick).toBe(start);
  expect(game.readView().run!.escort?.dueTick).toBe(start + 600);
  send('resume');
  game.frame(60000);
  for (let frame = 1; frame <= 660 && game.hud().tick < start + 600; frame++) {
    const hud = game.hud();
    if (hud.phase === 'levelUp') choose(client, hud);
    const pos = game.world()!.player;
    const v = orbit(pos, { x: 0, z: 0 }, 7, Math.atan2(pos.z, pos.x) + 0.32);
    const norm = Math.max(1, Math.hypot(v.x, v.z));
    send('move', { x: v.x / norm, z: v.z / norm });
    game.frame(60000 + frame * 1000 / 60);
    if (game.hud().tick === start + 599) expect(game.hud()).toMatchObject({ bagCount: 1, bagUsed: 1, protectedCount: 0 });
  }
  const saved = game.readView();
  expect(saved.save!.activeRaid!.protected).toMatchObject([{ reason: 'escort', item: { uid }, completedTick: start + 600 }]);
  expect(saved.run!.items.some(item => item.uid === uid)).toBe(false);
  expect(game.hud()).toMatchObject({ bagUsed: 0, protectedCount: 1 });
  await game.dispose();
  const next = await f.open();
  expect(next.game.readView().save!.lastSettlement?.returned).toEqual([uid]);
  await next.game.dispose();
});
