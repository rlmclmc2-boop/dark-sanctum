import { expect, it } from 'vitest';
import { SaveSystemV2, SAVE_KEY, BACKUP_KEY, LEGACY_STORAGE_KEY, validateSaveDataV2, type LockPort } from '..';
import { isValidItem } from '../../data/items';
import { LegacySaveV1Schema, migrateLegacySaveV1ToV2 as migrate, type SaveDataV1 } from '../LegacySaveV1';


type OldItem = SaveDataV1['inventory'][number];
const slots = ['weapon', 'clothes', 'shoes', 'amulet', 'ring1', 'ring2'] as const;
function oldItem(i: number): OldItem {
  const slot = slots[i % 6];
  return {
    uid: 'old-' + i, baseId: 'original', name: '旧物', slot,
    visualSlot: slot === 'weapon' || slot === 'clothes' || slot === 'shoes' ? slot : 'accessory',
    itemLevel: 44, requiredLevel: 41, iconPath: 'icon', framePath: 'frame', bgPath: 'bg',
    rarity: i % 2 ? 'gold' : 'rainbow', baseStats: { maxMp: 20 }, enhanceLevel: 13 + i % 3,
    sellValue: 2, salvageShards: 1, salvageEssence: 1, locked: true,
    affixes: (['mpRegen', 'spellPower', 'spellPower'] as const).map((stat, j) => ({
      id: 'aff-' + j, name: '旧', stat, kind: 'prefix', tier: 1, minRoll: 2, maxRoll: 6, value: 3,
    })),
    legendaryPowerId: ['executioner', 'blood_tithe', 'frost_step', 'hallowed_flask', 'fracture', 'midas_touch'][i % 6],
  };
}
export function goldenV1(): SaveDataV1 {
  return {
    version: 1, savedAt: 123, selectedClassId: 'hero-3', selectedPetId: 'pet-0', unlockedPets: ['pet-0','pet-0'],
    classProgress: Object.fromEntries(slots.map((_, i) => ['hero-' + i, { level: 20, xp: 51, paragonLevel: i }])) as SaveDataV1['classProgress'],
    currency: { gold: 42.3, shards: 18.5, essence: 19.7 }, highestRiftCleared: 18, unlockedZones: ['floor_4','endless_rift'],
    equipment: Object.fromEntries(slots.map((s,i) => [s, oldItem(i)])) as SaveDataV1['equipment'],
    inventory: Array.from({length:24}, (_,i) => oldItem(6+i)), stash: Array.from({length:24}, (_,i) => oldItem(30+i)),
    settings: { masterVolume: 0.4, bgmVolume: 0.3, sfxVolume: 0.2, muted: true, cameraShake: true, damageNumbers: true,
      showFps: false, autoPickupGold: false, graphicsQuality: 'low' },
    statsSummary: { kills: 42, elitesKilled: 1, bossesKilled: 0, itemsLooted: 12, legendariesLooted: 3, deaths: 1, goldEarned: 400 },
  };
}
it('decodes the six classes and caps display requirements on a copy', () => {
  const fixture = goldenV1();
  const json = JSON.stringify(fixture);
  const decoded = LegacySaveV1Schema.decode(json);
  expect(decoded).toMatchObject({ classProgress: fixture.classProgress, unlockedZones: fixture.unlockedZones, currency: fixture.currency });
  expect(decoded?.equipment.weapon?.requiredLevel).toBe(20);
  expect(fixture.equipment.weapon?.requiredLevel).toBe(41);
  expect(Object.keys(decoded!.classProgress)).toHaveLength(6);
});
it('migrates all 54 objects, histories and settings deterministically without a refund', () => {
  const raw = JSON.stringify(goldenV1());
  const save = migrate(raw, 'hash');
  expect(migrate(raw, 'hash')).toEqual(save);
  expect(save.permanent).toMatchObject({ classId: 'hero-4', highestTorment: 1, selectedPetId: 'pet-0',
    unlockedPets: ['pet-0','pet-4'], currency: { gold:42, shards:18, embers:19, crystals:0 } });
  expect(save.settings).toMatchObject({ ambientVolume:0.3, uiVolume:0.2, muted:true, graphicsQuality:'low' });
  expect(save.legacyHistory?.excessRanks.slice(0,3).map(e=>e.excess)).toEqual([1,2,3]);
  expect(save.legacyHistory?.classProgress).toEqual(goldenV1().classProgress);
  const items = save.permanent.stash;
  expect(items).toHaveLength(54);
  expect(items[0]).toMatchObject({ legendaryId:'leg_mobius', affixes:expect.arrayContaining([{stat:'spellPower',value:26}]) });
  expect(items[3].legendaryId).toBe('leg_crown');
  expect(items[4].slot).toBe('ring');
  for (const item of items) {
    expect(item).toMatchObject({ iLvl:25, rank:12, locked:true, unextracted:false });
    expect(item).not.toHaveProperty('requiredLevel');
    expect(new Set(item.affixes.map(a=>a.stat)).size).toBe(item.rarity==='gold'?3:4);
    expect(JSON.stringify(item)).not.toMatch(/maxMp|mpRegen/);
  }
});
it('quarantines only conflicting duplicates and preserves original evidence', () => {
  const old = goldenV1();
  old.inventory[0] = { ...old.equipment.weapon!, isEquipped: false };
  old.stash[1] = { ...old.inventory[0], locked:false };
  old.unlockedPets = [];
  const save = migrate(JSON.stringify(old), 'source');
  expect(save.permanent.selectedPetId).toBe('pet-4');
  expect(save.permanent.stash).toHaveLength(52);
  expect(save.legacyHistory?.migrationConflicts).toEqual([{ key:'stash',index:1,uid:'old-0',evidence:old.stash[1] }]);
});
it('refuses unsafe balances and illegal V1 catalog entries before any conversions', () => {
  const old = goldenV1();
  old.currency.gold = 2 ** 53;
  expect(() => migrate(JSON.stringify(old), 's')).toThrow(RangeError);
  for (const patch of [{ legendaryPowerId: 'witching_hour' }, { visualSlot: 'ring' }, { enhanceLevel:16 }, { baseStats:{ unknown:1 } }]) {
    const raw = goldenV1();
    Object.assign(raw.inventory[0],patch);
    expect(LegacySaveV1Schema.decode(JSON.stringify(raw))).toBeNull();
  }
  expect(LegacySaveV1Schema.decode(JSON.stringify({...old,selectedClassId:'__proto__'}))).toBeNull();
});



