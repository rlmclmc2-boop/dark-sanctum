import { expect, it } from 'vitest';
import manifest from '../../../public/assets/runtime/manifest.json';
import { isV2AssetManifest, assertV2Catalogs, rollItem, computeStats, settleRaid } from '..';
import { ACHIEVEMENTS, META_TREE, PET_DEFS, nodeCost, MAGE_MODULES, LEGENDARIES, DUO_BOONS, AFFIX_POOL,
  ENHANCE_COSTS, CLASS_DEFS, VISUAL_SLOTS, ARENAS, TORMENTS, BOSS_DEFS, ENEMY_DEFS } from '../../data';
import { createFreshSave, validateSaveDataV2, advanceTutorial, collectXp, startRaid, xpNext, sanctuaryAction } from '..';

it('publishes one playable class and a complete cross-referenced V2 catalog', () => {
  expect(Object.keys(CLASS_DEFS)).toEqual(['hero-4']);
  expect(Object.keys(ARENAS)).toHaveLength(4);
  expect(Object.keys(TORMENTS)).toHaveLength(6);
  expect(Object.keys(ENEMY_DEFS)).toHaveLength(12);
  expect(Object.keys(BOSS_DEFS)).toHaveLength(4);
  expect(Object.keys(PET_DEFS)).toHaveLength(6);
  expect(MAGE_MODULES).toHaveLength(28);
  expect(DUO_BOONS).toHaveLength(6);
  expect(LEGENDARIES).toHaveLength(10);
  expect(AFFIX_POOL).toHaveLength(20);
  for (const slot of VISUAL_SLOTS) for (const rarity of ['gold','rainbow'])
    expect(LEGENDARIES.filter(d => d.slot === slot && d.rarity === rarity)).toHaveLength(1);
});
it('recomputes every progression total from the individual purchase and reward rows', () => {
  const total = (costs: { embers: number; crystals: number }[]) =>
    [costs.reduce((n,c)=>n+c.embers,0),costs.reduce((n,c)=>n+c.crystals,0)];
  const costs = META_TREE.flatMap(n=>n.costs);
  expect(total(META_TREE.filter(n=>n.tier==='beginner').flatMap(n=>n.costs))).toEqual([14920,0]);
  expect(total(META_TREE.filter(n=>n.tier==='forbidden').flatMap(n=>n.costs))).toEqual([10300,135]);
  expect(total([...costs,...Object.values(PET_DEFS).map(p=>p.cost)])).toEqual([27320,148]);
  expect(ACHIEVEMENTS).toHaveLength(16);
  expect(total(ACHIEVEMENTS.map(a=>a.reward))).toEqual([3170,44]);
  expect(nodeCost('paragonHp',123)).toEqual({ embers:3125, crystals:0 });
  expect(ENHANCE_COSTS.reduce((n,c)=>n+c.gold,0)).toBe(8880);
  expect(ENHANCE_COSTS.reduce((n,c)=>n+c.shards,0)).toBe(444);
});
it('advances tutorial once and only replays by explicit request', () => {
  const fresh = createFreshSave();
  expect(validateSaveDataV2(fresh)).toBe(true);
  let tutorial = fresh.tutorial;
  expect(advanceTutorial(tutorial,2)).toBe(tutorial);
  for (const step of [1,2,3,4,5]) tutorial = advanceTutorial(tutorial,step);
  expect(tutorial).toMatchObject({active:false,completed:true,stepsDone:[1,2,3,4,5]});
  expect(advanceTutorial(tutorial,1)).toBe(tutorial);
  const skipped = advanceTutorial(advanceTutorial(tutorial,'replay'),'skip');
  expect(advanceTutorial(skipped,1)).toMatchObject({active:false,skipped:true});
});
it('retains XP overflow and queues each sequential choice without resurrecting the player', () => {
  expect([1,5,10,15,20].map(xpNext)).toEqual([57,225,615,1205,1995]);
  const { run } = startRaid(createFreshSave(),{raidId:'xp',seed:4,torment:1,arena:'crypt'});
  expect(run).toMatchObject({level:1,xp:0,hp:120,shield:0,blinkCharges:2});
  expect(collectXp(run,57+87+1,0)).toMatchObject({run:{level:3,xp:1,hp:148},choices:[2,3]});
  expect(collectXp({...run,hp:0},5000,0).choices).toEqual([]);
  expect(collectXp({...run,level:20},1995,0).run.level).toBe(21);
});
it('opens high tiers and infinite nodes only at the specified milestones', () => {
  let save = createFreshSave();
  save.permanent.currency.embers = 10000;
  save.permanent.currency.crystals = 200;
  expect(()=>sanctuaryAction(save,{kind:'buyNode',id:'duo'})).toThrow();
  save.permanent.highestTorment = 6;
  expect(()=>sanctuaryAction(save,{kind:'buyNode',id:'paragonHp'})).toThrow();
  save.permanent.achievements.extracted.push({arena:'crypt',torment:6});
  for (const id of ['links','links','paragonHp','paragonHp'] as const)
    save = sanctuaryAction(save,{kind:'buyNode',id});
  expect(save.permanent.starter.map(l=>l.capacity)).toEqual([4,4,4,4,4]);
  expect(save.permanent.currency.embers).toBe(10000-2150-50-75);
  expect(validateSaveDataV2(save)).toBe(true);
});

