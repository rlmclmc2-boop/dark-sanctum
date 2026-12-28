import { describe, expect, it } from 'vitest';
import { BACKUP_KEY, SAVE_KEY, LEGACY_STORAGE_KEY, CommandGate, SaveSystemV2, createFreshSave, inspectSave, validateSaveDataV2,
  checkStarter, decodeSaveV2,
  rollItem, rollRaidDrop, createRaidPortalTracker, advanceTutorial, startRaid, changeProtection, sanctuaryAction, type LockPort, type StorageLike,
  beginFusion, elementalState, recordRaidMinions, resolveElementHit, resolveEntityHit, resolveFusion, type SummonBody,
  type RaidSimulationFrame, type RaidSimulationReader, type ProtectionReceipt } from '..';
import type { CombatEntity, ModuleInstance, PetId, Rarity, SaveDataV2 } from '../../types/game';

class Memory implements StorageLike {
  keys = new Map<string,string>();
  writes: string[] = [];
  quota = '';
  breakRead = '';
  mismatch = '';
  half = '';
  getItem(key: string) {
    if (this.breakRead === key) throw new Error('blocked');
    const value = this.keys.get(key) ?? null;
    return this.mismatch === key && value ? value + ' ' : value;
  }
  setItem(key: string, value: string) {
    if (this.quota === key) throw new Error('quota');
    this.writes.push(key);
    this.keys.set(key,this.half === key ? value.slice(0,20) : value);
  }
}
class Locks implements LockPort {
  held = false;
  async request(name: string, options: { mode: 'exclusive'; ifAvailable: true }, callback: (lock: unknown)=>Promise<void>) {
    expect(name).toBe(SAVE_KEY);
    expect(options).toEqual({ mode:'exclusive',ifAvailable:true });
    if (this.held) return callback(null);
    this.held = true;
    try { await callback({ name }); } finally { this.held = false; }
  }
}
const initial = (pet: PetId='pet-4') => {
  const save = createFreshSave();
  save.revision = 4;
  if (pet !== 'pet-4') save.permanent.unlockedPets.push(pet);
  save.permanent.selectedPetId = pet;
  return save;
};
const drop = (uid:string,rarity:Rarity='blue')=>rollItem({uid,rarity,iLvl:6,slot:'weapon'},()=>0.3);
async function fixture(save=initial(), read?:RaidSimulationReader) {
  const storage = new Memory();
  const locks = new Locks();
  storage.keys.set(SAVE_KEY,JSON.stringify(save));
  const db = new SaveSystemV2(storage,locks,undefined,read);
  expect((await db.open()).status).toBe('valid');
  expect(db.readOnly).toBe(false);
  return { storage,locks,db };
}
async function raidFixture(pet?: PetId) {
  const ctx = await fixture(initial(pet),()=>frame);
  const state = startRaid(ctx.db.snapshot!,{raidId:'raid',arena:'crypt',torment:1,seed:42});
  expect(ctx.db.commit(state.save,4)).toBe(true);
  const drops: RaidSimulationFrame['drops'][number][]=[];
  const frame:RaidSimulationFrame={run:state.run,phase:'combat',playerDead:false,player:{x:0,z:0},pickup:null,portal:null,drops};
  const roll = (uid:string,rarity:'blue'|'gold'|'rainbow'='blue')=>{
    frame.run.tick=Math.max(60+51*drops.length,frame.run.tick);
    const draw=()=>0.3;
    const bundle=rollRaidDrop(ctx.db.snapshot!,{uid,source:'normal',tick:frame.run.tick,playerKill:true},
      {count:()=>0,rarity:()=>rarity==='blue'?0.95:rarity==='gold'?0.999:0.99999,
        slot:draw,level:draw,affix:draw,crystal:draw,module:draw});
    drops.push({bundle,collected:[]});
    frame.run.progress.kills++;
    const [item]=bundle.items;
    if (rarity==='blue') frame.run.items.push(item);
    else frame.pickup={item,position:{x:2,z:0}};
    return item;
  };
  const update = (receipt: ProtectionReceipt | null) => {
    expect(receipt,ctx.db.reason).not.toBeNull();
    frame.run=receipt!.run;
    return { save:ctx.db.snapshot!,run:frame.run };
  };
  const enterPortal = (end=11040, ticks=240) => {
    frame.phase='combat';
    frame.run.tick=end;
    const step=createRaidPortalTracker(ctx.db.snapshot!);
    for(let tick=end-ticks+1;tick<=end;tick++)
      frame.portal=step(tick,frame.player,{x:0,z:0},frame.playerDead);
  };
  const reload = async () => {
    await ctx.db.release();
    const db = new SaveSystemV2(ctx.storage,ctx.locks);
    expect((await db.open()).status).toBe('valid');
    return db;
  };
  return { ...ctx, state:{ save:ctx.db.snapshot!,run:state.run }, frame,drops,roll,enterPortal,update,reload };
}

