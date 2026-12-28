import { ARENAS, TORMENTS, WAVE_RULES } from '../data/enemies';
import { isSpecial } from '../data/items';
import { PET_DEFS } from '../data/pets';
import type { ActiveRaidState, EquipmentItem, ModuleId, SaveDataV2, Vec2, VolatileRaid } from '../types/game';
import { advanceExtraction, createArenaLayout, distanceSquaredXZ, isLegalDisk } from './DungeonGenerator';
import { validateRun } from './ExtractionSystem';
import { DROP_TABLE, rollDropBundle, type LootSource, type LootStreams } from './LootSystem';
import { checkEquipment, ensure } from './Sanctuary';
import { computeStats, normalWaveTicks, withinPickupRadius } from './StatCalculator';
import { zeroCurrency } from './Defaults';
import { departureLedger, raidLedger, type RaidLedger } from './RaidLedger';
import { verifyRaidCombat } from './RaidCombat';

type Bundle = ReturnType<typeof rollDropBundle>;
type PickupCurrency = 'gold' | 'shards' | 'crystals';
export interface RaidDropSource {
  uid: string;
  tick: number;
  source: LootSource;
  /** Spawn serial, including bosses killed by the environment. */
  bossSerial?: number;
  playerKill: boolean;
}
// Keys are the actual roll objects retained by the simulation. A copied or edited bundle cannot mint value.
const issued = new WeakMap<Bundle, RaidDropSource & {
  ledger: RaidLedger; magicFind: number; original: Bundle;
}>();

/** Roll once at the source event. Keep the returned identity until its last claim is settled. */
export function rollRaidDrop(save: SaveDataV2, source: RaidDropSource, streams: LootStreams, banned?: ReadonlySet<ModuleId>) {
  const raid = save.activeRaid;
  ensure(raid && typeof source.uid === 'string' && source.uid.trim() && Number.isSafeInteger(source.tick)
    && typeof source.source === 'string' && Object.hasOwn(DROP_TABLE,source.source)
    && source.tick >= Math.max(raid.volatileCheckpoint.tick,WAVE_RULES.firstTick)
    && typeof source.playerKill === 'boolean', '掉落来源无效');
  const { arena, torment, petId } = raid;
  const ledger = departureLedger(raid);
  if (source.source === 'boss') {
    const serial = source.bossSerial;
    ensure(serial !== undefined && Number.isSafeInteger(serial) && serial > 0
      && source.tick >= ARENAS[arena].bossIntervalTicks * serial, '首领序号无效');
  } else {
    ensure(source.bossSerial === undefined, '非首领掉落');
    if (source.source === 'chest') ensure(!source.playerKill && source.tick >= WAVE_RULES.chestIntervalTicks, '宝箱尚未生成');
    if (source.source === 'elite') ensure(source.tick >= ARENAS[arena].eliteIntervalTicks, '精英尚未生成');
  }
  const { magicFind } = computeStats({ meta:save.permanent.meta,petId }).utility;
  const bundle = rollDropBundle({ source:source.source,uid:source.uid,arena,torment,magicFind,banned },streams);
  issued.set(bundle,{...source,ledger,magicFind,original:structuredClone(bundle)});
  return bundle;
}

export type RaidPortalProgress = Readonly<{
  position: Readonly<Vec2>; tick: number; heldTicks: number; complete: boolean;
}>;
const completions = new WeakMap<RaidPortalProgress,Pick<ActiveRaidState,'raidId'|'startRevision'|'seed'|'arena'>>();

/** One tracker per live simulation. Missing ticks and changing circles break the continuous hold. */
export function createRaidPortalTracker(save: SaveDataV2) {
  const raid = save.activeRaid;
  ensure(raid, '尚未出征');
  const { arena,raidId,startRevision,seed,petId } = raid;
  const layout = createArenaLayout(arena);
  const { extractionTicks } = computeStats({ meta:save.permanent.meta,petId }).utility;
  let previous: RaidPortalProgress | null = null;
  return (tick: number, player: Vec2, center: Vec2 | null, playerDead: boolean): RaidPortalProgress | null => {
    ensure(Number.isSafeInteger(tick) && tick >= 0 && typeof playerDead === 'boolean', '撤离时刻无效');
    if (previous?.complete) completions.delete(previous);
    if (!center || !isLegalDisk(layout,{ ...center,radius:3.2 })) return previous = null;
    const held = previous && previous.tick + 1 === tick && distanceSquaredXZ(previous.position,center) === 0
      ? previous.heldTicks : 0;
    const result = advanceExtraction(arena,tick,held,distanceSquaredXZ(player,center) <= 3.2 ** 2,extractionTicks,playerDead);
    previous = Object.freeze({ position:Object.freeze({...center}),tick,...result });
    if (result.complete) completions.set(previous,{raidId,startRevision,seed,arena});
    return previous;
  };
}

