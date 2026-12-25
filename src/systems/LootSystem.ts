import { ARENAS, TORMENTS } from '../data/enemies';
import {
  affixTier, eligibleAffixes, GAMBLE_WEIGHTS, isValidItem, itemBase, RARITIES, RARITY_META, VISUAL_SLOTS,
} from '../data/items';
import { MAGE_MODULES } from '../data/mageModules';
import type { Affix, ArenaId, EnemyTier, EquipmentItem, EquipVisualSlot, ModuleId, Rarity, Torment } from '../types/game';

type Random = () => number;
export type LootSource = EnemyTier | 'chest';
export interface LootStreams {
  count: Random;
  rarity: Random;
  slot: Random;
  level: Random;
  affix: Random;
  crystal: Random;
  module: Random;
}

const common = [0.62, 0.28, 0.097, 0.0028, 0.0002] as const;
const elite = [0, 0.46, 0.52, 0.0185, 0.0015] as const;
const boss = [0, 0, 0.945, 0.05, 0.005] as const;
export const DROP_TABLE = {
  normal:   { items: 1, chance: 0.005, weights: common, modules: 0, xp: 8, gold: 2, shards: 0 },
  enhanced: { items: 1, chance: 0.040, weights: common, modules: 0, xp: 16, gold: 4, shards: 0 },
  elite:    { items: 1, chance: 1, weights: elite, modules: 1, xp: 45, gold: 15, shards: 1 },
  chest:    { items: 2, chance: 1, weights: elite, modules: 1, xp: 0, gold: 20, shards: 0 },
  boss:     { items: 3, chance: 1, weights: boss, modules: 2, xp: 220, gold: 100, shards: 5 },
} as const;

function draw(rng: Random): number {
  const value = rng();
  if (!(value >= 0 && value < 1)) throw new RangeError('随机数必须在左闭右开单位区间');
  return value;
}
function integer(min: number, max: number, rng: Random): number {
  if (max < min) throw new RangeError('候选池为空');
  return min + Math.floor(draw(rng) * (max - min + 1));
}
function mf(value: number) {
  if (!Number.isFinite(value)) throw new RangeError('寻获率无效');
  return Math.max(0, Math.min(0.75, value));
}

export function itemDropChance(source: LootSource, magicFind: number): number {
  return Math.min(1, DROP_TABLE[source].chance * (1 + 0.5 * mf(magicFind)));
}

export function rarityProbabilities(source: LootSource, torment: Torment, magicFind: number, arena: ArenaId = 'crypt') {
  const p = DROP_TABLE[source].weights;
  const w = (1 + mf(magicFind)) * TORMENTS[torment].dropMultiplier * ARENAS[arena].qualityMultiplier;
  const z = 1 + (w - 1) * (p[3] + p[4]);
  return p.map((base, index) => base * (index >= 3 ? w : 1) / z);
}

function sampleRarity(probabilities: readonly number[], rng: Random): Rarity {
  const sample = draw(rng);
  let cutoff = 0;
  for (let i = 0; i < RARITIES.length - 1; i++) {
    cutoff += probabilities[i];
    if (sample < cutoff) return RARITIES[i];
  }
  return 'rainbow';
}

type ItemRequest = Pick<EquipmentItem, 'slot' | 'rarity' | 'iLvl' | 'uid'>;
function rollAffixes({ slot, rarity, iLvl }: ItemRequest, rng: Random, keep?: Affix): Affix[] {
  const pool = eligibleAffixes(slot, rarity).filter(def => def.stat !== keep?.stat);
  const count = RARITY_META[rarity].maxAffixes - Number(!!keep);
  const tier = affixTier(iLvl);
  return Array.from({ length: count }, () => {
    const [def] = pool.splice(integer(0, pool.length - 1, rng), 1);
    const [min, max] = def.tiers[tier - 1];
    return { stat: def.stat, value: integer(min, max, rng) / def.scale };
  });
}

export function rollItem({ uid, slot, rarity, iLvl }: ItemRequest, rng: Random): EquipmentItem {
  if (!VISUAL_SLOTS.includes(slot) || !RARITIES.includes(rarity) || typeof uid !== 'string' || !uid.trim()) {
    throw new RangeError('物品部位、品质或标识无效');
  }
  const affixes = rollAffixes({ uid, slot, rarity, iLvl }, rng);
  return { uid, slot, rarity, iLvl, rank: 0, locked: false, foundry: false, unextracted: false,
    ...itemBase(slot, rarity, iLvl), affixes };
}

export function reforgeItem(item: EquipmentItem, index: number, rng: Random): EquipmentItem {
  if (!isValidItem(item) || item.locked || item.affixes.length < 2
    || !Number.isInteger(index) || index < 0 || index >= item.affixes.length) throw new RangeError('无法重铸该物品');
  const keep = item.affixes[index];
  const affixes = rollAffixes(item, rng, keep);
  affixes.splice(index, 0, { ...keep });
  return { ...item, baseStats: { ...item.baseStats }, affixes };
}

