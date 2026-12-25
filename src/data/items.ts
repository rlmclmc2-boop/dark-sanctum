import type { Currency, EquipmentItem, EquipSlot, EquipVisualSlot, LegendaryId, Rarity, StatBonuses, StatKey } from '../types/game';
import { legendaryFor } from './legendaries';

export const EQUIP_SLOTS = ['weapon', 'clothes', 'shoes', 'amulet', 'ring1', 'ring2'] as const;
export const VISUAL_SLOTS = ['weapon', 'clothes', 'shoes', 'amulet', 'ring'] as const;
export const RARITIES = ['white', 'green', 'blue', 'gold', 'rainbow'] as const;
export const MAX_ENHANCE_LEVEL = 12;
export const MAX_STASH_SIZE = 120;

export function slotFor(slot: EquipSlot): EquipVisualSlot {
  return slot === 'ring1' || slot === 'ring2' ? 'ring' : slot;
}

export function isSpecial(rarity: Rarity): rarity is 'gold' | 'rainbow' {
  return rarity === 'gold' || rarity === 'rainbow';
}

export const RARITY_META = {
  white:   { label: '普通', multiplier: 1,    maxAffixes: 0, souls: 0, salvage: { embers: 1,  shards: 2,  gold: 10 } },
  green:   { label: '精良', multiplier: 1.15, maxAffixes: 1, souls: 0, salvage: { embers: 2,  shards: 4,  gold: 25 } },
  blue:    { label: '稀有', multiplier: 1.35, maxAffixes: 2, souls: 0, salvage: { embers: 5,  shards: 8,  gold: 60 } },
  gold:    { label: '传奇', multiplier: 1.65, maxAffixes: 3, souls: 2, salvage: { embers: 30, shards: 20, gold: 200 } },
  rainbow: { label: '神话', multiplier: 2,    maxAffixes: 4, souls: 3, salvage: { embers: 90, shards: 50, gold: 500 } },
} as const;

export const ITEM_BASE_DEFS = {
  weapon: { stat: 'spellPower', flat: 2, perLevel: 1, scale: 1 },
  clothes: { stat: 'maxHp', flat: 10, perLevel: 3, scale: 1 },
  shoes: { stat: 'armor', flat: 2, perLevel: 1, scale: 1 },
  amulet: { stat: 'elementalMastery', flat: 5, perLevel: 2, scale: 1 },
  ring: { stat: 'critChance', flat: 10, perLevel: 1, scale: 1000 },
} as const;

export function itemBase(slot: EquipVisualSlot, rarity: Rarity, iLvl: number): {
  baseStats: StatBonuses; legendaryId?: LegendaryId;
} {
  if (isSpecial(rarity)) {
    const rule = legendaryFor(slot, rarity);
    return { baseStats: { ...rule.baseStats }, legendaryId: rule.id };
  }
  const { stat, flat, perLevel, scale } = ITEM_BASE_DEFS[slot];
  return { baseStats: { [stat]: (flat + perLevel * iLvl) / scale } };
}

type Range = readonly [number, number];
export interface AffixDef {
  readonly stat: StatKey;
  readonly kind: 'flat' | 'integer' | 'ratio';
  readonly slots: readonly EquipVisualSlot[];
  readonly minRarity: 'green' | 'blue';
  readonly tiers: readonly [Range, Range, Range, Range];
  readonly scale: number;
}