it('requires two missing generations and a held lock before explicit creation',async()=>{
  const storage = new Memory();
  const db = new SaveSystemV2(storage,new Locks());
  expect(db.createNew()).toBe(false);
  expect((await db.open()).status).toBe('missing');
  expect(storage.writes).toEqual([]);
  expect(db.createNew()).toBe(false);
  expect(db.commit(createFreshSave(),0)).toBe(false);
  expect(db.createNew(true)).toBe(true);
  expect(db.createNew()).toBe(false);
  expect(db.snapshot?.revision).toBe(1);
  expect(storage.writes).toEqual([SAVE_KEY]);
  db.release();
  expect(db.commit(db.snapshot!,1)).toBe(false);
  const denied = new SaveSystemV2(storage,{ request: async()=>{ throw new Error('locks unsupported'); } });
  await denied.open();
  expect(denied.readOnly).toBe(true);
});
it('distinguishes malformed, inaccessible, future and missing saves, prioritizing V2 history',async()=>{
  const s = new Memory();
  s.breakRead = LEGACY_STORAGE_KEY;
  expect(inspectSave(s).status).toBe('inaccessible');
  s.breakRead = '';
  for (const [key,raw,status] of [[LEGACY_STORAGE_KEY,'bad','corrupt'],[BACKUP_KEY,'{}','corrupt'],
    [SAVE_KEY,'','corrupt'],[SAVE_KEY,'{"version":3}','future']] as const) {
    s.keys.set(key,raw);
    const db = new SaveSystemV2(s,new Locks());
    expect((await db.open()).status).toBe(status);
    expect(db.createNew()).toBe(false);
    expect(db.createNew(true)).toBe(false);
    expect(db.commit(createFreshSave(),0)).toBe(false);
    expect(s.keys.get(key)).toBe(raw);
    db.release();
  }
  expect(s.writes).toEqual([]);
});
it.each([false,true])('requires explicit recovery from the previous generation, corrupt primary %s',async(corrupt)=>{
  const s = new Memory();
  s.keys.set(BACKUP_KEY,JSON.stringify(initial()));
  if (corrupt) s.keys.set(SAVE_KEY,'{"version":2,');
  const db = new SaveSystemV2(s,new Locks());
  const result = await db.open();
  expect(result.status).toBe(corrupt?'corrupt':'recovery');
  expect(db.readOnly).toBe(false);
  expect(db.frozen).toBe(true);
  expect(db.isSecondaryTabReadOnly).toBe(false);
  expect(db.canRecover).toBe(true);
  expect(db.recoveryMode).toBe(result.status);
  expect(db.restoreBackup(false)).toBe(false);
  expect(db.createNew()).toBe(false);
  expect(db.createNew(true)).toBe(false);
  expect(s.writes).toHaveLength(0);
  expect(db.restoreBackup(true)).toBe(true);
  expect(db.readOnly).toBe(false);
  expect(db.snapshot).toEqual(initial());
  expect(db.restoreBackup(true)).toBe(false);
  expect(s.writes).toEqual([SAVE_KEY]);
});
describe('V2 starter validation and legacy decoding', () => {
  const ember: ModuleInstance = { uid: 'starter', id: 'core_ember' };
  const meteor: ModuleInstance = { uid: 'starter', id: 'core_meteor' };
  const imp: ModuleInstance = { uid: 'starter', id: 'sum_imp' };
  const rain: ModuleInstance = { uid: 'extra', id: 'core_rain' };
  const minion: ModuleInstance = { uid: 'trigger', id: 'trig_minion' };
  const hit: ModuleInstance = { uid: 'hit', id: 'trig_hit' };

  function layout(chains: ModuleInstance[][], pool: ModuleInstance[] = []) {
    const save = initial();
    const p = save.permanent;
    p.highestTorment = 3;
    p.meta.starter = chains.flat().length + pool.length - 1;
    p.starter.forEach((link, i) => { link.slots = structuredClone(chains[i] ?? []); });
    p.starterPool = structuredClone(pool);
    return save;
  }

  it.each([
    { name: 'replaced spell', chains: [[meteor]], expected: [[ember]] },
    { name: 'still valid trigger', chains: [[meteor, hit, rain]], expected: [[ember, hit, rain]] },
    { name: 'moved free instance', chains: [[rain], [], [ember]], expected: [[ember], [], [rain]] },
    { name: 'summon-only binding', chains: [[imp, minion, rain]], expected: [[ember]], returned: [minion, rain] },
    { name: 'pooled starter', chains: [[rain]], pool: [hit, ember], expected: [[ember], [rain]], returned: [hit] },
    { name: 'missing reserved UID', chains: [[], [{ ...meteor, uid: 'old' }], [rain]], expected: [[ember], [], [rain]] },
  ])('repairs only the parsed copy of a legacy layout: $name', ({ chains, pool, expected, returned }) => {
    const old = layout(chains, pool);
    const raw = JSON.stringify(old);
    const decoded = decodeSaveV2(raw);
    expect(decoded).toEqual(layout(expected, returned));
    expect(validateSaveDataV2(decoded)).toBe(true);
    expect(decodeSaveV2(JSON.stringify(decoded))).toEqual(decoded);
    expect(validateSaveDataV2(old)).toBe(false);
    expect(JSON.stringify(old)).toBe(raw);
  });

  it('uses escrowed Mobius for the old grammar and preserves the original bytes on interrupted settlement', async () => {
    const base = layout([[ember]], [minion]);
    const weapon = drop('carried', 'rainbow');
    expect(weapon.legendaryId).toBe('leg_mobius');
    base.permanent.stash.push(weapon);
    base.permanent.loadout.weapon = weapon.uid;
    const { save } = startRaid(base, { raidId: 'legacy', arena: 'crypt', torment: 1, seed: 42 });
    save.revision++;
    const expected = structuredClone(save);
    save.permanent.starter[0].slots = [imp, minion];
    save.permanent.starterPool = [];
    const raw = JSON.stringify(save);
    expect(decodeSaveV2(raw)).toEqual(expected);
    const { db, storage } = await fixture(save);
    try {
      expect(storage.keys.get(BACKUP_KEY)).toBe(raw);
      expect(storage.writes).toEqual([BACKUP_KEY, SAVE_KEY]);
      expect(db.snapshot!.activeRaid).toBeNull();
      expect(db.snapshot!.lastSettlement).toMatchObject({ outcome: 'interrupted', returned: [weapon.uid] });
      expect(db.snapshot!.permanent).toEqual(base.permanent);
    } finally { await db.release(); }
  });

  it('refuses invalid legacy grammar, duplicate UIDs, excess picks and malformed modules without writing', () => {
    const over = layout([[meteor]], [rain]);
    over.permanent.meta.starter = 0;
    const malformed = layout([[meteor]]);
    Object.assign(malformed.permanent.starter[0].slots[0], { enabled: false });
    const storage = new Memory();
    for (const bad of [layout([[meteor, minion, rain]]), layout([[imp, minion]]), layout([[hit]]),
      layout([[meteor]], [ember]), over, malformed]) {
      const raw = JSON.stringify(bad);
      storage.keys.set(SAVE_KEY, raw);
      expect(decodeSaveV2(raw)).toBeNull();
      expect(inspectSave(storage).status).toBe('corrupt');
      expect(storage.keys.get(SAVE_KEY)).toBe(raw);
    }
    expect(storage.writes).toEqual([]);
  });

  it('checks explicit equipment strictly without mutating mutable or frozen permanent data', () => {
    const valid = initial();
    Object.freeze(valid.permanent);
    expect(validateSaveDataV2(valid)).toBe(true);
    const bad = layout([[meteor]]);
    const original = structuredClone(bad);
    expect(() => checkStarter(bad.permanent, bad.permanent.stash)).toThrow(/余烬火球/);
    expect(bad).toEqual(original);
    Object.freeze(bad.permanent);
    expect(validateSaveDataV2(bad)).toBe(false);
    expect(bad).toEqual(original);
  });

  it.each([false, true])('rejects a changed root before commit without repairing the candidate (frozen %s)', async frozen => {
    const baseline = initial();
    const { db, storage } = await fixture(baseline);
    try {
      const candidate = db.snapshot!;
      candidate.permanent.starter[0].slots[0].id = 'core_meteor';
      const original = structuredClone(candidate);
      if (frozen) Object.freeze(candidate.permanent);
      expect(db.commit(candidate, baseline.revision)).toBe(false);
      expect(candidate).toEqual(original);
      expect(storage.writes).toEqual([]);
      expect(db.snapshot).toEqual(baseline);
      expect(db.pendingRequestId).toBeNull();
      expect(validateSaveDataV2(candidate)).toBe(false);
      expect(candidate).toEqual(original);
    } finally { await db.release(); }
  });
});

it('rejects invalid item bases, rule slots, duplicate owners, starter hacks, sparse arrays and broken references',async()=>{
  const save = initial();
  save.permanent.stash.push(drop('a','gold'));
  const {db,storage} = await fixture(save);
  for (const alter of [
    (s:SaveDataV2)=>{ s.permanent.stash[0].baseStats.spellPower=999; },
    (s:SaveDataV2)=>{ s.permanent.stash[0].legendaryId='leg_triune'; },
    (s:SaveDataV2)=>{ s.permanent.pending.push(s.permanent.stash[0]); },
    (s:SaveDataV2)=>{ s.permanent.starter[0].slots=[]; },
    (s:SaveDataV2)=>{ s.permanent.starter[0].slots[0].id='mod_focus'; },
    (s:SaveDataV2)=>{ s.permanent.starter[0].capacity=5; },
    (s:SaveDataV2)=>{ s.permanent.currency.gold=2**53; },
    (s:SaveDataV2)=>{ s.permanent.currency.embers=-1; },
    (s:SaveDataV2)=>{ s.permanent.currency.crystals=NaN; },
    (s:SaveDataV2)=>{ s.permanent.stash.length=4; },
    (s:SaveDataV2)=>{ s.permanent.loadout.ring1='a'; },
    (s:SaveDataV2)=>{ s.permanent.achievements.claimed=[1]; },
    (s:SaveDataV2)=>{ s.permanent.meta.magnet=7; },
    (s:SaveDataV2)=>{ s.permanent.meta.starter=1; },
    (s:SaveDataV2)=>{ s.tutorial.skipped=true; },
  ]) {
    const candidate = db.snapshot!;
    alter(candidate);
    expect(validateSaveDataV2(candidate)).toBe(false);
    expect(db.commit(candidate,4)).toBe(false);
  }
  const cycle = db.snapshot!;
  Object.assign(cycle,{cycle});
  expect(db.commit(cycle,4)).toBe(false);
  expect(storage.writes).toEqual([]);
  expect(db.snapshot).toEqual(save);
});