/** Owned by the simulation. Storage reads once per operation and never accepts a frame from a command. */
export interface RaidSimulationFrame {
  run: VolatileRaid;
  phase: 'combat' | 'paused' | 'fullBag';
  playerDead: boolean;
  player: Vec2;
  pickup: { item: EquipmentItem; position: Vec2 } | null;
  portal: RaidPortalProgress | null;
  /** Source events in tick order, including environmental kills, and the denominations collected from each. */
  drops: readonly { bundle: Bundle; collected: readonly PickupCurrency[] }[];
}
export type RaidSimulationReader = () => RaidSimulationFrame | null;

// The simulation supplies a cumulative, ordered log. Retain the accepted prefix
// independently of the frame, including each roll's identity and claimed denominations.
function newDropLedger() {
  return {
    entries: [] as RaidSimulationFrame['drops'][number][],
    sources: new Set<string>(), items: new Map<string,{ item: EquipmentItem; tick: number }>(),
    pickups: new Set<string>(), first: new Set<number>(), all: new Set<number>(), wallet: zeroCurrency(),
    kills:0, lastTick:-1, chests:0, elites:0, bosses:0, lastBossTick:-1, nextNormal:Number(WAVE_RULES.firstTick),
  };
}
const dropLedgers = new WeakMap<RaidLedger,ReturnType<typeof newDropLedger>>();

function checkOrigins(raid: ActiveRaidState, frame: RaidSimulationFrame, magicFind: number, settling: boolean, uid?: string) {
  const { run,drops } = frame;
  const ledger = raidLedger(run);
  const accepted = dropLedgers.get(ledger) ?? newDropLedger();
  ensure(Array.isArray(drops) && drops.length >= accepted.entries.length && (uid === undefined || !accepted.pickups.has(uid)),
    '战利品记录不全或物品已拾取');
  // Stage the delta. A rejected action or unconfirmed write must not consume a slot.
  const { entries,sources,items,pickups } = accepted;
  const additions = new Map<string,{ item: EquipmentItem; tick: number }>();
  const newSources = new Set<string>();
  const changes = new Map<number,RaidSimulationFrame['drops'][number]>();
  const first = new Set(accepted.first), all = new Set(accepted.all);
  const wallet = { ...accepted.wallet };
  let { kills,lastTick,chests,elites,bosses,lastBossTick,nextNormal } = accepted;
  const { eliteIntervalTicks } = ARENAS[raid.arena];
  const smallWaves = Math.floor((WAVE_RULES.largerEliteWaveTick - 1) / eliteIntervalTicks);
  for (let index = 0; index < drops.length; index++) {
    const { bundle,collected } = drops[index];
    const prior = entries[index];
    const drop = issued.get(bundle);
    ensure(drop && drop.tick <= run.tick && (!prior || prior.bundle === bundle), '无法核实战利品记录');
    if (!prior) {
      ensure(drop.ledger === ledger && drop.magicFind === magicFind
        && drop.tick >= lastTick && !sources.has(drop.uid) && !newSources.has(drop.uid), '无法核实战利品来源');
      lastTick = drop.tick;
      newSources.add(drop.uid);
      switch (drop.source) {
        case 'normal': case 'enhanced':
          ensure(drop.tick >= nextNormal, '怪物掉落与出征记录不符');
          nextNormal += normalWaveTicks(nextNormal);
          break;
        case 'chest':
          ensure(++chests * WAVE_RULES.chestIntervalTicks <= drop.tick, '宝箱掉落与出征记录不符');
          break;
        case 'elite': {
          const waves = Math.floor(drop.tick / eliteIntervalTicks);
          const limit = Math.min(waves,smallWaves) * WAVE_RULES.eliteWaveSize
            + Math.max(0,waves-smallWaves) * WAVE_RULES.largerEliteWaveSize;
          ensure(++elites <= limit, '精英掉落与出征记录不符');
          break;
        }
        case 'boss':
          ensure(drop.bossSerial === ++bosses && drop.tick > lastBossTick, '首领出场顺序与记录不符');
          lastBossTick = drop.tick;
          break;
      }
      for (const item of drop.original.items) additions.set(item.uid,{item,tick:drop.tick});
      if (drop.playerKill) kills++;
      if (drop.bossSerial !== undefined && drop.playerKill) {
        if (drop.bossSerial <= 4) first.add(drop.bossSerial);
        all.add((drop.bossSerial - 1) % 4 + 1);
      }
    }
    ensure(Array.isArray(collected) && new Set(collected).size === collected.length
      && (!prior || prior.collected.every(key => collected.includes(key))), '无法核实货币拾取记录');
    for (const key of collected as readonly PickupCurrency[]) {
      ensure(key === 'gold' || key === 'shards' || key === 'crystals', '无法核实货币来源');
      if (!prior?.collected.includes(key)) wallet[key] += drop.original[key];
    }
    if (!prior || prior.collected.length !== collected.length) changes.set(index,{bundle,collected:[...collected]});
  }
  if (settling) {
    verifyRaidCombat(run);
    const same = (actual: number[], expected: Set<number>) =>
      actual.length === expected.size && new Set(actual).size === actual.length && actual.every(n => expected.has(n));
    ensure(kills === run.progress.kills && same(run.progress.firstCycleBosses,first)
      && same(run.progress.allBossesDefeated,all), '战果与击败记录不符');
    ensure(Object.entries(wallet).every(([k,v]) => run.currency[k as keyof typeof wallet] === v), '货币与拾取记录不符');
  }
  const verify = (item: EquipmentItem) => {
    const origin = additions.get(item.uid) ?? items.get(item.uid);
    ensure(origin && JSON.stringify({ ...origin.item,locked:item.locked }) === JSON.stringify(item), '物品与掉落记录不符');
    if (run.escort?.uids.includes(item.uid))
      ensure(origin.tick <= run.escort.dueTick - PET_DEFS[raid.petId].escortTicks, '护送时间与装备掉落记录不符');
  };
  run.items.forEach(verify);
  const accept = () => {
    changes.forEach((entry,index) => { entries[index] = entry; });
    additions.forEach((item,id) => items.set(id,item));
    newSources.forEach(id => sources.add(id));
    if (uid !== undefined) pickups.add(uid);
    dropLedgers.set(ledger,{ entries,sources,items,pickups,first,all,wallet,
      kills,lastTick,chests,elites,bosses,lastBossTick,nextNormal });
  };
  return {verify,accept};
}