// Inclusive endpoints in exact step counts. One step is 0.001 for ratios
// and 0.01 m/s for speed. Rolls are stored as the unscaled gameplay value.
function affix(stat: StatKey, kind: AffixDef['kind'], slots: EquipVisualSlot[],
  tiers: AffixDef['tiers'], minRarity: AffixDef['minRarity'] = 'green'): AffixDef {
  return { stat, kind, slots, minRarity, tiers, scale: kind === 'ratio' ? 1000 : stat === 'moveSpeed' ? 100 : 1 };
}
export const AFFIX_POOL: readonly AffixDef[] = [
  affix('maxHp', 'flat', ['clothes','shoes','amulet'], [[14,26],[36,62],[65,110],[85,145]]),
  affix('spellPower', 'flat', ['weapon','amulet','ring'], [[3,6],[8,15],[15,26],[22,36]]),
  affix('armor', 'flat', ['clothes','shoes'], [[3,6],[7,14],[13,24],[18,32]]),
  affix('moveSpeed', 'flat', ['shoes'], [[15,30],[25,45],[35,60],[45,75]]),
  affix('castSpeed', 'ratio', ['weapon','shoes','ring'], [[40,80],[70,130],[100,180],[140,240]]),
  affix('critChance', 'ratio', ['weapon','amulet','ring'], [[15,30],[30,55],[45,80],[60,100]]),
  affix('critDamage', 'ratio', ['weapon','ring'], [[80,160],[150,280],[240,420],[320,550]]),
  affix('cooldownReduction', 'ratio', ['shoes','amulet','ring'], [[20,40],[40,70],[60,100],[80,130]]),
  affix('lifesteal', 'ratio', ['weapon','clothes','ring'], [[4,8],[8,15],[12,22],[16,30]], 'blue'),
  affix('areaBonus', 'ratio', ['weapon','amulet','ring'], [[50,100],[90,170],[140,250],[180,320]]),
  affix('projectileCount', 'integer', ['weapon','amulet'], [[1,1],[1,1],[1,2],[2,2]], 'blue'),
  affix('chainCount', 'integer', ['weapon','ring'], [[1,1],[1,2],[2,3],[3,3]], 'blue'),
  affix('pierceCount', 'integer', ['weapon','ring'], [[1,1],[1,2],[2,3],[3,3]]),
  affix('splitCount', 'integer', ['weapon','amulet'], [[1,1],[1,1],[1,2],[2,2]], 'blue'),
  affix('maxMinions', 'integer', ['clothes','amulet','weapon'], [[1,1],[1,2],[2,3],[3,3]]),
  affix('minionDamage', 'ratio', ['weapon','clothes','ring'], [[80,150],[140,260],[220,380],[300,500]]),
  affix('minionHp', 'ratio', ['clothes','shoes'], [[100,200],[180,320],[280,480],[360,620]]),
  affix('elementalMastery', 'flat', ['weapon','amulet','ring'], [[12,24],[26,48],[45,80],[65,115]]),
  affix('triggerChance', 'ratio', ['amulet','ring'], [[40,80],[70,140],[120,220],[160,280]], 'blue'),
  affix('triggerCdr', 'ratio', ['weapon','amulet','ring'], [[40,80],[80,150],[120,220],[160,280]], 'blue'),
] as const;

export function affixTier(iLvl: number): 1 | 2 | 3 | 4 {
  if (!Number.isInteger(iLvl) || iLvl < 1 || iLvl > 25) throw new RangeError('装备等级越界');
  return iLvl <= 6 ? 1 : iLvl <= 12 ? 2 : iLvl <= 19 ? 3 : 4;
}

export function eligibleAffixes(slot: EquipVisualSlot, rarity: Rarity) {
  return AFFIX_POOL.filter(def => def.slots.includes(slot) && rarity !== 'white'
    && (rarity !== 'green' || def.minRarity === 'green'));
}