it.each([SAVE_KEY,BACKUP_KEY])('retains the exact candidate after quota failure on %s',async(key)=>{
  const save=initial();
  save.permanent.currency={gold:2000,shards:0,embers:200,crystals:0};
  const {db,storage}=await fixture(save);
  let draws=0;
  const purchase={kind:'gamble',uid:'paid',slot:'shoes'} as const;
  const candidate=sanctuaryAction(db.snapshot!,purchase,()=>0.998);
  storage.quota=key;
  expect(db.commitSanctuary(purchase,4,'draw',()=>{ draws++; return 0.998; })).toBe(false);
  const expectedDraws=draws;
  expect(expectedDraws).toBeGreaterThan(0);
  expect(db.snapshot).toEqual(save);
  expect(db.frozen).toBe(true);
  expect(db.reconcile('another')).toBe(false);
  expect(db.commit(candidate,4,'draw')).toBe(false);
  storage.quota='';
  expect(db.reconcile('draw')).toBe(true);
  expect(db.snapshot!.permanent.stash).toEqual(candidate.permanent.stash);
  expect(db.snapshot!.permanent.currency.gold).toBe(1200);
  expect(draws).toBe(expectedDraws);
  expect(db.reconcile('draw')).toBe(false);
  expect(db.commitSanctuary({...purchase,uid:'duplicate'},5,'draw',()=>0)).toBe(false);
  expect(db.commit(candidate,4,'draw')).toBe(false);
  expect(storage.keys.get(BACKUP_KEY)).toBe(JSON.stringify(save));
  expect(storage.writes.slice(-2)).toEqual([BACKUP_KEY,SAVE_KEY]);
});
it.each(['throw','mismatch'])('reconciles an already committed write after readback %s without a second debit',async(fault)=>{
  const {db,storage}=await fixture();
  const original=storage.setItem.bind(storage);
  storage.setItem=(key,bytes)=>{
    original(key,bytes);
    if (key===SAVE_KEY) { if(fault==='throw') storage.breakRead=key; else storage.mismatch=key; }
  };
  const next=db.snapshot!;
  next.settings.muted=true;
  expect(db.commit(next,4,'settings')).toBe(false);
  expect(db.snapshot!.settings.muted).toBe(false);
  expect(db.pendingRequestId).toBe('settings');
  storage.breakRead=storage.mismatch='';
  expect(db.reconcile('settings')).toBe(true);
  expect(db.snapshot!.settings.muted).toBe(true);
  expect(storage.writes).toEqual([BACKUP_KEY,SAVE_KEY]);
});
it.each([SAVE_KEY,BACKUP_KEY])('does not publish a truncated write to %s',async(key)=>{
  const {db,storage}=await fixture();
  storage.half=key;
  const next=db.snapshot!;
  next.settings.muted=true;
  expect(db.commit(next,4,'write')).toBe(false);
  expect(db.snapshot!).toEqual(initial());
  if (key===BACKUP_KEY) expect(storage.writes).toEqual([BACKUP_KEY]);
  else {
    expect(db.reconcile('write')).toBe(false);
    expect(inspectSave(storage).status).toBe('corrupt');
    expect(storage.keys.get(BACKUP_KEY)).toBe(JSON.stringify(initial()));
  }
});
it('does not allow stale disk revision, same-revision tampering or a changed BFCache session',async()=>{
  const {db,storage,locks}=await fixture();
  const stale = initial();
  stale.settings.muted=true;
  storage.keys.set(SAVE_KEY,JSON.stringify(stale));
  expect(db.commit(initial(),4)).toBe(false);
  expect(db.readOnly).toBe(true);
  await db.release();
  expect(await db.resume()).toBe(false);
  expect(db.readOnly).toBe(true);
  await db.release();
  const other = new SaveSystemV2(storage,locks);
  await other.open();
  await other.release();
  expect(await other.resume()).toBe(true);
});
it('a second tab never settles the writer raid, a true reload recovers exactly once',async()=>{
  const {db,storage,locks,reload}=await raidFixture();
  const tab=new SaveSystemV2(storage,locks);
  await tab.open();
  expect(tab.readOnly).toBe(true);
  expect(tab.snapshot!.activeRaid?.raidId).toBe('raid');
  expect(tab.settle('raid','death')).toBeNull();
  expect(db.snapshot?.lastSettlement).toBeNull();
  const restored=await reload();
  expect(restored.snapshot?.lastSettlement?.outcome).toBe('interrupted');
  const writes = storage.writes.length;
  expect(restored.settle('raid','death')).toEqual(restored.snapshot!.lastSettlement);
  expect(restored.settle('wrong','death')).toBeNull();
  await restored.release();
  const third=new SaveSystemV2(storage,locks);
  await third.open();
  expect(storage.writes).toHaveLength(writes);
});
it('bounds mutation IDs and returns to baseline across 500 inspections and 20 raids',async()=>{
  let frame:RaidSimulationFrame | null=null;
  const {db,storage}=await fixture(initial('pet-2'),()=>frame);
  const gate=new CommandGate(()=>({
    sessionId:'session',phase:frame?'paused':'sanctuary',save:db.snapshot,run:frame?.run,
  }),cmd=>{
    const ok=cmd.kind==='inspect' || cmd.kind==='previewVolume' ||
      (cmd.kind==='pet' && db.commitSanctuary({kind:'pet',id:cmd.payload.id as PetId},cmd.revision,cmd.requestId));
    return {ok,requestId:cmd.requestId,revision:db.snapshot!.revision,reason:db.reason};
  });
  const send=(kind:'inspect'|'previewVolume'|'pet',requestId:string,id:PetId='pet-4')=>gate.dispatch({
    sessionId:'session',requestId,kind,revision:db.snapshot!.revision,raidId:frame?.run.raidId??null,
    payload:kind==='pet'?{id}:kind==='previewVolume'?{volume:0.5}:{},
  }).ok;
  const counts=()=>[gate.retainedRequestCount,db.retainedRequestCount];
  expect(counts()).toEqual([0,0]);
  const firstRevision=db.snapshot!.revision;
  expect(send('pet','select-0')).toBe(true);
  const writes=storage.writes.length;
  for(let i=0;i<500;i++) {
    expect(send('inspect','inspect-'+i)).toBe(true);
    expect(send('previewVolume','preview-'+i)).toBe(true);
  }
  expect(send('inspect','inspect-0')).toBe(true);
  expect(send('previewVolume','preview-0')).toBe(true);
  expect(counts()).toEqual([1,1]);
  expect(send('pet','select-0')).toBe(false);
  expect(storage.writes).toHaveLength(writes);
  for(let i=1;i<65;i++) expect(send('pet','select-'+i,i%2?'pet-2':'pet-4')).toBe(true);
  expect(counts()).toEqual([64,64]);
  expect(send('pet','select-1')).toBe(false);
  expect(db.commitSanctuary({kind:'pet',id:'pet-2'},db.snapshot!.revision,'select-64')).toBe(false);
  expect(db.commitSanctuary({kind:'pet',id:'pet-4'},firstRevision,'select-0')).toBe(false);
  expect(send('pet','select-0')).toBe(true);
  expect(counts()).toEqual([64,64]);
  for(let i=0;i<20;i++) {
    expect(send('pet','pet-'+i,i%2?'pet-2':'pet-4')).toBe(true);
    const raidId='run-'+i;
    const {save,run}=startRaid(db.snapshot!,{raidId,arena:'crypt',torment:1,seed:i});
    expect(db.commit(save,save.revision)).toBe(true);
    frame={run,phase:'paused',playerDead:false,player:{x:0,z:0},pickup:null,portal:null,drops:[]};
    expect(db.commitRaidSettlement(raidId,'abandoned',true)?.raidId).toBe(raidId);
    frame=null;
    expect(send('inspect','result-'+i)).toBe(true);
    expect(counts()).toEqual([0,0]);
  }
  await db.release();
});
it.each([true,false])('alpaca bag protection and synchronous withdrawal survive a crash, withdrawn %s',async(withdraw)=>{
  const {frame,db,roll,update,reload}=await raidFixture('pet-2');
  const {uid}=roll('common');
  expect(db.storeInAlpacaBag('raid',uid,'store')).toBeNull();
  frame.phase='paused';
  let current=update(db.storeInAlpacaBag('raid',uid,'store'));
  if (withdraw) current=update(db.takeFromAlpacaBag('raid',uid,'take'));
  expect(current.run.items.length).toBe(Number(withdraw));
  expect((await reload()).snapshot!.permanent.stash.map(i=>i.uid)).toEqual(withdraw?[]:[uid]);
});
it.each([599,600])('deer protects only completed escorts after %i ticks',async(tick)=>{
  const {state,frame,db,roll,update,reload}=await raidFixture('pet-5');
  const uids=[roll('a').uid,roll('b').uid];
  frame.phase='paused';
  frame.run=db.beginEscort('raid',uids,'begin')!;
  const started={save:state.save,run:frame.run};
  frame.phase='combat';
  frame.run.tick+=tick;
  if (tick===599) {
    expect(()=>changeProtection(started,{kind:'completeEscort'})).toThrow();
    expect(db.recordEscortComplete('raid','complete')).toBeNull();
  }
  else {
    const finished=update(db.recordEscortComplete('raid','complete'));
    expect(finished.run.items).toHaveLength(0);
    finished.run.items.push(drop('c'));
    expect(()=>changeProtection(finished,{kind:'escort',uids:['c']})).toThrow();
  }
  expect((await reload()).snapshot!.permanent.stash.map(i=>i.uid)).toEqual(tick===600?uids:[]);
});
it('death overrides same-tick escort, boss kill and extraction and rewards only confirmed protection',async()=>{
  const {frame,roll,enterPortal,update,db,storage}=await raidFixture('pet-5');
  const special=roll('special','rainbow');
  const live=update(db.recordProtectedPickup('raid',special.uid,'soul'));
  const deer=roll('deer');
  live.run.tick=10440;
  frame.phase='paused';
  const run=frame.run=db.beginEscort('raid',[deer.uid],'begin')!;
  enterPortal();
  frame.playerDead=true;
  run.currency.gold=800;
  run.progress.firstCycleBosses=[1];
  run.progress.allBossesDefeated=[1];
  const before=storage.writes.length;
  expect(db.recordEscortComplete('raid','dead')).toBeNull();
  expect(storage.writes.length).toBe(before);
  storage.quota=SAVE_KEY;
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  expect(db.snapshot!.activeRaid).not.toBeNull();
  storage.quota='';
  expect(db.reconcile('settle-raid')).toBe(true);
  expect(storage.writes.slice(before).filter(key=>key===SAVE_KEY)).toHaveLength(1);
  expect(db.snapshot!.lastSettlement).toMatchObject({outcome:'death',returned:[special.uid],lost:[deer.uid]});
  expect(db.snapshot!.permanent).toMatchObject({highestTorment:1,currency:{gold:0},achievements:{earned:[13]}});
  expect(db.snapshot!.permanent.stash[0].unextracted).toBe(true);
  const revision=db.snapshot!.revision;
  expect(db.settle('raid',{outcome:'extracted',run:{...run,hp:1}})?.outcome).toBe('death');
  expect(db.snapshot!.revision).toBe(revision);
});
it('failed pickup never consumes the ground object or mutates the confirmed projection',async()=>{
  const {state,db,storage,roll}=await raidFixture();
  const ground = roll('x','gold');
  storage.quota=SAVE_KEY;
  expect(db.recordProtectedPickup('raid',ground.uid,'pickup')).toBeNull();
  expect(db.confirmedProtection).toBeNull();
  expect(ground.unextracted).toBe(false);
  expect(db.snapshot!.activeRaid!.protected).toEqual([]);
  storage.quota='';
  expect(db.reconcile('pickup')).toBe(true);
  expect(db.confirmedProtection).toMatchObject({requestId:'pickup',run:{seq:1,tick:60}});
  expect(db.snapshot!.activeRaid!.protected[0].item.unextracted).toBe(true);
  expect(()=>changeProtection({ save:db.snapshot!,run:state.run },{kind:'pickup',item:ground})).toThrow();
});

