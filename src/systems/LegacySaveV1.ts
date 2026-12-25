// V1 wire format. Keep independent of runtime catalogs and gameplay services.
import type { SaveDataV2, EquipmentItem as V2Item, StatKey as V2Stat } from '../types/game';
import { createFreshSave } from './Defaults';

export const LEGACY_STORAGE_KEY = 'dark-sanctum-save-v1';
type AssetPath = string;
type StatBonuses = Partial<Record<StatKey, number>>;
type ClassId = 'hero-0' | 'hero-1' | 'hero-2' | 'hero-3' | 'hero-4' | 'hero-5';
type PetId = 'pet-0' | 'pet-1' | 'pet-2' | 'pet-3' | 'pet-4' | 'pet-5';
type Rarity = 'white' | 'green' | 'blue' | 'gold' | 'rainbow';
type EquipSlot = 'weapon' | 'clothes' | 'shoes' | 'amulet' | 'ring1' | 'ring2';
/** Amulets and both rings use the accessory artwork. */
type EquipVisualSlot = 'weapon' | 'clothes' | 'shoes' | 'accessory';
type StatKey =
  | 'maxHp' | 'maxMp' | 'attack' | 'spellPower' | 'armor' | 'moveSpeed' | 'attackSpeed'
  | 'critChance' | 'critDamage' | 'cooldownReduction' | 'lifesteal' | 'hpRegen' | 'mpRegen'
  | 'allResist' | 'fireResist' | 'iceResist' | 'lightningResist' | 'poisonResist'
  | 'damageReduction' | 'areaBonus' | 'thorns' | 'goldFind' | 'magicFind' | 'xpGain' | 'pickupRadius';
type ZoneId = 'sanctuary' | 'floor_1' | 'floor_2' | 'floor_3' | 'floor_4' | 'endless_rift';
interface Affix {
  id: string;
  name: string;
  kind: 'prefix' | 'suffix';
  stat: StatKey;
  value: number;
  isPercent?: boolean;
  tier: number;
  minRoll: number;
  maxRoll: number;
}

interface EquipmentItem {
  uid: string;
  baseId: string;
  name: string;
  slot: EquipSlot;
  visualSlot: EquipVisualSlot;
  rarity: Rarity;
  itemLevel: number;
  requiredLevel: number;
  iconPath: AssetPath;
  framePath: AssetPath;
  bgPath: AssetPath;
  baseStats: StatBonuses;
  affixes: Affix[];
  legendaryPowerId?: string;
  enhanceLevel: number;
  locked: boolean;
  sellValue: number;
  salvageShards: number;
  salvageEssence: number;
  isEquipped?: boolean;
  flavor?: string;
}
type Equipment = Record<EquipSlot, EquipmentItem | null>;
interface GameSettings {
  masterVolume: number;
  bgmVolume: number;
  sfxVolume: number;
  muted: boolean;
  cameraShake: boolean;
  damageNumbers: boolean;
  showFps: boolean;
  autoPickupGold: boolean;
  graphicsQuality: 'low' | 'medium' | 'high';
}

interface StatsSummary {
  kills: number;
  elitesKilled: number;
  bossesKilled: number;
  itemsLooted: number;
  legendariesLooted: number;
  deaths: number;
  goldEarned: number;
}
export interface SaveDataV1 {
  version: 1;
  /** Unix epoch milliseconds, as returned by Date.now(). */
  savedAt: number;
  selectedClassId: ClassId;
  selectedPetId: PetId;
  unlockedPets: PetId[];
  classProgress: Record<ClassId, { level: number; xp: number; paragonLevel: number }>;
  currency: { gold: number; shards: number; essence: number };
  equipment: Equipment;
  inventory: EquipmentItem[];
  stash: EquipmentItem[];
  unlockedZones: ZoneId[];
  highestRiftCleared: number;
  settings: GameSettings;
  statsSummary: StatsSummary;
}
const STAT_LIMITS: Readonly<Record<StatKey, readonly [number, number]>> = {
  maxHp: [1, Infinity], maxMp: [0, Infinity], attack: [1, Infinity],
  spellPower: [0, Infinity], armor: [0, Infinity],
  moveSpeed: [1.5, 14], attackSpeed: [0.4, 5], critChance: [0, 0.9], critDamage: [1, 5],
  cooldownReduction: [0, 0.65], lifesteal: [0, 0.35],
  hpRegen: [0, Infinity], mpRegen: [0, Infinity],
  allResist: [-0.5, 0.8], fireResist: [-0.5, 0.8], iceResist: [-0.5, 0.8],
  lightningResist: [-0.5, 0.8], poisonResist: [-0.5, 0.8],
  damageReduction: [0, 0.75], areaBonus: [0, 1.5], thorns: [0, Infinity],
  goldFind: [0, Infinity], magicFind: [0, Infinity], xpGain: [0, Infinity], pickupRadius: [0.5, 12],
};