export function readRaidFrame(save: SaveDataV2, raidId: string, read?: RaidSimulationReader, bound?: RaidLedger) {
  const frame = read?.();
  ensure(frame && save.activeRaid?.raidId === raidId && typeof frame.playerDead === 'boolean'
    && ['combat','paused','fullBag'].includes(frame.phase), '无法核实本次出征记录');
  const { run } = frame;
  ensure(bound && raidLedger(run) === bound, '战斗记录与本次出征不符');
  const { raid } = validateRun(save,run);
  checkEquipment(run.equipped,[...raid.bringIn.map(e=>e.item),...run.items,
    ...raid.protected.filter(e=>e.reason === 'soul').map(e=>e.item)]);
  return { frame,raid,run,dead:frame.playerDead || run.hp <= 0 };
}

export function validatePickup(save: SaveDataV2, frame: RaidSimulationFrame, uid?: string) {
  const raid = save.activeRaid!;
  const { utility } = computeStats({ meta:save.permanent.meta, petId:raid.petId });
  const {verify,accept} = checkOrigins(raid,frame,utility.magicFind,false,uid);
  if (uid === undefined) return accept;
  const { pickup, player } = frame;
  ensure(pickup && pickup.item.uid === uid && isSpecial(pickup.item.rarity) && !pickup.item.locked, '没有可魂绑的装备');
  verify(pickup.item);
  const { minLevel, maxLevel } = TORMENTS[raid.torment];
  ensure(pickup.item.iLvl >= minLevel && pickup.item.iLvl <= maxLevel
    && withinPickupRadius(player.x-pickup.position.x,player.z-pickup.position.z,utility), '装备等级与折磨难度不符，或距离太远');
  return accept;
}

export function validateExtraction(save: SaveDataV2, frame: RaidSimulationFrame) {
  const { run,player,portal } = frame;
  const raid = save.activeRaid!;
  const origin = portal && completions.get(portal);
  const { utility } = computeStats({ meta:save.permanent.meta,petId:raid.petId });
  ensure(frame.phase === 'combat' && run.tick > 0 && portal && portal.tick === run.tick && origin
    && origin.raidId === raid.raidId && origin.startRevision === raid.startRevision
    && origin.seed === raid.seed && origin.arena === raid.arena && portal.heldTicks >= utility.extractionTicks
    && distanceSquaredXZ(player,portal.position) <= 3.2 ** 2, '未能确认光圈内的撤离进度');
  checkOrigins(raid,frame,utility.magicFind,true);
}