it('rejects balance injection and fabricated terminal receipts via the generic writer',async()=>{
  const { db }=await fixture();
  const fake=db.snapshot!;
  fake.permanent.currency.gold=700;
  expect(db.commit(fake,4)).toBe(false);
  const { save }=startRaid(db.snapshot!,{raidId:'check',arena:'crypt',torment:1,seed:3});
  expect(db.commit(save,4,'restore')).toBe(true);
  expect(db.snapshot!.activeRaid?.raidId).toBe('check');
  const invalid=db.snapshot!;
  invalid.activeRaid=null;
  invalid.lastSettlement={raidId:'check',arena:'crypt',torment:1,outcome:'death',currency:fake.permanent.currency,
    returned:[],lost:[],unlocked:1};
  invalid.lastSettlement.currency.gold=0;
  expect(validateSaveDataV2(invalid)).toBe(true);
  expect(db.commit(invalid,5)).toBe(false);
  expect(db.settle('check','death')).toBeNull();
  expect(db.snapshot!.activeRaid!.raidId).toBe('check');
});
it('blocks a stale same-tick projection after taking an item back from the alpaca bag',async()=>{
  const {db,frame,roll,update,enterPortal}=await raidFixture('pet-2');
  const {uid}=roll('bagged');
  frame.phase='paused';
  const stored=update(db.storeInAlpacaBag('raid',uid,'store'));
  const withdrawn=update(db.takeFromAlpacaBag('raid',uid,'take'));
  expect(withdrawn.run.seq).toBe(2);
  expect(withdrawn.run.tick).toBe(stored.run.tick);
  frame.run=stored.run;
  enterPortal();
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  frame.run=withdrawn.run;
  enterPortal();
  expect(db.commitRaidSettlement('raid','extracted')?.returned).toEqual([uid]);
});
it('reconciles an unacknowledged commit on BFCache reacquisition, never replaying a draw',async()=>{
  const {db,storage}=await fixture();
  const set=storage.setItem.bind(storage);
  storage.setItem=(key,raw)=>{set(key,raw);if(key===SAVE_KEY) storage.breakRead=key;};
  expect(db.commit(db.snapshot!,4,'pending')).toBe(false);
  await db.release();
  storage.breakRead='';
  expect(await db.resume()).toBe(true);
  expect(db.confirmedRequestId).toBe('pending');
  expect(db.frozen).toBe(false);
  expect(storage.writes).toEqual([BACKUP_KEY,SAVE_KEY]);
});
it('freezes a reload when the pre-write read fails and resumes only through reconciliation',async()=>{
  const {db,storage,locks}=await raidFixture();
  await db.release();
  const read=storage.getItem.bind(storage);
  let reads=0;
  storage.getItem=key=>{
    if (key===SAVE_KEY && ++reads===2) throw new Error('unavailable');
    return read(key);
  };
  const boot=new SaveSystemV2(storage,locks);
  expect((await boot.open()).status).toBe('recovery');
  expect(boot.frozen).toBe(true);
  expect(boot.reconcile('settle-raid')).toBe(true);
  expect(boot.snapshot!.lastSettlement?.outcome).toBe('interrupted');
});

it('never redeems a checkpoint as a win and freezes permanent operations throughout the raid',async()=>{
  const {db,state,enterPortal}=await raidFixture();
  expect(db.settle('raid','extracted')).toBeNull();
  expect(db.snapshot!.activeRaid?.raidId).toBe('raid');
  const altered=db.snapshot!;
  altered.permanent.currency.embers=100;
  expect(db.commit(altered,altered.revision)).toBe(false);
  expect(db.commitSanctuary({kind:'pet',id:'pet-4'},altered.revision,'switch')).toBe(false);
  expect(db.settle('raid',{outcome:'extracted',run:state.run})).toBeNull();
  enterPortal();
  expect(db.commitRaidSettlement('raid','extracted')?.outcome).toBe('extracted');
});