it('validates the runtime manifest contract including pet models and both audio formats',()=>{
  expect(()=>assertV2Catalogs()).not.toThrow();
  expect(isV2AssetManifest(manifest)).toBe(true);
  const bad=structuredClone(manifest);
  const audio=bad.assets.find(a=>a.role==='audio')!;
  Reflect.deleteProperty(audio.variants,'m4a');
  expect(isV2AssetManifest(bad)).toBe(false);
  expect(isV2AssetManifest({...manifest,assets:manifest.assets.filter(a=>a.assetId!=='pet-4')})).toBe(false);
});
it('resets temporary chains, choices, Duo cards, counters and combat resources on every departure',()=>{
  const save=createFreshSave();
  save.permanent.highestTorment=3;
  save.permanent.meta={starter:1,reroll:2,ban:1};
  save.permanent.starterPool=[{uid:'bonus',id:'sum_turret'}];
  const first=startRaid(save,{raidId:'first',seed:11,arena:'citadel',torment:2});
  const {run}=collectXp(first.run,150,0);
  expect(run.pendingChoices).toEqual([2,3]);
  run.links[0].slots.push({uid:'extra',id:'mod_focus'});
  run.pool.pop();
  run.duos.push('duo_thermal');
  run.banned.push('sum_imp');
  run.bans=run.rerolls=run.blinkCharges=0;
  run.progress.reactions=123;
  const result=settleRaid(first.save,'first',{outcome:'abandoned',run});
  const second=startRaid(result,{raidId:'second',seed:12,arena:'crypt',torment:1});
  expect(second.run).toMatchObject({level:1,xp:0,blinkCharges:2,bans:1,rerolls:2,progress:{reactions:0},
    pool:save.permanent.starterPool,duos:[],banned:[],links:save.permanent.starter,pendingChoices:[]});
  expect(JSON.stringify(result)).not.toMatch(/duo_thermal|mod_focus|sum_imp/);
});
it('heals by the full level-up HP delta including the changing release of carried gear',()=>{
  const save=createFreshSave();
  const coat=rollItem({uid:'coat',rarity:'rainbow',iLvl:20,slot:'clothes'},()=>0.25);
  save.permanent.stash.push(coat);
  save.permanent.loadout.clothes=coat.uid;
  const {run}=startRaid(save,{raidId:'level',seed:0,arena:'crypt',torment:1});
  const stats={equipment:[coat],bringIn:new Set([coat.uid])};
  run.hp-=20;
  const next=collectXp(run,57,0,stats);
  expect(next.run.hp).toBeCloseTo(computeStats({...stats,level:2}).combat.maxHp-20);
});
