import type {
  ActiveRaidState, ArenaId, EquipmentItem, RaidOutcome, RaidRecap, SaveDataV2, Torment, VolatileRaid,
} from '../types/game';
import { ACHIEVEMENTS } from '../data/achievements';
import { MODULE_BY_ID } from '../data/mageModules';
import { ARENAS, TORMENTS } from '../data/enemies';
import { isSpecial, isValidItem } from '../data/items';
import { PET_DEFS } from '../data/pets';
import { computeStats, type StatInputs } from './StatCalculator';
import { extractionWindow } from './DungeonGenerator';
import { zeroCurrency } from './Defaults';
import { cloneRaidState, createRaidProgress } from './RaidLedger';
import { verifyRaidCombat } from './RaidCombat';
import { adjust, checkStarter, ensure, recordAchievements, STASH_CAPACITY } from './Sanctuary';

export function xpNext(level: number) {
  ensure(Number.isSafeInteger(level) && level >= 1, '等级无效');
  return 35 + 18 * level + 4 * level ** 2;
}
export function collectXp(run: VolatileRaid, base: number, xpGain: number, stats: Omit<StatInputs, 'level'> = {}) {
  ensure(Number.isFinite(base) && base >= 0 && Number.isFinite(xpGain) && xpGain >= 0, '经验无效');
  const next = { ...run };
  const choices: number[] = [];
  if (run.hp > 0) {
    // Keep additions and threshold comparisons exact across individual gem pickups.
    let hundredths = Math.round(run.xp * 100) + Math.round(base * (1 + xpGain) * 100);
    ensure(Number.isSafeInteger(hundredths) && hundredths >= 0, '经验超出范围');
    while (hundredths >= xpNext(next.level) * 100) {
      hundredths -= xpNext(next.level) * 100;
      choices.push(++next.level);
      const before = computeStats({ ...stats, level: next.level - 1 }).combat.maxHp;
      const after = computeStats({ ...stats, level: next.level }).combat.maxHp;
      next.hp = Math.min(after,next.hp + after - before);
    }
    next.xp = hundredths / 100;
  }
  next.pendingChoices = [...run.pendingChoices, ...choices];
  return { run: next, choices };
}
export interface Departure {
  raidId: string;
  seed: number;
  arena: ArenaId;
  torment: Torment;
}
export interface RaidTransition { save: SaveDataV2; run: VolatileRaid }

export function startRaid(save: SaveDataV2, departure: Departure): RaidTransition {
  const { raidId, seed, arena, torment } = departure;
  ensure(!save.activeRaid && raidId.trim() && save.lastSettlement?.raidId !== raidId &&
    Number.isSafeInteger(seed) && seed >= 0 && Object.hasOwn(ARENAS,arena) && Number.isInteger(torment)
    && torment >= 1 && torment <= save.permanent.highestTorment, '当前无法出征，请核对战场和难度');
  const next = structuredClone(save);
  const p = next.permanent;
  ensure(!p.pending.length && p.unlockedPets.includes(p.selectedPetId), '请先领完待领物品，选好已解锁的宠物');
  checkStarter(p);
  const raid: ActiveRaidState = {
    raidId, seed, startRevision: save.revision, arena, torment, petId: p.selectedPetId, seq: 0,
    bringIn: [], protected: [], volatileCheckpoint: { tick: 0, carried: 0, escortUids: [] },
  };
  for (const [slot, uid] of Object.entries(p.loadout)) {
    const index = p.stash.findIndex(i => i.uid === uid);
    ensure(index >= 0, '找不到携入装备，请重新选择');
    raid.bringIn.push({ slot: slot as keyof typeof p.loadout, item: p.stash.splice(index,1)[0] });
  }
  next.activeRaid = raid;
  const { combat, utility } = computeStats({ level: 1, petId: raid.petId, meta: p.meta,
    equipment: raid.bringIn.map(b => b.item), bringIn: new Set(raid.bringIn.map(b => b.item.uid)) });
  return { save: next, run: { raidId, seq: 0, level: 1, xp: 0, hp: combat.maxHp, shield: 0, blinkCharges: 2,
    links: structuredClone(p.starter), pool: structuredClone(p.starterPool), duos: [],
    rerolls: utility.rerolls, bans: utility.bans, banned: [], pendingChoices: [],
    tick: 0, currency: zeroCurrency(), items: [], equipped: { ...p.loadout }, escort: null, progress: createRaidProgress(raid) } };
}