it.each(['skip','complete'] as const)('keeps the tutorial closed after %s and a cold reload',async(action)=>{
  const {db,storage,locks}=await fixture();
  const candidate=db.snapshot!;
  if (action==='skip') candidate.tutorial=advanceTutorial(candidate.tutorial,'skip');
  else for(const step of [1,2,3,4,5]) candidate.tutorial=advanceTutorial(candidate.tutorial,step);
  expect(db.commit(candidate,4,'tutorial')).toBe(true);
  await db.release();
  const reopened=new SaveSystemV2(storage,locks);
  await reopened.open();
  expect(reopened.snapshot!.tutorial).toEqual(candidate.tutorial);
  expect(reopened.snapshot!.tutorial.active).toBe(false);
  const replay=reopened.snapshot!;
  replay.tutorial=advanceTutorial(replay.tutorial,'replay');
  expect(reopened.commit(replay,5,'replay')).toBe(true);
  expect(reopened.snapshot!.tutorial).toEqual(createFreshSave().tutorial);
});
it('rejects bundling two independent soul pickups into one ledger sequence',async()=>{
  const {state,db}=await raidFixture();
  state.run.tick=60;
  const first=changeProtection(state,{kind:'pickup',item:drop('one','gold')});
  const other=changeProtection(state,{kind:'pickup',item:drop('two','rainbow')});
  first.save.activeRaid!.protected.push(...other.save.activeRaid!.protected);
  first.save.activeRaid!.volatileCheckpoint.carried=2;
  expect(validateSaveDataV2(first.save)).toBe(false);
  expect(db.commit(first.save,first.save.revision)).toBe(false);
  expect(db.snapshot!.activeRaid!.protected).toHaveLength(0);
});

it('only the tab that published departure may resume an identical active world',async()=>{
  const {db,storage,locks,roll,update}=await raidFixture();
  const {uid}=roll('saved','gold');
  update(db.recordProtectedPickup('raid',uid,'soul'));
  const observer=new SaveSystemV2(storage,locks);
  await observer.open();
  const before=storage.writes.length;
  expect(await observer.resume()).toBe(false);
  expect(observer.isSecondaryTabReadOnly).toBe(true);
  await db.release();
  expect(await db.resume()).toBe(true);
  expect(db.snapshot!.activeRaid?.seq).toBe(1);
  expect(storage.writes).toHaveLength(before);
  await db.release();
  expect(await observer.resume()).toBe(false);
  expect(observer.isSecondaryTabReadOnly).toBe(true);
  expect(observer.snapshot!.activeRaid).toEqual(db.snapshot!.activeRaid);
  expect(observer.snapshot!.lastSettlement).toBeNull();
  expect(await db.resume()).toBe(true);
  expect(db.snapshot!.activeRaid!.protected.map(entry=>entry.item.uid)).toEqual([uid]);
  expect(storage.writes).toHaveLength(before);
  await db.release();
});

it('keeps a BFCache observer read-only and lets the original writer continue and extract',async()=>{
  const {db,storage,locks,roll,enterPortal}=await raidFixture();
  const {uid}=roll('ordinary');
  const observer=new SaveSystemV2(storage,locks);
  await observer.open();
  expect(observer.isSecondaryTabReadOnly).toBe(true);
  await observer.release();
  await db.release();
  const before=new Map(storage.keys);
  const writes=storage.writes.length;
  expect(await observer.resume()).toBe(false);
  expect(await observer.acquire()).toBe(false);
  expect(observer.readOnly).toBe(true);
  expect(observer.pendingRequestId).toBeNull();
  expect(locks.held).toBe(false);
  expect(storage.keys).toEqual(before);
  expect(storage.writes).toHaveLength(writes);
  expect(await db.resume()).toBe(true);
  enterPortal();
  expect(db.commitRaidSettlement('raid','extracted')).toMatchObject({outcome:'extracted',returned:[uid]});
  await db.release();
});

it('leaves newer protection intact for a true reload to reconcile after quota failure',async()=>{
  const {db,storage,locks,roll,update}=await raidFixture();
  const tab=new SaveSystemV2(storage,locks);
  await tab.open();
  const {uid}=roll('late','rainbow');
  update(db.recordProtectedPickup('raid',uid,'loot'));
  await db.release();
  const before=storage.writes.length;
  storage.quota=SAVE_KEY;
  expect(await tab.resume()).toBe(false);
  expect(tab.isSecondaryTabReadOnly).toBe(true);
  expect(tab.pendingRequestId).toBeNull();
  expect(tab.reconcile('settle-raid')).toBe(false);
  expect(tab.snapshot!.activeRaid).toEqual(db.snapshot!.activeRaid);
  expect(storage.writes).toHaveLength(before);
  const boot=new SaveSystemV2(storage,locks);
  expect((await boot.open()).status).toBe('recovery');
  expect(boot.frozen).toBe(true);
  expect(boot.pendingRequestId).toBe('settle-raid');
  storage.quota='';
  expect(boot.reconcile('settle-raid')).toBe(true);
  expect(boot.snapshot!.lastSettlement).toMatchObject({outcome:'interrupted',returned:[uid]});
  expect(boot.snapshot!.permanent.stash).toHaveLength(1);
  await boot.release();
  expect(await db.resume()).toBe(false);
  expect(db.snapshot!.lastSettlement).toEqual(boot.snapshot!.lastSettlement);
  await db.release();
});

it('only restores the confirmed revision 7 backup when the primary is corrupt',async()=>{
  const storage=new Memory(), locks=new Locks();
  const previous=initial();
  previous.revision=7;
  previous.permanent.currency.gold=65;
  const backup=JSON.stringify(previous);
  storage.keys.set(SAVE_KEY,'{');
  storage.keys.set(BACKUP_KEY,backup);
  const db=new SaveSystemV2(storage,locks), tab=new SaveSystemV2(storage,locks);
  await db.open();
  await tab.open();
  expect(tab.recoveryMode).toBeNull();
  expect(tab.restoreBackup(true)).toBe(false);
  expect(tab.createNew(true)).toBe(false);
  expect(db.createNew(false)).toBe(false);
  expect(db.commit(createFreshSave(),0)).toBe(false);
  storage.keys.set(SAVE_KEY,'{"version":3}');
  expect(db.createNew(true)).toBe(false);
  expect(db.restoreBackup(true)).toBe(false);
  expect(storage.writes).toEqual([]);
  storage.keys.set(SAVE_KEY,'{');
  expect(db.createNew(true)).toBe(false);
  expect(db.snapshot).toBeNull();
  expect(storage.writes).toEqual([]);
  expect(storage.keys.get(SAVE_KEY)).toBe('{');
  expect(db.restoreBackup(true)).toBe(true);
  expect(storage.writes).toEqual([SAVE_KEY]);
  expect(storage.keys.get(SAVE_KEY)).toBe(backup);
  expect(storage.keys.get(BACKUP_KEY)).toBe(backup);
  expect(db.snapshot).toEqual(previous);
  expect(db.recoveryMode).toBeNull();
  expect(db.createNew(true)).toBe(false);
  await db.release();
});

it.each([SAVE_KEY,BACKUP_KEY,LEGACY_STORAGE_KEY])('rejects creation if %s appears after boot or before retry',async key=>{
  const storage=new Memory();
  const db=new SaveSystemV2(storage,new Locks());
  expect((await db.open()).status).toBe('missing');
  storage.keys.set(key,'');
  expect(db.createNew(true)).toBe(false);
  expect(db.pendingRequestId).toBeNull();
  storage.keys.delete(key);
  storage.quota=SAVE_KEY;
  expect(db.createNew(true)).toBe(false);
  expect(db.pendingRequestId).toBe('new');
  storage.quota='';
  storage.keys.set(key,'{');
  expect(db.reconcile('new')).toBe(false);
  expect(storage.keys.get(key)).toBe('{');
  expect(storage.writes).toEqual([]);
  expect(db.snapshot).toBeNull();
  await db.release();
});

it('rejects even a schema-valid single fake soul transfer and any unissued ground item',async()=>{
  const {db,frame,state,storage,roll,drops,update}=await raidFixture();
  const before=storage.writes.length;
  const original=roll('valid','gold');
  const fake=drop('fake','gold');
  const injected=changeProtection(state,{kind:'pickup',item:fake});
  expect(validateSaveDataV2(injected.save)).toBe(true);
  expect(db.commit(injected.save,state.save.revision,'protection')).toBe(false);
  frame.pickup!.item=fake;
  expect(db.recordProtectedPickup('raid',fake.uid,'pickup')).toBeNull();
  frame.pickup!.item={...original,rank:1};
  expect(db.recordProtectedPickup('raid',original.uid,'pickup')).toBeNull();
  frame.pickup!.item=original;
  const issued=drops[0].bundle;
  drops[0]={bundle:structuredClone(issued),collected:[]};
  expect(db.recordProtectedPickup('raid',original.uid,'pickup')).toBeNull();
  drops[0]={bundle:issued,collected:[]};
  frame.pickup!.position.x=4.01;
  expect(db.recordProtectedPickup('raid',original.uid,'pickup')).toBeNull();
  frame.pickup!.position.x=4;
  expect(db.recordProtectedPickup('other',original.uid,'pickup')).toBeNull();
  expect(storage.writes).toHaveLength(before);
  update(db.recordProtectedPickup('raid',original.uid,'pickup'));
  expect(db.snapshot!.activeRaid).toMatchObject({seq:1,volatileCheckpoint:{tick:60,carried:1}});
  expect(db.recordProtectedPickup('raid',original.uid,'again')).toBeNull();
  frame.run.tick=59;
  expect(db.commitRaidSettlement('raid','death')).toBeNull();
  expect(storage.writes).toHaveLength(before+2);
});