export const ENHANCE_COSTS = [
  { gold: 0, shards: 0 }, { gold: 80, shards: 4 }, { gold: 120, shards: 6 },
  { gold: 180, shards: 9 }, { gold: 260, shards: 13 }, { gold: 360, shards: 18 },
  { gold: 480, shards: 24 }, { gold: 640, shards: 32 }, { gold: 820, shards: 41 },
  { gold: 1040, shards: 52 }, { gold: 1300, shards: 65 }, { gold: 1600, shards: 80 },
  { gold: 2000, shards: 100 },
] as const;
export const REFORGE_COSTS = {
  blue: { embers: 20, shards: 8, crystals: 0, gold: 150 },
  gold: { embers: 100, shards: 30, crystals: 2, gold: 600 },
  rainbow: { embers: 100, shards: 30, crystals: 2, gold: 600 },
} as const satisfies Record<'blue' | 'gold' | 'rainbow', Currency>;
export const GAMBLE_COST = { embers: 100, gold: 800 } as const;
export const GAMBLE_WEIGHTS = [0, 0.30, 0.61, 0.08, 0.01] as const;
export const SALVAGE_POLICIES = ['keep', 'duplicates', 'all'] as const;
export type SalvagePolicy = typeof SALVAGE_POLICIES[number];

// Comparison only. A live forge still needs explicit approval for each special item.
export function salvageCandidates(items: readonly EquipmentItem[], policy: SalvagePolicy,
  knownLegendaryIds: Iterable<LegendaryId> = []): EquipmentItem[] {
  const seen = new Set(knownLegendaryIds);
  return items.filter(item => {
    if (!item.legendaryId) return true;
    const duplicate = seen.has(item.legendaryId);
    seen.add(item.legendaryId);
    return policy === 'all' || (policy === 'duplicates' && duplicate);
  });
}

export function getSalvageYield(item: EquipmentItem) {
  const { embers, gold, shards } = RARITY_META[item.rarity].salvage;
  if (item.unextracted) return {
    embers: Math.floor(embers / 10), gold: Math.floor(gold / 10),
    shards: Math.floor(shards / 10) + Math.floor(2 * item.rank / 10), shardFifths: 0,
  };
  return { embers, gold, shards: shards + 2 * item.rank, shardFifths: item.foundry ? shards : 0 };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
const ITEM_KEYS = new Set(['uid', 'slot', 'rarity', 'iLvl', 'rank', 'locked', 'unextracted', 'foundry',
  'baseStats', 'legendaryId', 'affixes']);

export function isValidItem(value: unknown): value is EquipmentItem {
  if (!record(value) || Object.keys(value).some(key => !ITEM_KEYS.has(key))) return false;
  const item = value as unknown as EquipmentItem;
  if (typeof item.uid !== 'string' || !item.uid.trim() || !VISUAL_SLOTS.includes(item.slot)
    || !RARITIES.includes(item.rarity) || !Number.isInteger(item.iLvl) || item.iLvl < 1 || item.iLvl > 25
    || !Number.isInteger(item.rank) || item.rank < 0 || item.rank > MAX_ENHANCE_LEVEL
    || typeof item.locked !== 'boolean' || typeof item.unextracted !== 'boolean' || typeof item.foundry !== 'boolean'
    || (item.unextracted && (item.foundry || !isSpecial(item.rarity)))
    || !record(item.baseStats) || !Array.isArray(item.affixes)
    || item.affixes.length !== RARITY_META[item.rarity].maxAffixes) return false;
  const expected = itemBase(item.slot, item.rarity, item.iLvl);
  if (item.legendaryId !== expected.legendaryId
    || Object.keys(item.baseStats).length !== Object.keys(expected.baseStats).length
    || Object.entries(expected.baseStats).some(([k,v]) => item.baseStats[k as StatKey] !== v)) return false;
  const allowed = eligibleAffixes(item.slot, item.rarity);
  const tier = affixTier(item.iLvl);
  for (const a of item.affixes) {
    if (!record(a) || Object.keys(a).length !== 2 || typeof a.value !== 'number' || !Number.isFinite(a.value)) return false;
    const index = allowed.findIndex(def => def.stat === a.stat);
    if (index < 0) return false;
    const [def] = allowed.splice(index, 1);
    const [lo, hi] = def.tiers[tier - 1];
    const steps = Math.round(a.value * def.scale);
    if (steps < lo || steps > hi || steps / def.scale !== a.value) return false;
  }
  return true;
}