export function bagUsed(raid: ActiveRaidState, run: VolatileRaid) {
  return run.items.length + raid.protected.filter(entry => entry.reason === 'soul').length;
}
export function bagCapacity(save: SaveDataV2) {
  return computeStats({ meta: save.permanent.meta, petId: save.permanent.selectedPetId }).utility.bagCapacity;
}
export function validateRun(save: SaveDataV2, run: VolatileRaid) {
  const raid = save.activeRaid;
  ensure(raid && run.raidId === raid.raidId && run.seq === raid.seq && Number.isSafeInteger(run.tick) && run.tick >= raid.volatileCheckpoint.tick
    && Number.isFinite(run.hp) && bagUsed(raid,run) <= bagCapacity(save), '无法核实本次出征记录');
  const seen = new Set([...save.permanent.stash,...save.permanent.pending,...raid.bringIn.map(b=>b.item),
    ...raid.protected.map(b=>b.item)].map(i=>i.uid));
  for (const item of run.items) {
    ensure(isValidItem(item) && !isSpecial(item.rarity) && !item.foundry && !seen.has(item.uid), '无法核实行囊中的战利品');
    seen.add(item.uid);
  }
  if (run.escort) {
    const { uids, dueTick } = run.escort;
    ensure(raid.petId === 'pet-5' && !raid.protected.some(e => e.reason === 'escort')
      && Number.isSafeInteger(dueTick) && dueTick >= PET_DEFS[raid.petId].escortTicks
      && dueTick - run.tick <= PET_DEFS[raid.petId].escortTicks
      && uids.length >= 1 && uids.length <= PET_DEFS[raid.petId].escortSlots && new Set(uids).size === uids.length
      && uids.every(uid => run.items.some(i => i.uid === uid) && !Object.values(run.equipped).includes(uid)), '无法核实护送进度');
  }
  return { raid, seen };
}

export type ProtectionAction =
  | { kind: 'pickup'; item: EquipmentItem; replaceUid?: string }
  | { kind: 'bagStore' | 'bagTake'; uid: string }
  | { kind: 'escort'; uids: string[] }
  | { kind: 'completeEscort'; playerDead?: boolean };

/** Publish the returned run only after its paired save commits when persistent is true. */
export function changeProtection(state: RaidTransition, action: ProtectionAction) {
  const { save, run } = cloneRaidState(state);
  const { raid, seen } = validateRun(save,run);
  ensure(run.hp > 0, '阵亡后不能处理物品');
  const free = () => bagUsed(raid,run) < bagCapacity(save);
  const available = (uid: string) => {
    const item = run.items.find(i => i.uid === uid);
    ensure(item && !Object.values(run.equipped).includes(uid) && !run.escort?.uids.includes(uid), '装备已穿戴、正在护送或不在行囊中');
    return item;
  };
  let persistent = true;
  let displaced: EquipmentItem | undefined;
  switch (action.kind) {
    case 'pickup': {
      const item = structuredClone(action.item);
      ensure(isValidItem(item) && !seen.has(item.uid) && !item.foundry, '这件装备已无法拾取');
      if (action.replaceUid !== undefined) {
        displaced = available(action.replaceUid);
        ensure(!free() && !displaced.locked, '要换出的装备已锁定，或行囊仍有空位');
        run.items.splice(run.items.indexOf(displaced),1);
      }
      ensure(free(), '行囊已满');
      if (isSpecial(item.rarity)) {
        item.unextracted = true;
        raid.protected.push({ reason: 'soul', item });
      } else {
        run.items.push(item);
        persistent = false;
      }
      break;
    }
    case 'bagStore': {
      ensure(raid.petId === 'pet-2' && !raid.protected.some(b => b.reason === 'bag'), '当前无法使用安全袋');
      const item = available(action.uid);
      run.items.splice(run.items.indexOf(item),1);
      raid.protected.push({ reason: 'bag', item });
      break;
    }
    case 'bagTake': {
      const index = raid.protected.findIndex(b => b.reason === 'bag' && b.item.uid === action.uid);
      ensure(raid.petId === 'pet-2' && index >= 0 && free(), '安全袋为空或行囊已满');
      run.items.push(raid.protected.splice(index,1)[0].item);
      break;
    }
    case 'escort': {
      const { uids } = action;
      const pet = PET_DEFS[raid.petId];
      ensure(!run.escort && !raid.protected.some(b => b.reason === 'escort') && Array.isArray(uids)
        && uids.length > 0 && uids.length <= pet.escortSlots && new Set(uids).size === uids.length, '当前无法安排护送');
      uids.forEach(available);
      run.escort = { uids: [...uids], dueTick: run.tick + pet.escortTicks };
      persistent = false;
      break;
    }
    case 'completeEscort': {
      ensure(!action.playerDead && run.escort && run.tick === run.escort.dueTick, '未能确认护送完成');
      const removed = new Set(run.escort.uids);
      for (const item of run.items) if (removed.has(item.uid))
        raid.protected.push({ reason: 'escort', item, completedTick: run.tick });
      run.items = run.items.filter(i => !removed.has(i.uid));
      run.escort = null;
      break;
    }
    default: throw new RangeError('保护操作无效');
  }
  if (persistent) {
    run.seq = ++raid.seq;
    raid.volatileCheckpoint = { tick: run.tick, carried: bagUsed(raid,run), escortUids: [...(run.escort?.uids ?? [])] };
  }
  return { save, run, persistent, displaced };
}

export function unslottedModules(run?: VolatileRaid) {
  const categories = { core: 0, summon: 0, trigger: 0, modifier: 0 };
  let count = 0;
  if (run) {
    const slotted = new Set(run.links.flatMap(link => link.slots.map(module => module.uid)));
    for (const module of run.pool) {
      if (slotted.has(module.uid)) continue;
      categories[MODULE_BY_ID[module.id].kind]++;
      count++;
    }
  }
  return { count, categories };
}