it('accepts every destination template with exact tier boundaries and quantile rounding', () => {
  for (const level of [1,6,7,12,13,19,20,25,31]) {
    const old=goldenV1();
    old.inventory=[...slots].flatMap((_,i) => ['gold','rainbow','blue','green'].map((r,j) => {
      const item=oldItem(i);
      item.uid='quantile-'+i+'-'+j;
      item.itemLevel=level;
      item.rarity=r as OldItem['rarity'];
      delete item.legendaryPowerId;
      item.affixes=[{...item.affixes[0],stat: i===2?'moveSpeed':'critChance',minRoll:2,maxRoll:2,value:2}];
      return item;
    }));
    const next=migrate(JSON.stringify(old),'source');
    expect(next.permanent.stash.every(isValidItem)).toBe(true);
    expect(validateSaveDataV2(next)).toBe(true);
    if(level===1) {
      expect(next.permanent.stash[6].affixes[0]).toEqual({stat:'critChance',value:0.023});
      expect(next.permanent.stash[14].affixes[0]).toEqual({stat:'moveSpeed',value:0.23});
    }
  }
});
it('accepts only the frozen power, slot and rarity combinations, including old rainbow fallbacks',()=>{
  const old=goldenV1();
  for(const [slot,ids] of [
    ['weapon',['executioner','storm_fork','void_echo']],['clothes',['blood_tithe','last_vigil']],
    ['shoes',['frost_step','gale_stride']],['amulet',['hallowed_flask','witching_hour','void_echo']],
    ['ring1',['searing_seal','fracture','midas_touch']],['ring2',['searing_seal','fracture','midas_touch']],
  ] as const) {
    const item=old.equipment[slot]!;
    for(const id of ids) {
      item.legendaryPowerId=id;
      item.rarity='rainbow';
      expect(LegacySaveV1Schema.validate(old)).toBe(true);
      item.rarity='gold';
      expect(LegacySaveV1Schema.validate(old)).toBe(!['witching_hour','void_echo'].includes(id));
      item.rarity='rainbow';
    }
  }
});
it('migrates the original bytes exactly once even across restart and records the source hash',async()=>{
  const raw=JSON.stringify(goldenV1(),null,1);
  const values=new Map([[LEGACY_STORAGE_KEY,raw]]);
  const storage={getItem:(key:string)=>values.get(key)??null,setItem:(key:string,v:string)=>{
    expect(key).not.toBe(LEGACY_STORAGE_KEY);
    values.set(key,v);
  }};
  const locks:LockPort={request:async(_name,_options,fn)=>fn({})};
  const first=new SaveSystemV2(storage,locks);
  const result=await first.open();
  expect(result.status,first.reason).toBe('valid');
  expect(first.snapshot?.migrationSourceHash).toMatch(/^[a-f0-9]{64}$/);
  expect(first.snapshot?.permanent.stash).toHaveLength(54);
  expect(first.snapshot?.permanent.achievements.earned).toEqual([]);
  const primary=values.get(SAVE_KEY);
  expect(primary).toBeTruthy();
  expect(values.has(BACKUP_KEY)).toBe(false);
  await first.release();
  const second=new SaveSystemV2(storage,locks);
  await second.open();
  expect(second.snapshot).toEqual(first.snapshot);
  expect(values.get(SAVE_KEY)).toBe(primary);
  expect(values.get(LEGACY_STORAGE_KEY)).toBe(raw);
  expect(second.createNew()).toBe(false);
  await second.release();
});