it('denies tick zero, stale circle entry, fabricated income and boss credit before a real extraction',async()=>{
  const {db,frame,storage,enterPortal,drops,roll}=await raidFixture();
  const before=storage.writes.length;
  const forged=structuredClone(frame.run);
  forged.currency.gold=90000;
  forged.progress.firstCycleBosses=[1];
  forged.progress.allBossesDefeated=[1];
  expect(db.settle('raid',{outcome:'extracted',run:forged})).toBeNull();
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  const {uid}=roll('normal');
  enterPortal(11040,239);
  expect(frame.portal?.complete).toBe(false);
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  enterPortal();
  frame.portal=structuredClone(frame.portal);
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  enterPortal();
  frame.player.x=3.21;
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  frame.player.x=0;
  frame.run.currency.gold=2;
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  drops[0]={bundle:drops[0].bundle,collected:['gold']};
  frame.run.progress.firstCycleBosses=[1];
  frame.run.progress.allBossesDefeated=[1];
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  expect(storage.writes).toHaveLength(before);
  expect(db.snapshot!.permanent).toMatchObject({currency:{gold:0},highestTorment:1});
  const draw=()=>0.5;
  const boss=rollRaidDrop(db.snapshot!,{uid:'golem',tick:11039,source:'boss',bossSerial:1,playerKill:true},
    {count:draw,rarity:draw,slot:draw,level:draw,affix:draw,crystal:draw,module:draw});
  drops.push({bundle:boss,collected:['gold','shards']});
  frame.run.progress.kills++;
  frame.run.currency.gold+=boss.gold;
  frame.run.currency.shards+=boss.shards;
  expect(db.commitRaidSettlement('raid','extracted')).toMatchObject({
    outcome:'extracted',returned:[uid],currency:{gold:102,shards:5},unlocked:2});
  expect(db.commitRaidSettlement('raid','extracted')?.unlocked).toBe(2);
  expect(storage.writes.slice(before)).toEqual([BACKUP_KEY,SAVE_KEY]);
});

it('enforces capacity, nondecreasing time, raid identity and source evidence for pet transfers',async()=>{
  const {db,frame,roll,update}=await raidFixture('pet-2');
  const {uid}=roll('bag');
  frame.phase='paused';
  frame.run.items.push(drop('fabricated'));
  expect(db.storeInAlpacaBag('raid','fabricated','bad')).toBeNull();
  frame.run.items.pop();
  frame.run.tick=120;
  update(db.storeInAlpacaBag('raid',uid,'store'));
  frame.run.tick=119;
  expect(db.takeFromAlpacaBag('raid',uid,'withdraw')).toBeNull();
  frame.run.tick=121;
  for(let i=0;i<12;i++) roll('fill-'+i);
  expect(db.takeFromAlpacaBag('raid',uid,'withdraw')).toBeNull();
  frame.run.items.pop();
  expect(db.takeFromAlpacaBag('wrong',uid,'withdraw')).toBeNull();
  update(db.takeFromAlpacaBag('raid',uid,'withdraw'));
  expect(db.snapshot!.activeRaid).toMatchObject({seq:2,protected:[],volatileCheckpoint:{tick:frame.run.tick,carried:12}});
});

it('keeps a secondary tab read-only even if the raid began after it opened',async()=>{
  const {db,storage,locks}=await fixture();
  const observer=new SaveSystemV2(storage,locks);
  await observer.open();
  const {save}=startRaid(db.snapshot!,{raidId:'later',seed:4,arena:'crypt',torment:1});
  expect(db.commit(save,4)).toBe(true);
  await db.release();
  const before=storage.writes.length;
  expect(await observer.resume()).toBe(false);
  expect(observer.isSecondaryTabReadOnly).toBe(true);
  expect(observer.snapshot!.activeRaid?.raidId).toBe('later');
  expect(observer.snapshot!.lastSettlement).toBeNull();
  expect(storage.writes).toHaveLength(before);
  expect(await db.resume()).toBe(true);
  await db.release();
});

it('rejects backdated, invented or substituted escort starts and only publishes the original selection',async()=>{
  const {db,frame,roll,storage}=await raidFixture('pet-5');
  frame.run.tick=5000;
  const a=roll('a'), b=roll('b');
  const before=storage.writes.length;
  frame.run.escort={uids:[a.uid],dueTick:5000};
  expect(db.recordEscortComplete('raid','complete')).toBeNull();
  frame.run.escort=null;
  expect(db.beginEscort('raid',[a.uid],'start')).toBeNull();
  frame.phase='paused';
  frame.run=db.beginEscort('raid',[a.uid],'start')!;
  expect(frame.run.escort).toEqual({uids:[a.uid],dueTick:5600});
  frame.phase='combat';
  frame.run.tick=5600;
  frame.run.escort!.uids=[b.uid];
  expect(db.recordEscortComplete('raid','complete')).toBeNull();
  expect(storage.writes).toHaveLength(before);
  frame.run.escort!.uids=[a.uid];
  expect(db.recordEscortComplete('raid','complete')?.run.items).toEqual([b]);
  expect(db.snapshot!.activeRaid!.protected).toEqual([{reason:'escort',item:a,completedTick:5600}]);
});

it('does not let distinct source IDs multiply the first chest payout or supply a fake soul pickup',async()=>{
  const {db,frame,drops,enterPortal,storage}=await raidFixture();
  const before=storage.writes.length;
  const draw=()=>0.5;
  for(let i=0;i<100;i++) {
    const bundle=rollRaidDrop(db.snapshot!,{uid:'box'+i,tick:5400,source:'chest',playerKill:false},
      {count:draw,rarity:()=>0.999,slot:draw,level:draw,affix:draw,crystal:draw,module:draw});
    drops.push({bundle,collected:['gold']});
  }
  enterPortal();
  const item=drops[1].bundle.items[0];
  frame.pickup={item,position:frame.player};
  frame.run.currency.gold=2000;
  expect(db.recordProtectedPickup('raid',item.uid,'pickup')).toBeNull();
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  expect(storage.writes).toHaveLength(before);
  drops.length=1;
  frame.run.currency.gold=20;
  expect(db.commitRaidSettlement('raid','extracted')?.currency.gold).toBe(20);
});

it('rejects drops rolled by a separate simulation with identical departure fields',async()=>{
  const {db,frame,storage}=await raidFixture();
  const other=startRaid(initial(),{raidId:'raid',arena:'crypt',torment:1,seed:42});
  expect(other.save.activeRaid).toEqual(db.snapshot!.activeRaid);
  const draw=()=>0.5;
  const bundle=rollRaidDrop(other.save,{uid:'foreign',source:'normal',tick:60,playerKill:true},
    {count:()=>0,rarity:()=>0.999,slot:draw,level:draw,affix:draw,crystal:draw,module:draw});
  frame.run.tick=60;
  frame.drops=[{bundle,collected:[]}];
  frame.pickup={item:bundle.items[0],position:frame.player};
  const before=storage.writes.length;
  expect(db.recordProtectedPickup('raid',bundle.items[0].uid,'other')).toBeNull();
  frame.run=other.run;
  frame.run.tick=60;
  expect(db.recordProtectedPickup('raid',bundle.items[0].uid,'swapped-run')).toBeNull();
  expect(storage.writes).toHaveLength(before);
});