// Presentation metadata belongs to the live run and has no effect on settlement eligibility.
const deathCauses = new WeakMap<VolatileRaid, string>();
export function recordRaidDeathCause(run: VolatileRaid, cause: string) {
  deathCauses.set(run, cause);
}

/** Project the recap from a confirmed settlement and the run that produced it. */
export function raidRecap(before: SaveDataV2, after: SaveDataV2, run: VolatileRaid): RaidRecap | undefined {
  const receipt = after.lastSettlement;
  if (receipt?.raidId !== run.raidId) return;
  const earned = after.permanent.achievements.earned;
  return {
    durationSeconds: run.tick / 60,
    kills: run.progress.kills,
    causeOfDeath: receipt.outcome === 'death' ? deathCauses.get(run) ?? '未知来源' : null,
    secondsToFirstWindow: Math.max(0, ARENAS[receipt.arena].bossIntervalTicks - run.tick) / 60,
    unslottedModules: unslottedModules(run).count,
    newlyEarnedAchievements: ACHIEVEMENTS
      .filter(({ id }) => earned.includes(id) && !before.permanent.achievements.earned.includes(id))
      .map(({ id, name, reward }) => ({ id, name, embers: reward.embers })),
  };
}

export interface SettlementInput {
  outcome: RaidOutcome;
  run?: VolatileRaid;
  playerDead?: boolean;
  died?: boolean;
}

export function settleRaid(save: SaveDataV2, raidId: string, input: SettlementInput): SaveDataV2 {
  if (save.lastSettlement?.raidId === raidId) return save;
  const next = structuredClone(save);
  const raid = next.activeRaid;
  ensure(raid && raid.raidId === raidId, '局次已过期');
  const run = input.run;
  if (run) validateRun(next,run);
  const outcome = input.playerDead || input.died || (run && run.hp <= 0) ? 'death' : input.outcome;
  const win = outcome === 'extracted';
  ensure(['death','abandoned','interrupted','extracted'].includes(outcome) && (!win || run), '撤离缺少本局记录');
  const p = next.permanent;
  const a = p.achievements;
  const gained: EquipmentItem[] = [];
  const lost = win ? [] : run?.items.map(i => i.uid) ?? [];
  // A tentative promotion can precede the final death signal in the same simulation tick.
  for (const entry of raid.protected) {
    if (outcome === 'death' && entry.reason === 'escort' && entry.completedTick === run?.tick)
      lost.push(entry.item.uid);
    else gained.push(entry.item);
  }
  const currency = zeroCurrency();
  if (win && run) {
    const window = extractionWindow(raid.arena,run.tick);
    const { extractionTicks } = computeStats({ meta: p.meta, petId: raid.petId }).utility;
    ensure(window && run.tick - window.start + 1 >= extractionTicks, '尚未达到撤离条件');
    const progress = { ...run.progress, ...verifyRaidCombat(run) };
    ensure([progress.kills,progress.fusions,progress.peakMinions,progress.reactions].every(n => Number.isSafeInteger(n) && n >= 0)
      && [progress.peakReaction,progress.peakAmplified].every(n => Number.isFinite(n) && n >= 0)
      && [progress.firstCycleBosses,progress.allBossesDefeated].every(list => Array.isArray(list)
        && list.every(n => Number.isInteger(n) && n >= 1 && n <= 4))
      && progress.firstCycleBosses.every(n => progress.allBossesDefeated.includes(n)), '战果无效');
    gained.push(...structuredClone(run.items));
    ensure(run.currency.embers === 0 && Object.keys(run.currency).length === 4
      && Object.keys(currency).every(key=>Object.hasOwn(run.currency,key)), '无法核实本局拾取的货币');
    adjust(currency,run.currency);
    adjust(p.currency,currency);
    a.kills += progress.kills;
    if (!a.extracted.some(e => e.torment === raid.torment && e.arena === raid.arena))
      a.extracted.push({ arena: raid.arena, torment: raid.torment });
    if (raid.torment === p.highestTorment && raid.torment < 6) {
      const tier = (raid.torment + 1) as Torment;
      if (progress.firstCycleBosses.includes(TORMENTS[tier].requiredBoss)) p.highestTorment = tier;
    }
    if (raid.arena === 'foundry') for (const item of gained) item.foundry = true;
    recordAchievements(p,gained,progress,raid.torment);
  } else recordAchievements(p,gained);
  const returned = [...raid.bringIn.map(b => b.item),...gained];
  for (const item of returned) {
    if (win) item.unextracted = false;
    (p.stash.length < STASH_CAPACITY ? p.stash : p.pending).push(item);
  }
  next.lastSettlement = { raidId, outcome, arena: raid.arena, torment: raid.torment,
    currency, returned: returned.map(i => i.uid), lost, unlocked: p.highestTorment };
  next.activeRaid = null;
  return next;
}
