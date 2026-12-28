import { describe, expect, it } from 'vitest';
import manifest from '../../../public/assets/runtime/manifest.json';
import { CLASS_DEFS, MAGE_BASE_STATS } from '../../data/classes';
import { ARENAS, ASTRAL_COLOSSUS, BOSS_DEFS, BOSS_ORDER, ELITE_AFFIX_DEFS, ELITE_ENEMIES,
  ENEMY_DEFS, REGULAR_ENEMIES, TORMENTS } from '../../data/enemies';
import {
  AFFIX_POOL, ENHANCE_COSTS, GAMBLE_WEIGHTS, RARITIES, RARITY_META, SALVAGE_POLICIES, VISUAL_SLOTS,
  affixTier, getSalvageYield, isValidItem, salvageCandidates,
} from '../../data/items';
import { LEGENDARIES, legendaryFor } from '../../data/legendaries';
import type { ArenaId, EquipVisualSlot, Rarity, Torment } from '../../types/game';
import { expectedSalvage, gambleItem, itemDropChance, rarityProbabilities, reforgeItem, rollDropBundle, rollItem } from '../LootSystem';
import { bringInFactor, computeStats, encounterStats, itemBonuses, normalWaveTicks, withinPickupRadius } from '../StatCalculator';

function gear(slot: EquipVisualSlot, rarity: Rarity, iLvl = 25, roll = 0) {
  return rollItem({ slot, rarity, uid: slot + rarity, iLvl }, () => roll);
}
const top = 1 - Number.EPSILON;

