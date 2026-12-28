import type { Currency, GameSettings, SaveDataV2, Torment, TutorialState } from '../types/game';
import { PET_DEFS } from '../data/pets';
import { ARENAS, TORMENTS, WAVE_RULES } from '../data/enemies';
import { META_NODES } from '../data/metaTree';
import { ACHIEVEMENTS } from '../data/achievements';
import { isSpecial, isValidItem } from '../data/items';
import { checkStarter, STASH_CAPACITY } from './Sanctuary';
import { bagCapacity } from './ExtractionSystem';
import { LegacySaveV1Schema } from './LegacySaveV1';
import { createFreshSave } from './Defaults';

export function plain(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
}
export const textId = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
export const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const tier = (n: unknown): n is Torment => count(n) && n >= 1 && n <= 6;
const exact = (v: unknown, keys: string[]) => plain(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
const unique = (v: unknown[]): boolean => Array.isArray(v) && new Set(v).size === v.length;
const uids = (v: unknown[]) => unique(v) && v.every(textId);
const defaults = createFreshSave();

function jsonValue(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (Array.isArray(v)) return Object.keys(v).length === v.length && Array.from(v).every(jsonValue);
  return plain(v) && Object.values(v).every(jsonValue);
}
export function validCurrency(v: Currency) {
  return exact(v,Object.keys(defaults.permanent.currency)) && Object.values(v).every(count);
}
export function validSettings(v: GameSettings) {
  return exact(v,Object.keys(defaults.settings)) &&
    [v.masterVolume,v.bgmVolume,v.sfxVolume,v.ambientVolume,v.uiVolume].every(n => typeof n === 'number' && n >= 0 && n <= 1) &&
    [v.muted,v.cameraShake,v.damageNumbers,v.showFps,v.reducedMotion].every(b => typeof b === 'boolean')
    && ['low','medium','high'].includes(v.graphicsQuality);
}
function validTutorial(v: TutorialState) {
  return exact(v,Object.keys(defaults.tutorial)) && [v.active,v.completed,v.skipped].every(b=>typeof b === 'boolean')
    && [v.active,v.completed,v.skipped].filter(Boolean).length === 1
    && count(v.step) && v.step >= 1 && v.step <= 5 && Array.isArray(v.stepsDone)
    && v.stepsDone.length === (v.completed ? 5 : v.step - 1) && (!v.completed || v.step === 5)
    && v.stepsDone.every((n,i) => n === i+1);
}
function validate(value: unknown, allowLegacyRepair: boolean): value is SaveDataV2 {
  if (!jsonValue(value)) return false;
  const save = value as SaveDataV2;
  if (!exact(save,Object.keys(defaults)) || save.version !== 2 || !count(save.revision)
    || !validSettings(save.settings) || !validTutorial(save.tutorial)) return false;
  const h = save.legacyHistory;
  if (h === null ? save.migrationSourceHash !== null : !textId(save.migrationSourceHash)
    || !LegacySaveV1Schema.validate(h.deprecated) || !Array.isArray(h.migrationConflicts) || !Array.isArray(h.excessRanks)
    || h.selectedClassId !== h.deprecated.selectedClassId || h.highestRiftCleared !== h.deprecated.highestRiftCleared
    || JSON.stringify(h.classProgress) !== JSON.stringify(h.deprecated.classProgress)
    || JSON.stringify(h.unlockedZones) !== JSON.stringify(h.deprecated.unlockedZones)
    || JSON.stringify(h.statsSummary) !== JSON.stringify(h.deprecated.statsSummary)) return false;
  const { permanent: p, activeRaid: raid, lastSettlement: receipt } = save;
  if (!exact(p,Object.keys(defaults.permanent)) || p.classId !== 'hero-4' || !validCurrency(p.currency)
    || !count(p.shardFifths) || p.shardFifths > 4 || !tier(p.highestTorment) || !plain(p.meta) || !plain(p.loadout)
    || !unique(p.unlockedPets) || !p.unlockedPets.includes('pet-4') || !p.unlockedPets.includes(p.selectedPetId)
    || !p.unlockedPets.every(id => typeof id === 'string' && Object.hasOwn(PET_DEFS,id))
    || !Array.isArray(p.stash) || p.stash.length > STASH_CAPACITY || !Array.isArray(p.pending)
    || !p.starter.every(link => exact(link,['capacity','slots']))) return false;
  const a = p.achievements;
  if (!exact(a,Object.keys(defaults.permanent.achievements)) || !count(a.kills) || !count(a.salvaged)
    || !unique(a.earned) || !unique(a.claimed) || !a.earned.every(n => ACHIEVEMENTS.some(d=>d.id === n))
    || !a.claimed.every(n => a.earned.includes(n)) || !Array.isArray(a.extracted) ||
    !a.extracted.every(e => exact(e,['arena','torment']) && textId(e.arena) && Object.hasOwn(ARENAS,e.arena)
      && tier(e.torment) && e.torment <= p.highestTorment) || !unique(a.extracted.map(e => e.arena + e.torment))) return false;
  for (const [key,n] of Object.entries(p.meta)) {
    if (!Object.hasOwn(META_NODES,key) || !count(n)) return false;
    const node = META_NODES[key as keyof typeof META_NODES];
    if (node.tier === 'paragon' ? n > 0 && !a.extracted.some(e=>e.torment === 6)
      : n > node.costs.length || (node.tier === 'forbidden' && n > 0 && p.highestTorment < 3)) return false;
  }
  const items = [...p.stash, ...p.pending];
  if (raid !== null) {
    if (!exact(raid,['raidId','startRevision','arena','torment','petId','seed','bringIn','protected','volatileCheckpoint','seq'])
      || !textId(raid.raidId) || !count(raid.seed) || !count(raid.seq) || !count(raid.startRevision)
      || raid.startRevision >= save.revision || !textId(raid.arena) || !Object.hasOwn(ARENAS,raid.arena)
      || !tier(raid.torment) || raid.torment > p.highestTorment || raid.petId !== p.selectedPetId || p.pending.length
      || !Array.isArray(raid.bringIn) || !Array.isArray(raid.protected) || raid.bringIn.length !== Object.keys(p.loadout).length
      || !raid.bringIn.every(b => exact(b,['slot','item']) && textId(b.slot) && b.item.uid === p.loadout[b.slot])) return false;
    const pet = PET_DEFS[raid.petId];
    const qty = (reason: string) => raid.protected.filter(e => e.reason === reason).length;
    const cp = raid.volatileCheckpoint;
    if (!exact(cp,['carried','tick','escortUids']) || !count(cp.tick) || !count(cp.carried)
      || cp.carried > bagCapacity(save) || cp.carried < qty('soul') + cp.escortUids.length
      || !uids(cp.escortUids) || qty('bag') > pet.secureSlots || qty('escort') > pet.escortSlots
      || cp.escortUids.length > pet.escortSlots || (cp.escortUids.length && qty('escort'))
      || (raid.seq === 0 ? cp.tick !== 0 || cp.carried !== 0 || raid.protected.length !== 0
        : cp.tick < WAVE_RULES.firstTick || raid.protected.length > raid.seq + Math.max(0,qty('escort') - 1))) return false;
    const { minLevel, maxLevel } = TORMENTS[raid.torment];
    let escortTick: number | undefined;
    for (const entry of raid.protected) {
      const { item, reason } = entry;
      if (!exact(entry,reason === 'escort' ? ['reason','item','completedTick'] : ['reason','item'])
        || !['soul','bag','escort'].includes(reason) || item.rank !== 0 || item.foundry
        || item.iLvl < minLevel || item.iLvl > maxLevel || item.unextracted !== (reason === 'soul')
        || isSpecial(item.rarity) !== (reason === 'soul')) return false;
      if (entry.reason === 'escort') {
        if (!count(entry.completedTick) || entry.completedTick < WAVE_RULES.firstTick + pet.escortTicks
          || entry.completedTick > cp.tick || (escortTick !== undefined && escortTick !== entry.completedTick)) return false;
        escortTick = entry.completedTick;
      }
    }
    items.push(...raid.bringIn.map(b=>b.item), ...raid.protected.map(b=>b.item));
    if (items.some(i=>cp.escortUids.includes(i.uid))) return false;
  }
  const moduleUids = [...p.starter.flatMap(c=>c.slots),...p.starterPool].map(m=>m.uid);
  if (!items.every(isValidItem) || !uids(items.map(i=>i.uid)) || !uids(moduleUids)) return false;
  checkStarter(p, raid ? raid.bringIn.map(b => b.item) : p.stash, allowLegacyRepair);
  if (receipt !== null && (!exact(receipt,['raidId','arena','torment','currency','outcome','returned','lost','unlocked'])
    || !textId(receipt.raidId) || receipt.raidId === raid?.raidId || !textId(receipt.arena) || !Object.hasOwn(ARENAS,receipt.arena)
    || !tier(receipt.torment) || !tier(receipt.unlocked) || receipt.torment > receipt.unlocked || receipt.unlocked > p.highestTorment
    || !['extracted','death','interrupted','abandoned'].includes(receipt.outcome) || !validCurrency(receipt.currency)
    || !uids(receipt.returned) || !uids(receipt.lost) || !unique([...receipt.returned,...receipt.lost])
    || (receipt.outcome === 'extracted' ? receipt.lost.length : Object.values(receipt.currency).some(Boolean)))) return false;
  return true;
}
export function validateSaveDataV2(value: unknown): value is SaveDataV2 {
  try { return validate(value, false); }
  catch { return false; }
}
export function decodeSaveV2(raw: string): SaveDataV2 | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (validateSaveDataV2(value)) return value;
    // Repair only this private parse result, then require the same checks as a new commit.
    return validate(value, true) && validateSaveDataV2(value) ? value : null;
  } catch { return null; }
}