it('retains raid source slots and pickup identities when a new frame replaces the drop list',async()=>{
  const {db,frame,storage,roll,drops,update,enterPortal}=await raidFixture();
  const first=roll('first','gold');
  const original=drops[0];
  drops[0]={...original,collected:['gold']};
  frame.run.currency.gold=2;
  update(db.recordProtectedPickup('raid',first.uid,'first'));
  const before=storage.writes.length;
  const draw=()=>0.5;
  const replace=(uid:string,tick:number)=>{
    frame.run.tick=tick;
    const bundle=rollRaidDrop(db.snapshot!,{uid,source:'normal',tick,playerKill:true},
      {count:()=>0,rarity:()=>0.999,slot:draw,level:draw,affix:draw,crystal:draw,module:draw});
    frame.drops=[{bundle,collected:[]}];
    frame.pickup={item:bundle.items[0],position:frame.player};
    return bundle.items[0].uid;
  };
  expect(db.recordProtectedPickup('raid',replace('extra',60),'extra')).toBeNull();
  frame.drops=[drops[0],...frame.drops];
  expect(db.recordProtectedPickup('raid',frame.pickup!.item.uid,'extra-appended')).toBeNull();
  expect(db.recordProtectedPickup('raid',replace('first',111),'reissued')).toBeNull();
  frame.drops=[drops[0],...frame.drops];
  expect(db.recordProtectedPickup('raid',frame.pickup!.item.uid,'duplicate-source')).toBeNull();
  frame.drops=[original];
  frame.pickup={item:first,position:frame.player};
  expect(db.recordProtectedPickup('raid',first.uid,'repeat')).toBeNull();
  expect(storage.writes).toHaveLength(before);
  expect(db.snapshot!.activeRaid!.protected.map(e=>e.item.uid)).toEqual([first.uid]);
  const second=roll('second','gold');
  frame.drops=[original,drops[1]];
  expect(db.recordProtectedPickup('raid',second.uid,'erased-currency')).toBeNull();
  frame.drops=drops.slice();
  update(db.recordProtectedPickup('raid',second.uid,'second'));
  enterPortal();
  frame.drops=[drops[1]];
  frame.run.progress.kills=1;
  frame.run.currency.gold=0;
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  frame.drops=drops;
  frame.run.progress.kills=2;
  frame.run.currency.gold=2;
  expect(db.commitRaidSettlement('raid','extracted')).toMatchObject({currency:{gold:2},returned:[first.uid,second.uid]});
});

it('rejects individual forged achievement metrics 3 through 9 without changing the save',async()=>{
  const {db,frame,storage,enterPortal}=await raidFixture();
  enterPortal();
  const before=storage.writes.length;
  for(const [metric,value] of [['reactions',100],['reactions',300],['peakAmplified',5000],['peakReaction',30000],
    ['peakMinions',15],['fusions',1],['fusions',2]] as const) {
    frame.run.progress[metric]=value;
    expect(db.commitRaidSettlement('raid','extracted'),metric).toBeNull();
    frame.run.progress[metric]=0;
  }
  expect(storage.writes).toHaveLength(before);
  expect(db.commitRaidSettlement('raid','extracted')?.outcome).toBe('extracted');
  expect(db.snapshot!.permanent.achievements.earned).toEqual([1]);
});

it('credits achievements 3 through 9 from resolved events across protection writes and one successful extraction',async()=>{
  const {db,frame,roll,update,enterPortal}=await raidFixture();
  const owner={faction:'ally',kind:'player',ownerId:'hero',sourceId:'shot',casterId:'hero'} as const;
  const cast={...owner,rootCastId:'root',castId:'hit',chainId:'chain',segmentId:'segment',depth:0,originFlags:{}};
  const target:CombatEntity={
    uid:'enemy',kind:'enemy',faction:'enemy',ownerId:'enemy',positionXZ:{x:1,z:0},radius:0.5,spawnTick:60,
    alive:true,targetable:true,hp:100,maxHp:100,shield:0,armor:100,aura:{},statuses:[],targetUid:null,
    resists:{fire:0,water:0,ice:0,lightning:0,physical:0,arcane:0,poison:0,dark:0},
  };
  for(let i=0;i<300;i++) {
    const run=frame.run;
    run.tick=90+i*30;
    const ice=resolveElementHit(elementalState(),{...cast,tick:run.tick-24,element:'ice',units:1});
    const input={...cast,castId:'hit-'+i,tick:run.tick,element:'fire' as const,units:1};
    const context={run,targetId:target.uid};
    const reaction=resolveElementHit(ice.state,input,context);
    expect(reaction.reaction).toBe('melt');
    if(i===0) {
      expect(()=>resolveElementHit(ice.state,input,context)).toThrow();
      const raw=15000*reaction.amplification;
      const hit=resolveEntityHit(owner,target,raw,'fire',{}, {run,reaction});
      expect(hit).toMatchObject({damage:15000,loss:100,overkill:14900});
      expect(()=>resolveEntityHit(owner,target,raw,'fire',{}, {run,reaction})).toThrow();
      expect(()=>resolveEntityHit(owner,target,raw,'fire',{}, {run,reaction:structuredClone(reaction)})).toThrow();
      expect(run.progress.peakReaction).toBe(15000);
      const foundry=roll('armor','rainbow');
      update(db.recordProtectedPickup('raid',foundry.uid,'foundry'));
      frame.run.equipped.clothes=foundry.uid;
    } else if(i===299) {
      resolveEntityHit(owner,target,30000*reaction.amplification,'fire',{}, {run,reaction});
    }
  }
  const {run}=frame;
  const roster=Array.from({length:14},(_,i):CombatEntity=>({
    ...target,faction:'ally',ownerId:'hero',uid:'body-'+i,kind:i===0?'colossus':'minion',
  }));
  recordRaidMinions(run,[...roster,roster[0],target,{...roster[1],uid:'dead',hp:0,alive:false},
    {...roster[1],uid:'pet',kind:'pet'},{...roster[1],uid:'later',spawnTick:run.tick+1}]);
  expect(run.progress.peakMinions).toBe(14);
  recordRaidMinions(run,[...roster,{...roster[1],uid:'micro'}]);
  for(let group=0;group<3;group++) {
    const units=Array.from({length:4},(_,i):SummonBody=>({
      uid:group+'-'+i,origin:cast,spawnTick:run.tick,expires:null,template:i===0?'sum_golem':'sum_skelmage',
      hp:10,maxHp:10,positionXZ:{x:i,z:0},element:'lightning',targetUid:null,attacks:0,nextAttack:run.tick,
      triggerUid:null,multiplier:1,micro:false,locked:false,
    }));
    const channel=beginFusion(units,run.tick,true,run.progress.fusions,null,run)!;
    run.tick+=60;
    if(group===0) units[1].expires=run.tick;
    const outcome=resolveFusion(channel,units,run.tick,true,p=>p,run);
    expect(outcome.state).toBe(group===0?'cancelled':'fused');
    expect(()=>resolveFusion(channel,units,run.tick,true,p=>p,run)).toThrow();
  }
  expect(run.progress).toMatchObject({reactions:300,peakReaction:30000,peakAmplified:30000,peakMinions:15,fusions:2});
  expect(db.snapshot!.permanent.achievements.earned).toEqual([]);
  enterPortal();
  expect(db.commitRaidSettlement('raid','extracted')?.outcome,db.reason).toBe('extracted');
  expect(db.snapshot!.permanent.achievements.earned).toEqual([1,3,4,5,6,7,8,9,13]);
});