describe('V2 gear catalog and stat synthesis', () => {
  it('has a unique matching legendary and mythic in each of the five slots', () => {
    expect(LEGENDARIES).toHaveLength(10);
    expect(new Set(LEGENDARIES.map(d=>d.id)).size).toBe(10);
    expect(VISUAL_SLOTS).toHaveLength(5);
    for (const slot of VISUAL_SLOTS) for (const rarity of ['gold','rainbow'] as const) {
      const rule = legendaryFor(slot,rarity);
      expect(gear(slot,rarity)).toMatchObject({ legendaryId:rule.id, baseStats:rule.baseStats });
      expect(gambleItem(slot,6,'x',()=>top).legendaryId).toBe(legendaryFor(slot,'rainbow').id);
    }
    expect(gear('clothes','rainbow').legendaryId).toBe('leg_foundry');
    expect(gear('amulet','rainbow').legendaryId).toBe('leg_triune');
  });
  it('rolls exact tier endpoints and validates every slot, rarity and level without replacement', () => {
    expect(AFFIX_POOL).toHaveLength(20);
    expect(AFFIX_POOL.map(d=>d.stat).sort()).toEqual(Object.keys(MAGE_BASE_STATS).sort());
    expect(AFFIX_POOL.filter(d=>d.kind==='integer').map(d=>d.stat)).toEqual([
      'projectileCount','chainCount','pierceCount','splitCount','maxMinions',
    ]);
    expect([1,6,7,12,13,19,20,25].map(affixTier)).toEqual([1,1,2,2,3,3,4,4]);
    for (let level=1;level<=25;level++) for (const slot of VISUAL_SLOTS) for (const rarity of RARITIES) {
      for (const roll of [0,top]) {
        const item = gear(slot,rarity,level,roll);
        expect(isValidItem(item)).toBe(true);
        expect(new Set(item.affixes.map(a=>a.stat)).size).toBe(RARITIES.indexOf(rarity));
      }
    }
    expect(gear('shoes','green',19,0).affixes[0]).toEqual({ stat:'maxHp', value:65 });
    expect(gear('weapon','green',7,top).affixes[0]).toEqual({ stat:'elementalMastery', value:48 });
    expect(gear('weapon','rainbow',20,top).affixes[0]).toEqual({ stat:'triggerCdr', value:0.28 });
  });
  it('rejects altered bases, rules, duplicate fields, off-grid values and incompatible slots', () => {
    const item = gear('weapon','blue');
    for (const patch of [{ baseStats:{ spellPower:99 } },{ legendaryId:'leg_stormfork' },{ iLvl:26 },
      { rank:13 },{ unextracted:true },{ slot:'ring1' },{ unknown:42 },
      { affixes:[item.affixes[0], item.affixes[0]] },{ affixes:[item.affixes[0],{ stat:'castSpeed',value:0.1401 }] },
      { affixes:[item.affixes[0],{ stat:'armor',value:18 }] }]) {
      expect(isValidItem({ ...item,...patch })).toBe(false);
    }
  });
  it('totals 8880 gold and 444 shards and scales carried integer values separately from their bases', () => {
    expect(ENHANCE_COSTS).toHaveLength(13);
    expect(ENHANCE_COSTS.reduce((s,c)=>[s[0]+c.gold,s[1]+c.shards],[0,0])).toEqual([8880,444]);
    const item = gear('weapon','gold');
    item.rank = 12;
    item.affixes = [{stat:'chainCount',value:3},{stat:'projectileCount',value:2},{stat:'spellPower',value:30}];
    expect(isValidItem(item)).toBe(true);
    expect([1,7,13,50].map(bringInFactor)).toEqual([0.4,0.7,1,1]);
    const start = itemBonuses(item,1,true);
    expect(start).toMatchObject({ chainCount:1,projectileCount:0 });
    expect(start.spellPower).toBeCloseTo((18 + 30 * 1.65) * 1.96 * 0.4,12);
    expect(itemBonuses(item,1,false)).toMatchObject({ chainCount:4,projectileCount:2 });
    const { combat, rules } = computeStats({ equipment:[item], bringIn:new Set([item.uid]) });
    expect(combat.chainCount).toBe(1);
    expect(rules.leg_stormfork).toBe(true);
    expect(itemBonuses(item,13,true)).toEqual(itemBonuses(item,1,false));
  });
  it('applies the pet and magnet once to direct equipment pickup and caps the remaining projections', () => {
    const { utility, combat } = computeStats();
    expect(combat).toEqual(MAGE_BASE_STATS);
    expect(utility).toMatchObject({ pickupRadius:4, xpGain:0.1, bagCapacity:12, magicFind:0, extractionTicks:240 });
    expect(withinPickupRadius(4,0,utility)).toBe(true);
    expect(withinPickupRadius(4.01,0,utility)).toBe(false);
    expect(computeStats({ meta:{magnet:6} }).utility.pickupRadius).toBe(7);
    expect(computeStats({ petId:'pet-1',meta:{magicFind:6} }).utility.magicFind).toBe(0.75);
    expect(computeStats({ petId:'pet-3',meta:{bag:6,magicFind:6,extraction:4} }).utility)
      .toMatchObject({ bagCapacity:38, magicFind:0.6, extractionTicks:144 });
    expect(computeStats({ level:5,meta:{blessing:5,paragonHp:1,paragonPower:2,paragonMastery:1,paragonMinion:2} }).combat)
      .toMatchObject({ maxHp:259,spellPower:51,armor:10,maxMinions:7,minionDamage:0.04,elementalMastery:5 });
    expect(computeStats({ bonuses:Object.fromEntries(Object.keys(combat).map(k=>[k,100])) }).combat)
      .toMatchObject({ maxMinions:20,moveSpeed:10.5,castSpeed:2,cooldownReduction:0.7,critChance:1,
        triggerChance:2,triggerCdr:0.65,lifesteal:0.15,areaBonus:2,projectileCount:5,chainCount:4,pierceCount:4,splitCount:2 });
  });
});

