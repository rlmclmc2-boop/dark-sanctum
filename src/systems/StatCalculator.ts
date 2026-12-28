import { CLASS_DEFS, MAGE_BASE_STATS } from '../data/classes';
import { ARENAS, TORMENTS, WAVE_RULES } from '../data/enemies';
import { AFFIX_POOL, RARITY_META } from '../data/items';
import { META_NODES } from '../data/metaTree';
import { PET_DEFS } from '../data/pets';
import type {
  ArenaId, CombatStats, EnemyTier, EquipmentItem, MetaLevels, MetaNodeId, MetaUtilityStats, PetId,
  RuleOverrides, StatBonuses, StatKey, Torment,
} from '../types/game';

export const STAT_LIMITS: Readonly<Record<StatKey, readonly [number, number]>> = {
  maxHp: [1, Infinity], spellPower: [1, Infinity], armor: [0, Infinity], moveSpeed: [2, 10.5],
  castSpeed: [0, 2], critChance: [0, 1], critDamage: [1, Infinity], cooldownReduction: [0, 0.7],
  lifesteal: [0, 0.15], areaBonus: [0, 2], projectileCount: [1, 5], chainCount: [0, 4],
  pierceCount: [0, 4], splitCount: [0, 2], maxMinions: [1, 20], minionDamage: [0, Infinity],
  minionHp: [0, Infinity], elementalMastery: [0, Infinity], triggerChance: [0, 2], triggerCdr: [0, 0.65],
};
const keys = Object.keys(MAGE_BASE_STATS) as StatKey[];
const integerStats = new Set(AFFIX_POOL.filter(def => def.kind === 'integer').map(def => def.stat));

export function bringInFactor(level: number): number {
  if (!Number.isSafeInteger(level) || level < 1) throw new RangeError('局内等级无效');
  // One twentieth per additional level, reaching full strength at level 13.
  return Math.min(20, 7 + level) / 20;
}

export function itemBonuses(item: EquipmentItem, level: number, carried: boolean): StatBonuses {
  const fraction = carried ? bringInFactor(level) : 1;
  const enhance = (100 + 8 * item.rank) / 100;
  const multiplier = RARITY_META[item.rarity].multiplier;
  const result: StatBonuses = {};
  function add(key: StatKey, raw: number, quality: number) {
    // Floor each integer separately, even when the base and a roll share a key.
    const value = integerStats.has(key) ? Math.floor(raw * fraction) : raw * quality * enhance * fraction;
    result[key] = (result[key] ?? 0) + value;
  }
  for (const key of Object.keys(item.baseStats) as StatKey[]) add(key, item.baseStats[key]!, 1);
  for (const { stat, value } of item.affixes) add(stat, value, multiplier);
  return result;
}

export interface StatInputs {
  level?: number;
  petId?: PetId;
  meta?: MetaLevels;
  equipment?: readonly EquipmentItem[];
  bringIn?: ReadonlySet<string>;
  bonuses?: StatBonuses;
}

export function computeStats({ level = 1, petId = 'pet-4', meta = {}, equipment = [], bringIn, bonuses = {} }: StatInputs = {}) {
  if (!Number.isSafeInteger(level) || level < 1 || !Object.hasOwn(PET_DEFS, petId)) throw new RangeError('等级或宠物无效');
  const pet = PET_DEFS[petId];
  const mage = CLASS_DEFS['hero-4'];
  const combat: CombatStats = { ...mage.baseStats };
  const rules: RuleOverrides = {};
  const add = (stats: StatBonuses, factor = 1) => {
    for (const key of keys) combat[key] += (stats[key] ?? 0) * factor;
  };
  add(mage.statsPerLevel, level - 1);
  combat.maxMinions += Math.floor(level / mage.minionLevelInterval);
  const rank = (id: MetaNodeId) => {
    const n = meta[id] ?? 0;
    const def = META_NODES[id];
    if (!Number.isSafeInteger(n) || n < 0 || (def.tier !== 'paragon' && n > def.costs.length)) {
      throw new RangeError('星图级别越界');
    }
    return n;
  };
  for (const id of ['blessing','paragonHp','paragonPower','paragonMastery','paragonMinion'] as const) {
    add(META_NODES[id].bonus, rank(id));
  }
  const seen = new Set<string>();
  for (const item of equipment) {
    if (seen.has(item.uid) || (item.legendaryId && rules[item.legendaryId])) throw new RangeError('装备或规则重复');
    seen.add(item.uid);
    add(itemBonuses(item, level, bringIn?.has(item.uid) ?? false));
    if (item.legendaryId) rules[item.legendaryId] = true;
  }
  add(bonuses);
  for (const key of keys) {
    const [min, max] = STAT_LIMITS[key];
    if (!Number.isFinite(combat[key])) throw new RangeError('战斗属性无效');
    combat[key] = Math.min(max, Math.max(min, integerStats.has(key) ? Math.floor(combat[key]) : combat[key]));
  }
  const utility: MetaUtilityStats = {
    pickupRadius: 2.5 + META_NODES.magnet.bonus.pickupRadius * rank('magnet') + pet.pickupRadiusBonus,
    xpGain: META_NODES.xp.bonus.xpGain * rank('xp') + pet.xpGain,
    magicFind: Math.min(0.75, (10 * rank('magicFind') + Math.round(pet.magicFind * 100)) / 100),
    bagCapacity: 12 + META_NODES.bag.bonus.bagCapacity * rank('bag') + pet.bagBonus,
    extractionTicks: 240 + META_NODES.extraction.bonus.extractionTicks * rank('extraction'),
    rerolls: rank('reroll'), bans: rank('ban'),
  };
  return { combat, utility, rules };
}

export function withinPickupRadius(dx: number, dz: number, utility: MetaUtilityStats): boolean {
  return dx * dx + dz * dz <= utility.pickupRadius ** 2;
}

export function encounterStats(
  template: { baseHp: number; baseDamage: number; baseArmor: number; moveSpeed: number },
  tier: EnemyTier, torment: Torment, arena: ArenaId, spawnTick: number,
) {
  if (!Number.isSafeInteger(spawnTick) || spawnTick < 0) throw new RangeError('出生时刻无效');
  const t = spawnTick / 3600;
  const difficulty = TORMENTS[torment];
  const hpFactor = tier === 'boss' ? difficulty.bossHp * (1 + 0.15 * t) * 2 ** (t / 6)
    : (tier === 'elite' ? 2.5 : tier === 'enhanced' ? 1.5 : 1) * (1 + 0.08 * t) * 2 ** (t / 10);
  const damageFactor = tier === 'elite' ? 1.25 : tier === 'enhanced' ? 1.15 : 1;
  return {
    maxHp: template.baseHp * difficulty.hp * hpFactor,
    damage: template.baseDamage * difficulty.damage * damageFactor * (1 + 0.05 * t) * 2 ** (t / 15),
    armor: template.baseArmor + ARENAS[arena].armorBonus,
    moveSpeed: template.moveSpeed * (1 + 0.45 * t / (15 + t)),
  };
}

export function normalWaveTicks(tick: number): number {
  const { normalIntervalTicks, minNormalIntervalTicks, intervalStepTicks } = WAVE_RULES;
  return Math.max(minNormalIntervalTicks, normalIntervalTicks - Math.floor(tick / intervalStepTicks));
}