const MAX_INVENTORY_SIZE = 24;
const MAX_STASH_SIZE = 24;
const MAX_ENHANCE_LEVEL = 15;

const CLASS_DEFS = Object.freeze({ 'hero-0': true, 'hero-1': true, 'hero-2': true, 'hero-3': true, 'hero-4': true, 'hero-5': true });
const PET_DEFS = Object.freeze({ 'pet-0': true, 'pet-1': true, 'pet-2': true, 'pet-3': true, 'pet-4': true, 'pet-5': true });
const ZONE_DEFS = Object.freeze({ 'sanctuary': true, 'floor_1': true, 'floor_2': true, 'floor_3': true, 'floor_4': true, 'endless_rift': true });
const RARITY_META = { white: {maxAffixes: 0}, green: {maxAffixes: 1}, blue: {maxAffixes: 2}, gold: {maxAffixes: 3}, rainbow: {maxAffixes: 4} };
const LEGENDARY_POWERS: { id: string; slots: EquipSlot[]; minRarity: Rarity }[] = [
  { id: 'executioner', slots: ['weapon'], minRarity: 'gold' },
  { id: 'storm_fork', slots: ['weapon'], minRarity: 'gold' },
  { id: 'blood_tithe', slots: ['clothes'], minRarity: 'gold' },
  { id: 'last_vigil', slots: ['clothes'], minRarity: 'gold' },
  { id: 'frost_step', slots: ['shoes'], minRarity: 'gold' },
  { id: 'gale_stride', slots: ['shoes'], minRarity: 'gold' },
  { id: 'hallowed_flask', slots: ['amulet'], minRarity: 'gold' },
  { id: 'witching_hour', slots: ['amulet'], minRarity: 'rainbow' },
  { id: 'searing_seal', slots: ['ring1', 'ring2'], minRarity: 'gold' },
  { id: 'fracture', slots: ['ring1', 'ring2'], minRarity: 'gold' },
  { id: 'midas_touch', slots: ['ring1', 'ring2'], minRarity: 'gold' },
  { id: 'void_echo', slots: ['weapon', 'amulet'], minRarity: 'rainbow' },
];
const EMPTY_EQUIPMENT: Equipment = {
  weapon: null, clothes: null, shoes: null, amulet: null, ring1: null, ring2: null,
};
const EMPTY_SUMMARY: StatsSummary = {
  kills: 0, elitesKilled: 0, bossesKilled: 0, itemsLooted: 0, legendariesLooted: 0,
  deaths: 0, goldEarned: 0,
};