it('counts immediate reaction damage for one target in one raid and tick, including every packet only once',async()=>{
  const {frame,db,enterPortal}=await raidFixture();
  const {run}=frame;
  const owner={faction:'ally',kind:'player',ownerId:'hero',sourceId:'shot',casterId:'hero'} as const;
  const cast={...owner,rootCastId:'r',castId:'c',chainId:'link',segmentId:'s',depth:0,originFlags:{},units:1};
  const target:CombatEntity={
    uid:'main',kind:'enemy',faction:'enemy',ownerId:'mob',positionXZ:{x:1,z:0},radius:0.5,spawnTick:60,
    alive:true,targetable:true,hp:50000,maxHp:50000,shield:0,armor:0,aura:{},statuses:[],targetUid:null,
    resists:{fire:0,water:0,ice:0,lightning:0,physical:0,arcane:0,poison:0,dark:0},
  };
  const water=resolveElementHit(elementalState(),{...cast,tick:60,element:'water'});
  const frozen=resolveElementHit(water.state,{...cast,tick:84,element:'ice'});
  run.tick=108;
  const reaction=resolveElementHit(frozen.state,{...cast,tick:108,element:'fire',heavy:true,spellPower:1100},
    {run,targetId:target.uid});
  expect(reaction.reaction).toBe('melt_shatter');
  const [packet]=reaction.packets;
  const credit={run,reaction,packet};
  resolveEntityHit(owner,target,4000,'fire',{}, {run,reaction});
  resolveEntityHit(owner,{...target,uid:'other'},packet.damage,'physical',{ignoreArmor:true},credit);
  expect(run.progress).toMatchObject({reactions:1,peakReaction:4000,peakAmplified:4000});
  resolveEntityHit(owner,target,packet.damage,'physical',{ignoreArmor:true},credit);
  expect(run.progress).toMatchObject({reactions:1,peakReaction:6000,peakAmplified:6000});
  expect(()=>resolveEntityHit(owner,target,packet.damage,'physical',{},credit)).toThrow();
  const foreign=startRaid(initial(),{raidId:'raid',arena:'crypt',torment:1,seed:42}).run;
  foreign.tick=108;
  expect(()=>resolveEntityHit(owner,target,packet.damage,'physical',{}, {...credit,run:foreign})).toThrow();
  run.tick++;
  expect(()=>resolveEntityHit(owner,{...target,uid:'late'},packet.damage,'physical',{},credit)).toThrow();
  enterPortal();
  expect(db.commitRaidSettlement('raid','extracted')?.outcome).toBe('extracted');
  expect(db.snapshot!.permanent.achievements.earned).toEqual([1,5]);
});

it('accepts only the exact departure escrow, including the initial checkpoint and soul capacity',async()=>{
  const original=initial();
  original.permanent.stash.push(drop('carried','gold'));
  original.permanent.loadout.weapon='carried';
  const {db,storage}=await fixture(original);
  const {save}=startRaid(db.snapshot!,{raidId:'escrow',seed:4,arena:'crypt',torment:1});
  const altered=structuredClone(save);
  altered.activeRaid!.bringIn[0].item.rank++;
  expect(validateSaveDataV2({...altered,revision:5})).toBe(true);
  expect(db.commit(altered,4)).toBe(false);
  const over=structuredClone(save);
  const ring=rollItem({uid:'another',slot:'ring',rarity:'rainbow',iLvl:6},()=>0.3);
  over.activeRaid!.bringIn.push({slot:'ring1',item:ring});
  over.permanent.loadout.ring1=ring.uid;
  expect(validateSaveDataV2({...over,revision:5})).toBe(false);
  expect(db.commit(over,4)).toBe(false);
  const injected=structuredClone(save);
  injected.activeRaid!.volatileCheckpoint={tick:60,carried:1,escortUids:[]};
  expect(db.commit(injected,4)).toBe(false);
  expect(storage.writes).toEqual([]);
  expect(db.commit(save,4)).toBe(true);
  expect(db.snapshot!.activeRaid!.bringIn[0].item).toEqual(original.permanent.stash[0]);
});

it('publishes a displaced item and the matching protection only after the full-bag swap commits',async()=>{
  const {frame,db,roll,storage}=await raidFixture();
  for(let i=0;i<12;i++) roll('fill-'+i);
  const special=roll('special','rainbow');
  const displaced=frame.run.items[0];
  expect(db.recordProtectedPickup('raid',special.uid,'swap')).toBeNull();
  frame.phase='fullBag';
  displaced.locked=true;
  expect(db.recordProtectedPickup('raid',special.uid,'swap',displaced.uid)).toBeNull();
  displaced.locked=false;
  storage.quota=SAVE_KEY;
  expect(db.recordProtectedPickup('raid',special.uid,'swap',displaced.uid)).toBeNull();
  expect(frame.run.items).toContain(displaced);
  expect(db.confirmedProtection).toBeNull();
  storage.quota='';
  expect(db.reconcile('swap')).toBe(true);
  const receipt=db.confirmedProtection!;
  expect(receipt.displaced).toEqual(displaced);
  expect(receipt.run.items).toHaveLength(11);
  expect(receipt.run.items.map(i=>i.uid)).not.toContain(displaced.uid);
  expect(db.snapshot!.activeRaid).toMatchObject({seq:1,volatileCheckpoint:{carried:12},
    protected:[{reason:'soul',item:{uid:special.uid,unextracted:true}}]});
});

it('checks boss provenance across two cycles before crediting achievement 10 without a T2 unlock',async()=>{
  const {db,frame,drops,enterPortal}=await raidFixture();
  const draw=()=>0.5;
  for(let serial=1;serial<=5;serial++) {
    const bundle=rollRaidDrop(db.snapshot!,{uid:'boss-'+serial,tick:serial*10800,source:'boss',
      bossSerial:serial,playerKill:serial!==1},{count:draw,rarity:draw,slot:draw,level:draw,affix:draw,crystal:draw,module:draw});
    drops.push({bundle,collected:[]});
  }
  enterPortal(904*60);
  frame.run.progress.kills=4;
  frame.run.progress.firstCycleBosses=[1,2,3,4];
  frame.run.progress.allBossesDefeated=[2,3,4,1];
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  frame.run.progress.firstCycleBosses=[2,3,4];
  expect(db.commitRaidSettlement('raid','extracted')?.unlocked).toBe(1);
  expect(db.snapshot!.permanent.achievements.earned).toContain(10);
});

it('requires consecutive living ticks in one legal circle and expires a previously completed hold',async()=>{
  const {db,frame}=await raidFixture();
  const step=createRaidPortalTracker(db.snapshot!);
  const center={x:0,z:0};
  expect(step(10800,center,{x:12,z:0},false)).toBeNull();
  for(let tick=10801;tick<11040;tick++) step(tick,center,center,false);
  expect(step(11040,{x:3.21,z:0},center,false)?.heldTicks).toBe(0);
  expect(step(11041,center,center,false)?.heldTicks).toBe(1);
  expect(step(11043,center,center,false)?.heldTicks).toBe(1);
  expect(step(11044,center,{x:1,z:0},false)?.heldTicks).toBe(1);
  expect(step(11045,center,center,true)?.heldTicks).toBe(0);
  for(let tick=11046;tick<=11285;tick++) frame.portal=step(tick,center,center,false);
  expect(frame.portal?.complete).toBe(true);
  frame.run.tick=11285;
  step(11286,center,null,false);
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  expect(db.snapshot!.activeRaid).not.toBeNull();
});

it('rejects a valid roll or short hold issued against different permanent bonuses',async()=>{
  const {db,frame,drops,enterPortal,storage}=await raidFixture();
  const altered=db.snapshot!;
  altered.permanent.meta={extraction:4,magicFind:6};
  const step=createRaidPortalTracker(altered);
  frame.run.tick=11040;
  for(let tick=11040-143;tick<=11040;tick++) frame.portal=step(tick,frame.player,frame.player,false);
  expect(frame.portal).toMatchObject({complete:true,heldTicks:144});
  const before=storage.writes.length;
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  enterPortal();
  const draw=()=>0.5;
  const bundle=rollRaidDrop(altered,{uid:'chest',tick:5400,source:'chest',playerKill:false},
    {count:draw,rarity:()=>0.999,slot:draw,level:draw,affix:draw,crystal:draw,module:draw});
  drops.push({bundle,collected:[]});
  frame.pickup={item:bundle.items[0],position:frame.player};
  expect(db.recordProtectedPickup('raid',bundle.items[0].uid,'wrong-bonus')).toBeNull();
  expect(db.commitRaidSettlement('raid','extracted')).toBeNull();
  expect(storage.writes).toHaveLength(before);
});
