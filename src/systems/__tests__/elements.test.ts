import { expect, it } from 'vitest';
import type { Element, ElementalState } from '../../types/game';
import { activeShred, applyReactionStatus, clearTriune, elementalDefenses, elementalState, expireElements,
  masteryFactors, packetDamage, reactionDisplacement, reactionTargets, resolveElementHit, singularitySnapshot, spreadSingularity,
  tickElectroCharged, type BinaryReaction, type Cataclysm, type ElementHit } from '../ElementalSystem';

const cast = { rootCastId:'root', castId:'cast', ownerId:'hero', sourceId:'spell', chainId:'link',
  segmentId:'segment', depth:0, originFlags:{} };
function hit(state: ElementalState, tick: number, element: Element | null, options: Partial<ElementHit> = {}) {
  return resolveElementHit(state, { ...cast, casterId:'hero', tick, element, units:element ? 1 : 0, ...options });
}
const tri = { rules:{leg_triune:true} };
const recipes: [Cataclysm,Element[],number,number][] = [
  ['thermal_burst',['fire','water','ice'],91,4.5], ['plasma_storm',['water','fire','lightning'],78,4.5],
  ['absolute_zero',['ice','water','lightning'],66,4.5], ['prismatic_annihilation',['ice','fire','lightning'],117,3.2],
];
const pairs: Record<string,BinaryReaction> = {
  fire_water:'vaporize', fire_ice:'melt', ice_water:'freeze', lightning_water:'electro_charged',
  fire_lightning:'overload', ice_lightning:'superconduct',
};
for (const [id, elements, damage, radius] of recipes) {
  for (const first of elements) for (const second of elements.filter(e => e !== first)) {
    const third = elements.find(e => e !== first && e !== second)!;
    it([first,second,third].join(' > ') + ' yields only ' + id, () => {
      const a = hit(elementalState(),0,first,tri);
      const b = hit(a.state,30,second,tri);
      expect(b.reaction).toBe(pairs[[first,second].sort().join('_')]);
      expect(Object.keys(b.state.history)).toHaveLength(2);
      const c = hit(b.state,60,third,{...tri,heavy:true});
      expect(c.reaction).toBe(id);
      expect(c.tags).toEqual([id]);
      expect(c.packets[0]).toMatchObject({damage,radius});
      expect(c.state.auras).toEqual({});
      expect(c.state.history).toEqual({});
      expect(c.state.charge).toBeUndefined();
      expect(c.state.frozen?.expiry).toBe(id === 'absolute_zero' ? 210 : undefined);
      expect(c.amplification).toBe(id === 'thermal_burst' ? 2.5 : 1);
      if (id === 'prismatic_annihilation') expect(packetDamage(c.packets[0],0,true)).toBe(234);
      if (id === 'plasma_storm') expect(c.packets[1]).toMatchObject({ radius:6, maxTargets:3, damage:24 });
    });
  }
}
it('expires each entry on tick 180, only writes unlocked positive applications and clears on unequip', () => {
  const a = hit(elementalState(),0,'water',tri);
  expect(hit(a.state,23,'fire',tri).applied).toBe(false);
  expect(hit(a.state,24,'fire',{ ...tri, units:0 }).applied).toBe(false);
  expect(hit(a.state,1,'fire',{...tri, casterId:'minion'}).reaction).toBe('vaporize');
  const b = hit(a.state,24,'fire',tri);
  expect(b.state.auras).toEqual({});
  expect(hit(b.state,179,'ice',tri).reaction).toBe('thermal_burst');
  expect(hit(b.state,180,'ice',tri).reaction).toBeNull();
  expect(hit(clearTriune(b.state),60,'ice',tri).reaction).toBeNull();
  expect(hit(b.state,60,'ice').state.history).toEqual({});
  const refreshed = hit(b.state,100,'water',tri);
  expect(hit(refreshed.state,180,'ice',tri).reaction).toBe('thermal_burst');
  const env = hit(b.state,60,'ice',{environment:true, casterId:'map'});
  expect(env.reaction).toBeNull();
  expect(env.state.history).toEqual(b.state.history);
  expect(hit(env.state,61,'ice',tri).reaction).toBe('thermal_burst');
  expect(b.state.history).toEqual({water:0,fire:24});
});
it('refreshes amount and absolute lifetime separately and consumes fractions without rounding up', () => {
  const a = hit(elementalState(),0,'fire',{units:2}).state;
  const b = hit(a,300,'fire',{units:0.5}).state;
  expect(b.auras.fire).toEqual({units100:200, expiry:660});
  const c = hit(b,330,'water',{units:0.35});
  expect(c.amplification).toBeCloseTo(1.35);
  expect(c.state.auras.fire).toEqual({units100:165, expiry:660});
  expect(expireElements(c.state,660).auras).toEqual({});
  expect(a.auras.fire).toEqual({ units100:200, expiry:540 });
});
it('melts and shatters in one recipe, but a locked heavy hit only shatters', () => {
  const a = hit(elementalState(),0,'water');
  const frozen = hit(a.state,30,'ice').state;
  expect(frozen.frozen).toEqual({units100:100,expiry:150});
  expect(frozen.auras).toEqual({});
  const compound = hit(frozen,60,'fire',{units:2, heavy:true});
  expect(compound.tags).toEqual(['melt','shatter']);
  expect(compound.amplification).toBe(2);
  expect(compound.packets).toHaveLength(1);
  expect(compound.packets[0]).toMatchObject({ damageType:'physical',damage:56,radius:3 });
  expect(compound.state.auras.fire?.units100).toBe(100);
  expect(compound.state.frozen).toBeUndefined();
  const locked = hit(frozen,53,'fire',{heavy:true});
  expect(locked.tags).toEqual(['shatter']);
  expect(locked.state.auras).toEqual({});
  expect(hit(frozen,54,'fire',{units:0.25}).state.frozen?.units100).toBe(75);
  expect(hit(frozen,150,null,{heavy:true}).reaction).toBeNull();
  const boss = hit(a.state,30,'ice',{tier:'part',units:0.5});
  expect(boss.poiseLoss).toBe(12.5);
  expect(boss.state.vulnerableUntil).toBe(120);
  expect(elementalDefenses(boss.state,119,0,0).vulnerability).toBe(0.2);
  expect(elementalDefenses(boss.state,120,0,0).vulnerability).toBe(0);
  expect(reactionDisplacement(2.5,'elite')).toBe(1.25);
  expect(reactionDisplacement(2.5,'part')).toBe(0);
  expect(boss.state.frozen).toBeUndefined();
});
function charged(units: number) {
  return hit(hit(elementalState(),0,'lightning',{units}).state,30,'water',{units});
}
it('uses only water in the dual aura and never chains into the surviving lightning', () => {
  const both = charged(0.8);
  expect(both.reaction).toBe('electro_charged');
  const fire = hit(both.state,60,'fire');
  expect(fire.reaction).toBe('vaporize');
  expect(fire.amplification).toBeCloseTo(1.4);
  expect(fire.state.auras).toEqual({lightning:{units100:80,expiry:360}});
  expect(fire.state.charge).toBeUndefined();
  const freeze = hit(both.state,60,'ice',{tier:'elite'});
  expect(freeze.state.frozen).toEqual({units100:80,expiry:118});
  expect(freeze.state.auras).toEqual(fire.state.auras);
});
it.each([[1,5],[1.2,6],[2,6],[0.19,0],[0.39,1]])('pulses for whole 0.20 units from %d U', (units,count) => {
  let state = charged(units).state;
  const pulses: number[] = [];
  for (let tick = 31; tick <= 200; tick++) {
    const step = tickElectroCharged(state,tick,'source',true);
    state = step.state;
    if (step.packet) {
      expect(step.packet.damage).toBe(27);
      pulses.push(tick);
    }
  }
  expect(pulses).toEqual(Array.from({length:count},(_,i)=>30+24*(i+1)));
  expect(state.charge).toBeUndefined();
  if (units === 2) expect(state.auras).toEqual({water:{units100:80,expiry:570}});
});
it('locks pulse damage, selects unique wet targets by distance then UID and never spends other water', () => {
  const wet = hit(elementalState(),0,'water').state;
  const candidates = ['source','d','a','c','b','e','f','a'].map((uid,i) => ({
    uid, alive:true, distanceSquared:i === 5 ? 0 : 8, state:wet,
  }));
  const state = charged(1).state;
  const refreshed = hit(state,54,'lightning',{units:2,spellPower:200}).state;
  expect(refreshed.charge?.nextTick).toBe(54);
  const step = tickElectroCharged(refreshed,54,'source',true,candidates);
  expect(step.targets).toEqual(['source','e','a','b','c']);
  expect(step.packet?.damage).toBe(27);
  expect(wet.auras.water?.units100).toBe(100);
  expect(tickElectroCharged(state,54,'source',false).state.charge).toBeUndefined();
});
it('applies only the highest active shred and clamps final resistance after subtraction', () => {
  const zeros = applyReactionStatus(elementalState(),0,'normal','absolute_zero').state;
  const ice = hit(zeros,40,'ice');
  const second = hit(ice.state,70,'lightning');
  expect(second.reaction).toBe('superconduct');
  expect(second.preHitShred).toBe(0.5);
  expect(elementalDefenses(second.state,71,100,0.4).armor).toBe(50);
  expect(elementalDefenses(second.state,71,100,0.4).resistance).toBeCloseTo(-0.1);
  expect(elementalDefenses(second.state,360,100,0.4).armor).toBe(65);
  expect(elementalDefenses(second.state,360,100,0.4).resistance).toBeCloseTo(0.05);
  expect(elementalDefenses(second.state,370,100,-0.4).resistance).toBe(-0.5);
  expect(activeShred(second.state,430)).toBe(0);
});
it('snapshots only real gauges before the singularity and reuses the original caster lock for each spread', () => {
  const sample = charged(1).state;
  const blank = elementalState();
  const targets = [
    {uid:'z',state:blank,alive:true,distanceSquared:1}, {uid:'a',state:sample,alive:true,distanceSquared:1},
    {uid:'b',state:blank,alive:false,distanceSquared:0}, {uid:'w',state:blank,alive:true,distanceSquared:40},
  ];
  const snapshot = singularitySnapshot(targets,4.5,40);
  expect(snapshot).toEqual({ sampleUid:'a', inputs:[{element:'water',units:1},{element:'lightning',units:1}] });
  const origin = {...cast,tick:40,element:null,units:0,casterId:'mage',heavy:true};
  const spread = spreadSingularity(snapshot,targets,4.5,origin);
  expect(spread.map(x=>x.uid)).toEqual(['z']);
  expect(spread[0].results.map(r=>[r.applied,r.hit])).toEqual([[true,false],[false,false]]);
  const converted = hit(blank,40,'fire',{ casterId:'mage' });
  const blocked = spreadSingularity(snapshot,[{...targets[0],state:converted.state}],4.5,origin);
  expect(blocked[0].results.every(r=>!r.applied)).toBe(true);
  expect(spreadSingularity(snapshot,targets,4.5,{...origin,isSpread:true})).toEqual([]);
  expect(singularitySnapshot([],5,0)).toBeNull();
});
it('uses mastery, marsh, attenuation and critical permission once per packet', () => {
  expect(masteryFactors(200).transformative).toBeCloseTo(37/19);
  const fire = hit(elementalState(),0,'fire').state;
  const vaporize = hit(fire,30,'water',{ arena:'marsh',elementalMastery:200 });
  expect(vaporize.amplification).toBeCloseTo(1 + (2 * 1.625 - 1) * 1.15);
  const overload = hit(fire,30,'lightning',{ arena:'marsh', rules:{leg_fracture:true}, attenuation:0.5 });
  expect(packetDamage(overload.packets[0],0.25,false,2)).toBeCloseTo(60 * 1.15 * 0.5 * 0.75 * 2);
  const env = hit(fire,30,'lightning',{ environment:true, arena:'marsh', rules:{leg_fracture:true}, spellPower:999 });
  expect(packetDamage(env.packets[0],0,false,2)).toBe(60);
  const targets = ['near','far','dead'].map((uid,i) => ({uid,alive:i<2,state:fire,distanceSquared:i*16}));
  expect(reactionTargets(env.packets[0],targets)).toEqual(['near']);
});

it('cancels an existing pulse on source death and preserves only the remaining aura on expiry', () => {
  const original = charged(1).state;
  const lost = tickElectroCharged(original,31,'source',false);
  expect(lost.state.charge).toBeUndefined();
  expect(lost.targets).toEqual([]);
  const expired = expireElements(original,360);
  expect(expired.charge).toBeUndefined();
  expect(expired.auras).toEqual({ water:{ units100:100, expiry:390 } });
  expect(original.charge?.remaining).toBe(6);
});