function record(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function keyOf<T extends object>(catalog: T, value: unknown): value is keyof T {
  return typeof value === 'string' && Object.hasOwn(catalog, value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function amount(value: unknown): value is number {
  return finite(value) && value >= 0;
}

function integer(value: unknown, min = 0): value is number {
  return finite(value) && Number.isSafeInteger(value) && value >= min;
}

function validList(value: unknown, valid: (entry: unknown) => boolean, max = Infinity): boolean {
  if (!Array.isArray(value) || value.length > max) return false;
  // Array.every skips holes, which would turn into nulls on serialization.
  for (const entry of value) if (!valid(entry)) return false;
  return true;
}

function validAffix(value: unknown): value is Affix {
  return record(value) && text(value.id) && text(value.name)
    && (value.kind === 'prefix' || value.kind === 'suffix') && keyOf(STAT_LIMITS, value.stat)
    && (value.isPercent === undefined || typeof value.isPercent === 'boolean')
    && integer(value.tier, 1) && finite(value.minRoll) && finite(value.maxRoll)
    && finite(value.value) && value.minRoll <= value.value && value.value <= value.maxRoll;
}

function isRing(slot: string): boolean {
  return slot === 'ring1' || slot === 'ring2';
}

function validItem(item: unknown): item is EquipmentItem {
  if (!record(item) || !keyOf(EMPTY_EQUIPMENT, item.slot) || !keyOf(RARITY_META, item.rarity)) {
    return false;
  }
  const { slot, rarity } = item;
  const visualSlot = isRing(slot) || slot === 'amulet' ? 'accessory' : slot;
  if (!text(item.uid) || !text(item.baseId) || !text(item.name) || item.visualSlot !== visualSlot
    || !text(item.iconPath) || !text(item.framePath) || !text(item.bgPath)
    || !integer(item.itemLevel, 1) || !integer(item.requiredLevel, 1)
    || !integer(item.enhanceLevel) || item.enhanceLevel > MAX_ENHANCE_LEVEL
    || !amount(item.sellValue) || !amount(item.salvageShards) || !amount(item.salvageEssence)
    || typeof item.locked !== 'boolean'
    || (item.isEquipped !== undefined && typeof item.isEquipped !== 'boolean')
    || (item.flavor !== undefined && typeof item.flavor !== 'string')) return false;

  if (!record(item.baseStats) || !Object.entries(item.baseStats).every(
    ([key, value]) => keyOf(STAT_LIMITS, key) && finite(value),
  )) return false;

  if (item.legendaryPowerId !== undefined && !LEGENDARY_POWERS.some(power =>
    power.id === item.legendaryPowerId && power.slots.includes(slot)
      && (rarity === 'rainbow' || rarity === power.minRarity),
  )) return false;

  const seen = new Set<string>();
  return validList(item.affixes, affix => {
    if (!validAffix(affix) || seen.has(affix.id)) return false;
    seen.add(affix.id);
    return true;
  }, RARITY_META[rarity].maxAffixes);
}

function validEquipment(value: unknown): boolean {
  return record(value) && Object.keys(value).length === Object.keys(EMPTY_EQUIPMENT).length
    && Object.keys(EMPTY_EQUIPMENT).every(slot => {
      const item = value[slot];
      return item === null || (validItem(item) && (slot === item.slot || (isRing(slot) && isRing(item.slot))));
    });
}

function validProgress(value: unknown): boolean {
  return record(value) && Object.keys(value).length === Object.keys(CLASS_DEFS).length
    && Object.keys(CLASS_DEFS).every(id => {
      const progress = value[id];
      return record(progress) && integer(progress.level, 1)
        && amount(progress.xp) && integer(progress.paragonLevel);
    });
}

function validSettings(value: unknown): boolean {
  return record(value)
    && [value.masterVolume, value.bgmVolume, value.sfxVolume].every(v => amount(v) && v <= 1)
    && [value.muted, value.cameraShake, value.damageNumbers, value.showFps, value.autoPickupGold]
      .every(flag => typeof flag === 'boolean')
    && (value.graphicsQuality === 'low' || value.graphicsQuality === 'medium' || value.graphicsQuality === 'high');
}

function validateSaveData(raw: unknown): raw is SaveDataV1 {
  if (!record(raw) || raw.version !== 1 || !integer(raw.savedAt)) return false;
  const { currency, statsSummary } = raw;
  return keyOf(CLASS_DEFS, raw.selectedClassId) && keyOf(PET_DEFS, raw.selectedPetId)
    && validList(raw.unlockedPets, id => keyOf(PET_DEFS, id))
    && validList(raw.unlockedZones, id => keyOf(ZONE_DEFS, id))
    && validProgress(raw.classProgress) && integer(raw.highestRiftCleared)
    && record(currency) && [currency.gold, currency.shards, currency.essence].every(amount)
    && validEquipment(raw.equipment)
    && validList(raw.inventory, validItem, MAX_INVENTORY_SIZE)
    && validList(raw.stash, validItem, MAX_STASH_SIZE)
    && validSettings(raw.settings) && record(statsSummary)
    && Object.keys(EMPTY_SUMMARY).every(key => amount(statsSummary[key]));
}

function decode(rawJson: string): SaveDataV1 | null {
  try {
    const raw: unknown = JSON.parse(rawJson);
    if (!validateSaveData(raw)) return null;
    for (const item of [...Object.values(raw.equipment), ...raw.inventory, ...raw.stash]) {
      if (item && item.requiredLevel > 20) item.requiredLevel = 20;
    }
    return raw;
  } catch { return null; }
}

export const LegacySaveV1Schema = Object.freeze({ validate: validateSaveData, decode });

// Frozen destination snapshot. Bounds are in integer steps to avoid rounding
// a half-step down when migrating ratios.
type Bounds = [number, number, number, number, number, number, number, number];
const rules: [V2Stat, string, number, Bounds, boolean?][] = [
  ['maxHp','csa',1,[14,26,36,62,65,110,85,145]],
  ['spellPower','war',1,[3,6,8,15,15,26,22,36]],
  ['armor','cs',1,[3,6,7,14,13,24,18,32]],
  ['moveSpeed','s',100,[15,30,25,45,35,60,45,75]],
  ['castSpeed','wsr',1000,[40,80,70,130,100,180,140,240]],
  ['critChance','war',1000,[15,30,30,55,45,80,60,100]],
  ['critDamage','wr',1000,[80,160,150,280,240,420,320,550]],
  ['cooldownReduction','sar',1000,[20,40,40,70,60,100,80,130]],
  ['lifesteal','wcr',1000,[4,8,8,15,12,22,16,30],true],
  ['areaBonus','war',1000,[50,100,90,170,140,250,180,320]],
  ['projectileCount','wa',1,[1,1,1,1,1,2,2,2],true],
  ['chainCount','wr',1,[1,1,1,2,2,3,3,3],true],
  ['pierceCount','wr',1,[1,1,1,2,2,3,3,3]],
  ['splitCount','wa',1,[1,1,1,1,1,2,2,2],true],
  ['maxMinions','caw',1,[1,1,1,2,2,3,3,3]],
  ['minionDamage','wcr',1000,[80,150,140,260,220,380,300,500]],
  ['minionHp','cs',1000,[100,200,180,320,280,480,360,620]],
  ['elementalMastery','war',1,[12,24,26,48,45,80,65,115]],
  ['triggerChance','ar',1000,[40,80,70,140,120,220,160,280],true],
  ['triggerCdr','war',1000,[40,80,80,150,120,220,160,280],true],
];

const specials = {
  gold: {
    weapon: ['leg_stormfork', { spellPower: 18, chainCount: 1 }],
    clothes: ['leg_fission', { maxHp: 75, minionHp: 0.3 }],
    shoes: ['leg_froststep', { moveSpeed: 0.5, cooldownReduction: 0.08 }],
    amulet: ['leg_crown', { minionDamage: 0.25, maxMinions: 1 }],
    ring: ['leg_fracture', { critChance: 0.08, critDamage: 0.25 }],
  },
  rainbow: {
    weapon: ['leg_mobius', { spellPower: 22, triggerCdr: 0.15 }],
    clothes: ['leg_foundry', { maxHp: 90, maxMinions: 2 }],
    shoes: ['leg_veil', { moveSpeed: 0.6, maxHp: 65 }],
    amulet: ['leg_triune', { spellPower: 14, elementalMastery: 45 }],
    ring: ['leg_eclipse', { spellPower: 12, critDamage: 0.35 }],
  },
} as const;

function rebuild(item: EquipmentItem): V2Item {
  const { rarity, uid, locked } = item;
  const slot = item.slot === 'ring1' || item.slot === 'ring2' ? 'ring' : item.slot;
  const iLvl = Math.min(25, Math.max(1, item.itemLevel));
  const offset = iLvl < 7 ? 0 : iLvl < 13 ? 2 : iLvl < 20 ? 4 : 6;
  const pool = rules.filter(([, slots,,,blue]) => slots.includes(slot[0]) && (!blue || rarity !== 'green'));
  const affixes: V2Item['affixes'] = [];
  const take = (index: number, q: number) => {
    if (index < 0 || affixes.length >= RARITY_META[rarity].maxAffixes) return;
    const [[stat,, scale, bounds]] = pool.splice(index, 1);
    const value = bounds[offset] + q * (bounds[offset + 1] - bounds[offset]);
    affixes.push({ stat, value: Math.round(value + Number.EPSILON * value * 4) / scale });
  };
  for (const { stat, value, minRoll: lo, maxRoll: hi } of item.affixes) {
    const q = hi === lo ? 0.5 : Number.isFinite(hi - lo) ? (value - lo) / (hi - lo)
      : (value / 2 - lo / 2) / (hi / 2 - lo / 2);
    take(pool.findIndex(([field]) => field === stat), q);
  }
  while (affixes.length < RARITY_META[rarity].maxAffixes && pool.length) take(0, 0.5);
  const plain = {
    weapon: { spellPower: 2 + iLvl }, clothes: { maxHp: 10 + 3 * iLvl },
    shoes: { armor: 2 + iLvl }, amulet: { elementalMastery: 5 + 2 * iLvl },
    ring: { critChance: (10 + iLvl) / 1000 },
  };
  const special = rarity === 'gold' || rarity === 'rainbow' ? specials[rarity][slot] : null;
  return { uid, slot, rarity, iLvl, rank: Math.min(12, item.enhanceLevel), locked,
    unextracted: false, foundry: false, affixes, baseStats: { ...(special?.[1] ?? plain[slot]) },
    ...(special ? { legendaryId: special[0] } : {}) };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!record(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
}

export function migrateLegacySaveV1ToV2(rawV1Json: string, sourceHash: string): SaveDataV2 {
  const old = decode(rawV1Json);
  if (!old || !text(sourceHash)) throw new TypeError('旧存档校验失败');
  const { gold, shards, essence } = old.currency;
  const currency = { gold: Math.floor(gold), shards: Math.floor(shards), embers: Math.floor(essence), crystals: 0 };
  if (!Object.values(currency).every(Number.isSafeInteger)) throw new RangeError('旧存档货币超出安全范围');
  const next = createFreshSave();
  next.migrationSourceHash = sourceHash;
  const p = next.permanent;
  p.currency = currency;
  p.unlockedPets = [...new Set<PetId>([...old.unlockedPets, 'pet-4'])];
  p.selectedPetId = p.unlockedPets.includes(old.selectedPetId) ? old.selectedPetId : 'pet-4';
  const { masterVolume, bgmVolume, sfxVolume, muted, cameraShake, damageNumbers, showFps, graphicsQuality } = old.settings;
  next.settings = { ...next.settings, masterVolume, bgmVolume, sfxVolume, muted, cameraShake, damageNumbers,
    showFps, graphicsQuality, ambientVolume: bgmVolume, uiVolume: sfxVolume };
  const seen = new Map<string, string>();
  const migrationConflicts: { key: string; index: number; uid: string; evidence: unknown }[] = [];
  const excessRanks: { uid: string; excess: number }[] = [];
  // Preserve original evidence even if the decoder capped the display requirement.
  const original: SaveDataV1 = JSON.parse(rawV1Json);
  function visit(item: EquipmentItem | null, key: string, index: number) {
    if (!item) return;
    const { isEquipped: _display, ...content } = item;
    const signature = JSON.stringify(canonical(content));
    if (seen.has(item.uid)) {
      if (signature !== seen.get(item.uid)) migrationConflicts.push({ key, index, uid: item.uid, evidence: item });
      return;
    }
    seen.set(item.uid, signature);
    if (item.enhanceLevel > 12) excessRanks.push({ uid: item.uid, excess: item.enhanceLevel - 12 });
    p.stash.push(rebuild(item));
  }
  (Object.keys(EMPTY_EQUIPMENT) as EquipSlot[]).forEach((slot, i) => visit(original.equipment[slot], slot, i));
  original.inventory.forEach((item, i) => visit(item, 'inventory', i));
  original.stash.forEach((item, i) => visit(item, 'stash', i));
  const { selectedClassId, classProgress, unlockedZones, highestRiftCleared, statsSummary } = old;
  next.legacyHistory = { selectedClassId, classProgress, unlockedZones, highestRiftCleared, statsSummary,
    deprecated: original, migrationConflicts, excessRanks };
  return next;
}