export function gambleItem(slot: EquipVisualSlot, torment: Torment, uid: string, rng: Random): EquipmentItem {
  if (!VISUAL_SLOTS.includes(slot) || !Object.hasOwn(TORMENTS, torment) || !uid.trim()) throw new RangeError('定向赌博条件无效');
  const { minLevel, maxLevel } = TORMENTS[torment];
  const rarity = sampleRarity(GAMBLE_WEIGHTS, rng);
  return rollItem({ uid, slot, rarity, iLvl: integer(minLevel, maxLevel, rng) }, rng);
}

export interface DropRequest {
  source: LootSource;
  torment: Torment;
  arena: ArenaId;
  magicFind: number;
  /** Unique source event ID allocated by the simulation. */
  uid: string;
  banned?: ReadonlySet<ModuleId>;
}

export function rollDropBundle({ source, torment, arena, magicFind, uid, banned }: DropRequest, rng: LootStreams) {
  if (!uid.trim()) throw new RangeError('缺少掉落来源');
  const rule = DROP_TABLE[source];
  const tier = TORMENTS[torment];
  const chance = itemDropChance(source, magicFind);
  const count = chance === 1 || draw(rng.count) < chance ? rule.items : 0;
  const probabilities = rarityProbabilities(source, torment, magicFind, arena);
  const items = Array.from({ length: count }, (_, i) => rollItem({
    uid: uid + ':equipment:' + i, rarity: sampleRarity(probabilities, rng.rarity),
    slot: VISUAL_SLOTS[integer(0, VISUAL_SLOTS.length - 1, rng.slot)],
    iLvl: integer(tier.minLevel, tier.maxLevel, rng.level),
  }, rng.affix));
  const pool = MAGE_MODULES.filter(m => m.id === 'core_ember' || !banned?.has(m.id));
  const modules = Array.from({ length: rule.modules }, (_, i) => ({
    uid: uid + ':module:' + i, id: pool[integer(0, pool.length - 1, rng.module)].id,
  }));
  const crystalChance = source === 'elite' ? tier.eliteCrystal : source === 'boss' ? tier.bossCrystal : 0;
  const crystals = crystalChance > 0 && draw(rng.crystal) < crystalChance ? 1 : 0;
  return { xp: rule.xp, gold: rule.gold, shards: rule.shards, crystals, items, modules };
}

/** Conditional on extraction. Caps high-quality arrivals in encounter order.
 * The three policies here are economic projections, never forge commands. */
export function expectedSalvage(
  counts: Readonly<Record<LootSource, number>>, capacity: number, torment: Torment, magicFind: number,
  arena: ArenaId = 'crypt',
) {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 38) throw new RangeError('行囊容量无效');
  // Each row tracks the capped count at or above one quality threshold.
  const tails = RARITIES.map(() => {
    const row = new Float64Array(capacity + 1);
    row[0] = 1;
    return row;
  });
  // Conditional on k protected arrivals, keep the first k. Absorbing states
  // are left untouched as lower qualities are the only ones replaceable.
  const special = Array.from({ length: capacity + 1 }, () => new Float64Array(capacity + 1));
  special[0][0] = 1;
  for (const source of ['normal', 'enhanced', 'elite', 'chest', 'boss'] as const) {
    if (!Number.isSafeInteger(counts[source]) || counts[source] < 0) throw new RangeError('击杀或开箱数量无效');
    const p = rarityProbabilities(source, torment, magicFind, arena);
    const chance = itemDropChance(source, magicFind);
    const atLeast = p.map((_, j) => chance * p.slice(j).reduce((a,b) => a+b, 0));
    const gold = chance * p[3], rainbow = chance * p[4];
    for (let n = 0; n < counts[source] * DROP_TABLE[source].items; n++) {
      for (let j = 0; j < tails.length; j++) {
        const row = tails[j];
        for (let k = capacity - 1; k >= 0; k--) {
          const add = row[k] * atLeast[j];
          row[k + 1] += add;
          row[k] -= add;
        }
      }
      for (let g = capacity - 1; g >= 0; g--) {
        for (let r = capacity - g - 1; r >= 0; r--) {
          const prior = special[g][r];
          special[g + 1][r] += prior * gold;
          special[g][r + 1] += prior * rainbow;
          special[g][r] -= prior * (gold + rainbow);
        }
      }
    }
  }
  const means = tails.map(row => row.reduce((total, probability, k) => total + k * probability, 0));
  const keep = RARITIES.slice(0, 3).reduce((sum, rarity, i) =>
    sum + (means[i] - means[i + 1]) * RARITY_META[rarity].salvage.embers, 0);
  const dup = (k: number) => k - VISUAL_SLOTS.length * (1 - (1 - 1 / VISUAL_SLOTS.length) ** k);
  const goldValue = RARITY_META.gold.salvage.embers, rainbowValue = RARITY_META.rainbow.salvage.embers;
  let duplicates = keep, all = keep;
  for (let g = 0; g <= capacity; g++) {
    for (let r = 0; r <= capacity - g; r++) {
      const probability = special[g][r];
      duplicates += probability * (dup(g) * goldValue + dup(r) * rainbowValue);
      all += probability * (g * goldValue + r * rainbowValue);
    }
  }
  const tier = TORMENTS[torment];
  return { keep, duplicates, all, crystals: counts.elite * tier.eliteCrystal + counts.boss * tier.bossCrystal };
}