describe('Independent loot and forge', () => {
  const rows = [
    [1,0,'normal',[62,28,9.7,0.28,0.02]],
    [1,0,'elite',[0,46,52,1.85,0.15]],
    [1,0,'boss',[0,0,94.5,5,0.5]],
    [4,0.3,'normal',[61.7158,27.8717,9.6555,0.7065,0.0505]],
    [4,0.3,'elite',[0,44.6299,50.4511,4.5501,0.3689]],
    [4,0.3,'boss',[0,0,87.1430,11.6882,1.1688]],
    [6,0.75,'normal',[61.2830,27.6762,9.5878,1.3561,0.0969]],
    [6,0.75,'elite',[0,42.6716,48.2375,8.4091,0.6818]],
    [6,0.75,'boss',[0,0,77.8098,20.1729,2.0173]],
  ] as const;
  it.each(rows)('matches T%i at MF %f for %s', (tier,mf,source,expected) => {
    const p = rarityProbabilities(source,tier,mf);
    expect(p.reduce((a,b)=>a+b,0)).toBeCloseTo(1,14);
    expect(p.map(v=>Number((100*v).toFixed(4)))).toEqual(expected);
  });
  it('normalizes all tiers, arenas and sources at every percentage through the cap', () => {
    for (let t=1;t<=6;t++) for (let i=0;i<=75;i++) for (const arena of Object.keys(ARENAS)) {
      for (const source of ['normal','enhanced','elite','chest','boss'] as const) {
        const p = rarityProbabilities(source,t as Torment,i/100,arena as ArenaId);
        expect(p.every(x=>x>=0 && x<=1) && Math.abs(p.reduce((a,b)=>a+b,0)-1)<1e-14).toBe(true);
      }
    }
    expect(rarityProbabilities('normal',6,1)).toEqual(rarityProbabilities('normal',6,0.75));
    expect(itemDropChance('normal',0.75)).toBeCloseTo(0.006875);
    expect(itemDropChance('enhanced',0.75)).toBeCloseTo(0.055);
  });
  it('makes independent drops, supports module exclusions and keeps crystals separate from quality', () => {
    const rng = { count:()=>0.99, rarity:()=>top, slot:()=>top, level:()=>top, affix:()=>0,
      crystal:()=>0.41, module:()=>0 };
    const options = { torment:3, arena:'citadel', magicFind:0.75, uid:'source' } as const;
    for (let i=0;i<100;i++) {
      expect(rollDropBundle({ ...options, source:'normal' },rng).items).toEqual([]);
    }
    const boss = rollDropBundle({ ...options, source:'boss' },rng);
    expect(boss).toMatchObject({ xp:220,gold:100,shards:5,crystals:0 });
    expect(boss.items).toHaveLength(3);
    expect(new Set(boss.items.map(i=>i.uid)).size).toBe(3);
    expect(boss.modules).toHaveLength(2);
    for (const item of boss.items) expect(item).toMatchObject({ iLvl:16,slot:'ring',rarity:'rainbow',legendaryId:'leg_eclipse' });
    const chest = rollDropBundle({ ...options, source:'chest', banned:new Set(['core_meteor']) },
      { ...rng,module:()=>0.05 });
    expect(chest.items).toHaveLength(2);
    expect(chest.modules).toEqual([{ uid:'source:module:0', id:'core_tidebolt' }]);
    expect(chest).toMatchObject({ xp:0,gold:20,shards:0,crystals:0 });
  });
  it('locks exactly one reforge roll and keeps every physical property and extraction flag', () => {
    const item = { ...gear('amulet','rainbow'), rank:11, unextracted:true };
    const next = reforgeItem(item,1,()=>top);
    expect(next).toEqual({ ...item, affixes:next.affixes });
    expect(next.affixes[1]).toEqual(item.affixes[1]);
    expect(next.affixes[0]).not.toEqual(item.affixes[0]);
    expect(isValidItem(next)).toBe(true);
    expect(() => reforgeItem({ ...item,locked:true },1,()=>0)).toThrow();
    expect(() => reforgeItem(item,-1,()=>0)).toThrow();
    expect(() => reforgeItem(gear('shoes','green'),0,()=>0)).toThrow();
    expect(GAMBLE_WEIGHTS).toEqual([0,0.3,0.61,0.08,0.01]);
    expect(gambleItem('clothes',6,'x',()=>0)).toMatchObject({ iLvl:20,rank:0,rarity:'green',unextracted:false });
  });
  it('projects three salvage policies and discounts both base and enhancement on protected loot', () => {
    const gold = gear('ring','gold'), rainbow = gear('shoes','rainbow'), blue = gear('shoes','blue');
    const list = [gold, { ...gold,uid:'duplicate' },rainbow,blue];
    expect(SALVAGE_POLICIES.map(p=>salvageCandidates(list,p).map(i=>i.uid))).toEqual([
      [blue.uid],['duplicate',blue.uid],list.map(i=>i.uid),
    ]);
    expect(getSalvageYield({ ...gold,rank:12,unextracted:true })).toEqual({ embers:3,shards:4,gold:20,shardFifths:0 });
    expect(getSalvageYield({ ...rainbow,rank:12,unextracted:true })).toEqual({ embers:9,shards:7,gold:50,shardFifths:0 });
    expect(getSalvageYield({ ...blue,rank:3,foundry:true })).toEqual({ embers:5,shards:14,gold:60,shardFifths:8 });
    for (const key of ['embers','shards','gold'] as const) {
      const avg = RARITIES.reduce((sum,r,i)=>sum+GAMBLE_WEIGHTS[i]*RARITY_META[r].salvage[key],0);
      expect(avg).toBeCloseTo({ embers:6.95,shards:8.18,gold:65.10 }[key],10);
    }
  });
  const samples = [
    [1,0,12,130,10,4,1,1,[37.02,37.20,47.11,0]],
    [2,0.1,15,205,20,7,3,1,[57.84,58.64,78.24,0]],
    [3,0.2,18,280,27,12,4,2,[79.16,83.48,127.09,1.16]],
    [4,0.3,21,350,35,18,5,3,[91.93,106.23,181.40,2.70]],
    [4,0.4,24,410,41,23,7,3,[103.80,125.81,216.14,2.95]],
    [5,0.5,27,460,47,27,8,4,[110.08,158.31,283.93,4.955]],
    [6,0.75,30,500,52,32,9,4,[113.50,206.29,367.84,6.40]],
  ] as const;
  it.each(samples)('reproduces the capped salvage and crystal sample at T%i with MF %f', (tier,mf,cap,normal,enhanced,elite,chest,boss,expected) => {
    const result = expectedSalvage({normal,enhanced,elite,chest,boss},cap,tier,mf);
    expect([result.keep,result.duplicates,result.all].map(n=>Number(n.toFixed(2)))).toEqual(expected.slice(0,3));
    expect(result.crystals).toBeCloseTo(expected[3],10);
  });
});

