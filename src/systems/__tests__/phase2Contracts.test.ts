import { expect, expectTypeOf, it } from 'vitest';
import type {
  FloatingTextEvent, GameCommandDispatch, HudSnapshot, RenderEntitySnapshot, RenderLootDropSnapshot,
  RenderPortalSnapshot, RenderProjectileSnapshot, RenderTelegraphSnapshot, RenderVfxEvent, V2EnginePorts, WorldSnapshot,
} from '../../types/game';
import { CommandGate, computeStats, createFreshSave, startRaid, xpNext } from '..';

const player: RenderEntitySnapshot = {
  uid:'hero',kind:'player',faction:'ally',assetId:'hero-4',height:1.85,x:0,z:0,yaw:0,radius:0.4,
  hpRatio:1,shieldRatio:0,animState:'idle',animPhase:0,hitFlash:0,freezeTint:0,ditherFade:0,
  isElite:false,eliteTint:null,bossUid:null,partUid:null,poiseRatio:null,
};
const portal: RenderPortalSnapshot = {
  active:false,x:0,z:0,radius:3.2,progress:0,remainingSeconds:0,nextWindowSeconds:180,
};
const shot: RenderProjectileSnapshot = {
  uid:'shot',kind:'player',element:'fire',x:0,z:0,y:1,vx:0,vz:-18,radius:0.2,scale:1,color:0xff6939,
};
const warning: RenderTelegraphSnapshot = {
  id:'cast',shape:'cone',x:0,z:-5,yaw:0,radius:8,innerRadius:0,length:0,angleDeg:85,progress:0.8,color:0xd93829,urgent:true,
};
const loot: RenderLootDropSnapshot = {
  uid:'drop',x:3,z:4,rarity:'gold',kind:'equipment',label:'分岔雷光',unextracted:true,
};
const effect: RenderVfxEvent = {
  kind:'impact',x:1,y:1,z:0,yaw:0,radius:1.8,endX:null,endZ:null,element:'fire',color:0xff6939,scale:1,duration:0.2,label:null,
};
const hit: FloatingTextEvent = {
  id:'hit',tier:1,kind:'damage',damageType:'fire',amount:32,x:1,y:1,z:0,targetUid:'enemy',isCrit:true,isKill:false,absorbed:5,
};

it('lets the engine consume positions, warnings and one-shot effects without a mutable entity',()=>{
  const world:WorldSnapshot={tick:0,arena:'crypt',torment:1,player,entities:[],projectiles:[shot],
    telegraphs:[warning],lootDrops:[loot],portal,bossHud:null,activeEffects:[effect],ambientEvent:null};
  const received: string[]=[];
  const engine:V2EnginePorts={
    render(frame){ received.push(frame.player.uid,frame.projectiles[0].uid,frame.telegraphs[0].id,frame.lootDrops[0].uid); },
    emitVfx(event){ received.push(event.kind); },
    emitFloatingText(event){ received.push(event.id); },
    applySettings(){},setPaused(){},dispose(){},
  };
  engine.render(world,0);
  engine.emitVfx(effect);
  engine.emitFloatingText(hit);
  expect(received).toEqual(['hero','shot','cast','drop','impact','hit']);
  expectTypeOf<FloatingTextEvent['tier']>().toEqualTypeOf<0|1|2|3>();
  expectTypeOf<WorldSnapshot['entities']>().toEqualTypeOf<readonly RenderEntitySnapshot[]>();
  expectTypeOf<Extract<keyof RenderEntitySnapshot,'hp' | 'statuses'>>().toBeNever();
});

it('binds a read-only HUD to the same command identity and receipt revision as gameplay',()=>{
  const {save,run}=startRaid(createFreshSave(),{raidId:'raid',seed:1,arena:'crypt',torment:1});
  const {combat,utility}=computeStats();
  const hud:HudSnapshot={
    sessionId:'session',raidId:run.raidId,revision:save.revision,phase:'combat',tick:run.tick,
    hp:run.hp,shield:run.shield,level:run.level,xp:run.xp,xpNext:xpNext(run.level),blinkCharges:run.blinkCharges,
    stats:combat,utility,currency:run.currency,equipped:run.equipped,links:run.links,tutorial:save.tutorial,cooldowns:[],
    arena:'crypt',torment:1,kills:0,elapsedSeconds:0,bagCount:0,bagCapacity:utility.bagCapacity,
    volatileCount:0,protectedCount:0,minionCount:0,minionCap:combat.maxMinions,bossHud:null,portal,levelUpOffer:null,
    fullBagOffer:null,toastQueue:[],readOnlyReason:null,recoveryState:null,pendingConfirm:null,
  };
  const commands:GameCommandDispatch=new CommandGate(()=>({sessionId:hud.sessionId,phase:hud.phase,save,run}),
    cmd=>({requestId:cmd.requestId,revision:save.revision,ok:true,reason:''}));
  const {sessionId,raidId,revision}=hud;
  const request={sessionId,raidId,revision,kind:'pause',payload:{},requestId:'pause-1'} as const;
  expect(commands.dispatch(request)).toMatchObject({ok:true,requestId:'pause-1',revision});
  expect(commands.dispatch(request).ok).toBe(false);
  expectTypeOf<HudSnapshot['links'][number]['slots']>().toEqualTypeOf<readonly Readonly<typeof run.pool[number]>[]>();
  expectTypeOf<keyof GameCommandDispatch>().toEqualTypeOf<'dispatch'>();
});
