import { expect, it } from 'vitest';
import type { Command, CommandKind, SessionPhase } from '../../types/game';
import { authorizeCommand, CommandGate, compileLinks, createFreshSave, rollItem, rollLevelUpOffer, startRaid, type AuthorizationState } from '..';

const sanctuary=createFreshSave();
sanctuary.revision=7;
sanctuary.permanent.currency.gold=200;
sanctuary.permanent.currency.shards=5;
sanctuary.permanent.stash.push(rollItem({uid:'owned',slot:'amulet',rarity:'blue',iLvl:1},()=>0.2));
const active=startRaid(sanctuary,{raidId:'active',seed:10,arena:'crypt',torment:1});
function state(phase:SessionPhase):AuthorizationState {
  const live=['combat','paused','fullBag','levelUp','committing'].includes(phase);
  return { phase,sessionId:'s',save: live ? active.save : sanctuary,run: live ? active.run : undefined,
    pendingRequestId:phase==='committing'?'request':undefined };
}
function command(s:AuthorizationState,kind:string,payload:Command['payload']={}):Command {
  return {sessionId:s.sessionId,requestId:'request',raidId:s.save?.activeRaid?.raidId??null,
    revision:s.save?.revision??0,kind:kind as CommandKind,payload};
}
const phases:SessionPhase[]=['boot','fault','readonly','sanctuary','combat','paused','fullBag','levelUp','committing','result'];
it.each(phases)('denies forged direct commands and stale sessions in %s',phase=>{
  const s=state(phase);
  const before=structuredClone(s);
  for (const kind of ['teleport','returnTown','finishRaid','extract','revive','save','load','setLevel','setBalance',
    'freeItem','clearCooldown','systemPickup','killBoss','startOldRaid','constructor','__proto__']) {
    expect(authorizeCommand(s,command(s,kind))).toBe(false);
  }
  const cmd=command(s,phase==='combat'?'pause':phase==='committing'?'retry':'inspect');
  expect(authorizeCommand(s,cmd)).toBe(true);
  for (const patch of [{sessionId:'other'},{requestId:''},{revision:-1},{raidId:'wrong'},{payload:{extra:true}}])
    expect(authorizeCommand(s,{...cmd,...patch})).toBe(false);
  if (phase!=='sanctuary') for(const [kind,data] of [
    ['enhance',{uid:'owned'}],['pet',{id:'pet-4'}],['depart',{arena:'crypt',torment:1}],
    ['buyNode',{id:'bag'}],['claim',{id:1}],['salvage',{uids:['owned']}],
  ] as const) expect(authorizeCommand(s,command(s,kind,data))).toBe(false);
  expect(s).toEqual(before);
});
it('checks latest price, unlocked tier, ownership, phase and replay before invoking the application port',()=>{
  const s=state('sanctuary');
  const pay=command(s,'enhance',{uid:'owned'});
  expect(authorizeCommand(s,pay)).toBe(true);
  expect(authorizeCommand(s,command(s,'enhance',{uid:'missing'}))).toBe(false);
  expect(authorizeCommand(s,command(s,'enhance',{uid:'owned',gold:0}))).toBe(false);
  expect(authorizeCommand(s,command(s,'depart',{arena:'marsh',torment:2}))).toBe(false);
  expect(authorizeCommand(s,command(s,'depart',{arena:'marsh',torment:1}))).toBe(true);
  expect(authorizeCommand({...s,readOnly:true},pay)).toBe(false);
  expect(authorizeCommand({...s,processed:new Set(['request'])},pay)).toBe(false);
  const poor=structuredClone(s);
  poor.save!.permanent.currency.gold=79;
  expect(authorizeCommand(poor,pay)).toBe(false);
  let charges=0;
  const gate=new CommandGate(()=>s,c=>{charges++;return {ok:true,reason:'',revision:8,requestId:c.requestId};});
  expect(gate.dispatch(pay).ok).toBe(true);
  expect(gate.dispatch(pay).ok).toBe(false);
  expect(charges).toBe(1);
});
it('limits battle control, paused edits, current upgrade cards, confirmed abandonment and reconciliation',()=>{
  const s=state('combat');
  expect(authorizeCommand(s,command(s,'move',{x:1,z:-1}))).toBe(true);
  expect(authorizeCommand(s,command(s,'move',{x:Infinity,z:0}))).toBe(false);
  expect(authorizeCommand(s,command(s,'abandon',{confirmed:true}))).toBe(false);
  const pause=state('paused');
  expect(authorizeCommand(pause,command(pause,'abandon',{confirmed:true}))).toBe(true);
  expect(authorizeCommand(pause,command(pause,'abandon'))).toBe(false);
  expect(authorizeCommand(pause,command(pause,'bagStore',{uid:'owned'}))).toBe(false);
  expect(authorizeCommand(pause,command(pause,'equip',{uid:'owned',slot:'amulet'}))).toBe(false);
  const level=state('levelUp');
  level.run={...level.run!,level:2,pendingChoices:[2],bans:1};
  const draws=[0.5,0.12,0.5,0.6];
  const page=rollLevelUpOffer(level.run,{ban:1},compileLinks(level.run.links),()=>draws.shift()!);
  level.run=page.run;
  level.levelUpOffer=page.offer;
  const offer={offerId:page.offer.offerId,generation:page.offer.generation};
  expect(page.offer.choices[0]).toEqual({kind:'module',id:'core_ember'});
  expect(authorizeCommand(level,command(level,'ban',{...offer,index:0}))).toBe(false);
  expect(authorizeCommand(level,command(level,'ban',{...offer,index:1}))).toBe(true);
  expect(authorizeCommand(level,command(level,'choose',{...offer,index:3}))).toBe(false);
  expect(authorizeCommand(level,command(level,'resume'))).toBe(false);
  expect(authorizeCommand(level,command(level,'reroll',offer))).toBe(false);
  const committing=state('committing');
  expect(authorizeCommand(committing,{...command(committing,'retry'),requestId:'new'})).toBe(false);
  expect(authorizeCommand(committing,command(committing,'inspect'))).toBe(false);
});