describe('Arena and enemy definitions', () => {
  it('resolves every character model and boss part by asset ID', () => {
    expect(Object.keys(CLASS_DEFS)).toEqual(['hero-4']);
    expect(Object.keys(ARENAS)).toHaveLength(4);
    expect(Object.keys(TORMENTS)).toHaveLength(6);
    expect(Object.keys(REGULAR_ENEMIES)).toHaveLength(9);
    expect(Object.keys(ELITE_ENEMIES)).toHaveLength(3);
    expect(Object.keys(ELITE_AFFIX_DEFS)).toHaveLength(6);
    expect(Object.keys(BOSS_DEFS)).toHaveLength(4);
    expect(BOSS_DEFS.boss_golem.height).toBe(4.25);
    expect(ASTRAL_COLOSSUS.height).toBe(3.6);
    const ids = new Set(manifest.assets.map(entry=>entry.assetId));
    for (const item of [...Object.values(CLASS_DEFS), ...Object.values(ENEMY_DEFS), ...Object.values(BOSS_DEFS), ASTRAL_COLOSSUS]) {
      expect(ids.has(item.assetId)).toBe(true);
    }
    for (const def of Object.values(BOSS_DEFS)) {
      expect(def.actions.map(a=>a.phase)).toEqual([1,1,2,3]);
      for (const part of def.parts) expect(ids.has(part.assetId)).toBe(true);
    }
  });
  it('scales at actual spawn time with boss-only HP factors and constant foundry armor', () => {
    for (const [tier,ordinal,hp] of [[1,1,4232.46],[2,2,20064],[3,2,32832],[4,3,85983.05],
      [5,4,377395.20],[6,4,628992]] as const) {
      const base = BOSS_DEFS[BOSS_ORDER[ordinal-1]];
      const stats = encounterStats(base,'boss',tier,'foundry',ordinal*180*60);
      expect(stats.maxHp).toBeCloseTo(hp,2);
      expect(stats.armor).toBe(base.baseArmor+20);
    }
    expect([0, 3599, 3600, 4*3600, 5*3600, 15*3600].map(normalWaveTicks)).toEqual([38, 38, 37, 34, 33, 33]);
  });
});
