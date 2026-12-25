import { expect, it } from 'vitest';
import type { EquipVisualSlot, Rarity, Torment } from '../../types/game';
import { changeProtection, checkEquipment, createFreshSave, rollItem, sanctuaryAction, settleRaid,
  startRaid, validateSaveDataV2 } from '..';
import { getSalvageYield } from '../../data/items';

const item = (uid:string,rarity:Rarity='blue',slot:EquipVisualSlot='weapon')=>
  rollItem({uid,rarity,slot,iLvl:25},()=>0.1);
const params={raidId:'ra',arena:'foundry',seed:44,torment:1} as const;
it('enforces both soul and physical caps, matching slots and unique equipped powers',()=>{
  const items=[item('r','rainbow','ring'),item('g','gold','ring'),item('copy','gold','ring'),item('blue'),item('w','gold')];
  expect(checkEquipment({ring1:'r'},items,0).cost).toBe(3);
  expect(()=>checkEquipment({ring1:'g',weapon:'w'},items,0)).toThrow();
  expect(checkEquipment({ring1:'g',weapon:'w'},items,1).cost).toBe(4);
  expect(()=>checkEquipment({ring1:'g',ring2:'r'},items,1)).toThrow();
  expect(checkEquipment({ring1:'g',ring2:'r'},items,2).cost).toBe(5);
  expect(()=>checkEquipment({ring1:'g',ring2:'copy'},items,2)).toThrow();
  expect(()=>checkEquipment({ring1:'g',ring2:'g'},items,2)).toThrow();
  expect(()=>checkEquipment({ring1:'g',ring2:'r',weapon:'w'},items,2)).toThrow();
  expect(()=>checkEquipment({weapon:'blue'},items,2)).toThrow();
  expect(()=>checkEquipment({clothes:'w'},items,1)).toThrow();
});
it('preserves the original escrow, discounts newly bound loot and clears flags only on a later extraction',()=>{
  const save=createFreshSave();
  save.permanent.stash.push(item('original','gold'));
  save.permanent.loadout.weapon='original';
  const start=startRaid(save,params);
  expect(start.save.permanent.stash).toHaveLength(0);
  const next=changeProtection(start,{kind:'pickup',item:item('new','rainbow')});
  next.run.items.push(item('lost'));
  next.run.equipped={weapon:'lost'};
  next.run.currency.crystals=2;
  next.run.progress.kills=500;
  const death=settleRaid(next.save,'ra',{outcome:'death',run:next.run});
  expect(death.permanent.stash.map(i=>[i.uid,i.unextracted])).toEqual([['original',false],['new',true]]);
  expect(death.permanent.achievements.kills).toBe(0);
  expect(death.permanent.currency.crystals).toBe(0);
  expect(getSalvageYield(death.permanent.stash[1])).toMatchObject({embers:9,shards:5,gold:50});
  const again=startRaid(sanctuaryAction(death,{kind:'equip',slot:'weapon',uid:'new'}),{...params,raidId:'rb'});
  again.run.equipped={};
  again.run.items.push(item('new-local'));
  again.run.currency.gold=90;
  again.run.tick=184*60;
  again.run.progress.firstCycleBosses=[1];
  again.run.progress.allBossesDefeated=[1];
  const win=settleRaid(again.save,'rb',{outcome:'extracted',run:again.run});
  expect(win.permanent.stash.map(i=>[i.uid,i.unextracted,i.foundry])).toEqual([
    ['original',false,false],['new',false,false],['new-local',false,true],
  ]);
  expect(win.permanent.currency.gold).toBe(90);
  expect(win.permanent.highestTorment).toBe(2);
  expect(win.permanent.achievements.earned).toEqual([13,1]);
  expect(validateSaveDataV2(win)).toBe(true);
  expect(settleRaid(win,'rb',{outcome:'death'})).toBe(win);
});
it('overflow enters a read-only pending list, blocks departure, and can only be claimed into free slots',()=>{
  const save=createFreshSave();
  save.permanent.stash=Array.from({length:120},(_,i)=>item('stash'+i));
  const {run,save:active}=startRaid(save,params);
  run.items.push(item('overflow'));
  run.tick=184*60;
  const win=settleRaid(active,'ra',{outcome:'extracted',run});
  expect(win.permanent.stash).toHaveLength(120);
  expect(win.permanent.pending.map(i=>i.uid)).toEqual(['overflow']);
  expect(()=>startRaid(win,{...params,raidId:'next'})).toThrow();
  expect(()=>sanctuaryAction(win,{kind:'claimPending',uid:'overflow'})).toThrow();
  const free=sanctuaryAction(win,{kind:'salvage',uids:['stash0']});
  const claimed=sanctuaryAction(free,{kind:'claimPending',uid:'overflow'});
  expect(claimed.permanent.pending).toEqual([]);
  expect(validateSaveDataV2(claimed)).toBe(true);
});
it('checks full-bag swaps atomically and rejects duplicate pickup, worn and locked targets',()=>{
  const state=startRaid(createFreshSave(),params);
  state.run.items=Array.from({length:12},(_,i)=>item('loot'+i));
  state.run.equipped.weapon='loot1';
  state.run.items[2].locked=true;
  const pickup={kind:'pickup',item:item('soul','gold')} as const;
  for (const replaceUid of [undefined,'loot1','loot2','missing'])
    expect(()=>changeProtection(state,{...pickup,replaceUid})).toThrow();
  const result=changeProtection(state,{...pickup,replaceUid:'loot0'});
  expect(result.persistent).toBe(true);
  expect(result.displaced?.uid).toBe('loot0');
  expect(result.run.items).toHaveLength(11);
  expect(()=>changeProtection(result,{...pickup,replaceUid:'loot3'})).toThrow();
  expect(state.run.items).toHaveLength(12);
});
it('credits foundry shard fifths across actions and uses separate rank returns',()=>{
  const save=createFreshSave();
  save.permanent.stash=['a','b','c'].map(uid=>({...item(uid,'white'),foundry:true,rank:1}));
  const first=sanctuaryAction(save,{kind:'salvage',uids:['a','b']});
  expect(first.permanent.shardFifths).toBe(4);
  expect(first.permanent.currency.shards).toBe(8);
  const final=sanctuaryAction(first,{kind:'salvage',uids:['c']});
  expect(final.permanent.shardFifths).toBe(1);
  expect(final.permanent.currency.shards).toBe(13);
  expect(final.permanent.achievements.salvaged).toBe(3);
});
it('rejects illegal modifications before any draw and preserves a locked roll and extraction status',()=>{
  let save=createFreshSave();
  save.permanent.highestTorment=3;
  save.permanent.meta.reforge=1;
  save.permanent.currency={gold:10000,shards:1000,embers:200,crystals:5};
  const gold={...item('g','gold'),unextracted:true};
  save.permanent.stash.push(gold,item('w','white'));
  let calls=0;
  const rng=()=>{calls++;return 0.9;};
  expect(()=>sanctuaryAction(save,{kind:'reforge',uid:'g',index:3},rng)).toThrow();
  expect(()=>sanctuaryAction(save,{kind:'reforge',uid:'w',index:0},rng)).toThrow();
  gold.locked=true;
  expect(()=>sanctuaryAction(save,{kind:'enhance',uid:'g'})).toThrow();
  expect(()=>sanctuaryAction(save,{kind:'reforge',uid:'g',index:0},rng)).toThrow();
  expect(calls).toBe(0);
  gold.locked=false;
  for (let i=0;i<12;i++) save=sanctuaryAction(save,{kind:'enhance',uid:'g'});
  expect(save.permanent.currency).toMatchObject({gold:1120,shards:556});
  expect(()=>sanctuaryAction(save,{kind:'enhance',uid:'g'})).toThrow();
  const reforged=sanctuaryAction(save,{kind:'reforge',uid:'g',index:1},rng);
  expect(reforged.permanent.currency).toEqual({gold:520,shards:526,embers:100,crystals:3});
  expect(reforged.permanent.stash[0]).toMatchObject({rank:12,legendaryId:'leg_stormfork',unextracted:true});
  expect(reforged.permanent.stash[0].affixes[1]).toEqual(gold.affixes[1]);
  expect(()=>sanctuaryAction(reforged,{kind:'salvage',uids:['g']})).toThrow();
  expect(()=>sanctuaryAction(reforged,{kind:'salvage',uids:['w','g'],confirmed:true})).toThrow();
  const salvaged=sanctuaryAction(reforged,{kind:'salvage',uids:['g'],confirmed:true});
  expect(salvaged.permanent.currency).toEqual({gold:540,shards:530,embers:103,crystals:3});
});
it('uses the highest unlocked gambling band, then allows exactly one claim',()=>{
  const save=createFreshSave();
  save.permanent.highestTorment=6;
  save.permanent.currency={gold:800,embers:100,shards:0,crystals:0};
  const next=sanctuaryAction(save,{kind:'gamble',uid:'gamble',slot:'shoes'},()=>0.999);
  expect(next.permanent.stash[0]).toMatchObject({rarity:'rainbow',legendaryId:'leg_veil',iLvl:25,rank:0,unextracted:false});
  const paid=sanctuaryAction(next,{kind:'claim',id:'13'});
  expect(paid.permanent.currency).toEqual({gold:0,embers:250,shards:0,crystals:3});
  expect(()=>sanctuaryAction(paid,{kind:'claim',id:'13'})).toThrow();
});
it('counts only extracted progress and requires the correct first-cycle boss ordinal per tier',()=>{
  let save=createFreshSave();
  for(const torment of [1,2,3,4,5,6] as Torment[]) {
    const id='tier-'+torment;
    const {run,save:active}=startRaid(save,{...params,raidId:id,torment});
    run.progress.kills=200;
    run.tick=784*60;
    run.progress.firstCycleBosses=[];
    expect(settleRaid(active,id,{outcome:'extracted',run}).permanent.highestTorment).toBe(torment);
    run.progress.firstCycleBosses=[1,2,2,3,4,4].slice(torment-1,torment);
    run.progress.allBossesDefeated=[...run.progress.firstCycleBosses];
    save=settleRaid(active,id,{outcome:'extracted',run});
    expect(save.permanent.highestTorment).toBe(Math.min(6,torment+1));
  }
  expect(save.permanent.achievements.earned).toEqual(expect.arrayContaining([1,2,14,15]));
});

it('returns a trailing trigger to the pool on unequip and keeps the locked ember',()=>{
  const save=createFreshSave();
  save.permanent.highestTorment=3;
  save.permanent.meta.starter=1;
  save.permanent.stash.push(item('mobius','rainbow'));
  save.permanent.loadout.weapon='mobius';
  save.permanent.starter[0].slots.push({id:'trig_hit',uid:'tail'});
  expect(validateSaveDataV2(save)).toBe(true);
  const next=sanctuaryAction(save,{kind:'unequip',slot:'weapon'});
  expect(next.permanent.starter[0].slots).toEqual([{id:'core_ember',uid:'starter'}]);
  expect(next.permanent.starterPool).toEqual([{id:'trig_hit',uid:'tail'}]);
  expect(validateSaveDataV2(next)).toBe(true);
});
