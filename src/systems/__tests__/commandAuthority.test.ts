import { expect, it } from 'vitest';
import type { Command, CommandKind, EquipSlot, ModuleId } from '../../types/game';
import {
  authorizeCommand, BACKUP_KEY, changeProtection, checkStarter, collectXp, CommandGate, compileLinks, createFreshSave, elementalState,
  emptyProgress, isModuleInstance, planRaidEquipmentChange, recordAchievements, rollItem, rollLevelUpOffer,
  SAVE_KEY, SaveSystemV2, sanctuaryAction, startRaid, validateSaveDataV2, type AuthorizationState,
} from '..';

const departure = { raidId: 'active', arena: 'crypt', seed: 9, torment: 1 } as const;
function allowed(state: AuthorizationState, kind: CommandKind, payload: Command['payload']) {
  return authorizeCommand(state, { kind, payload, sessionId: state.sessionId, requestId: 'r',
    raidId: state.save?.activeRaid?.raidId ?? null, revision: state.save?.revision ?? 0 });
}

it('permits only the confirmed recovery action available to the exclusive lock holder', () => {
  const owner: AuthorizationState = { phase: 'fault', sessionId: 's', save: null, readOnly: true,
    recoveryMode: 'recovery', isSecondaryTabReadOnly: false, canRecover: true };
  for (const kind of ['recover', 'newSave'] as const) {
    expect(allowed(owner, kind, { confirmed: true })).toBe(kind === 'recover');
    expect(allowed(owner, kind, {})).toBe(false);
    expect(allowed(owner, kind, { confirmed: false })).toBe(false);
    for (const isSecondaryTabReadOnly of [true, undefined]) {
      expect(allowed({ ...owner, isSecondaryTabReadOnly }, kind, { confirmed: true })).toBe(false);
    }
    expect(allowed({ ...owner, phase: 'readonly' }, kind, { confirmed: true })).toBe(false);
    expect(allowed({ ...owner, recoveryMode: null }, kind, { confirmed: true })).toBe(false);
    expect(allowed({ ...owner, save: createFreshSave() }, kind, { confirmed: true })).toBe(false);
  }
  for (const recoveryMode of ['corrupt', 'missing'] as const) {
    const damaged = { ...owner, recoveryMode, canRecover: false };
    expect(allowed(damaged,'recover',{ confirmed: true })).toBe(false);
    expect(allowed(damaged,'newSave',{ confirmed: true })).toBe(recoveryMode === 'missing');
  }
});

it('routes confirmed recovery through the command gate to the actual lock-owning save adapter', async () => {
  const backup = createFreshSave();
  backup.revision = 7;
  backup.permanent.currency.gold = 65;
  const disk = new Map([[SAVE_KEY,'{'], [BACKUP_KEY,JSON.stringify(backup)]]);
  const storage = { getItem: (key: string) => disk.get(key) ?? null, setItem: (key: string,value: string) => disk.set(key,value) };
  const owner = new SaveSystemV2(storage,{ request: (_name,_options,callback) => callback({}) });
  const secondary = new SaveSystemV2(storage,{ request: (_name,_options,callback) => callback(null) });
  const command: Command = { sessionId: 's', raidId: null, revision: 0, requestId: 'recover',
    kind: 'recover', payload: { confirmed: true } };
  function gate(db: SaveSystemV2) {
    return new CommandGate(() => ({ phase: 'fault', sessionId: 's', save: db.snapshot, readOnly: db.readOnly,
      pendingRequestId: db.pendingRequestId, recoveryMode: db.recoveryMode, canRecover: db.canRecover,
      isSecondaryTabReadOnly: db.isSecondaryTabReadOnly }), cmd => ({
      requestId: cmd.requestId, ok: cmd.kind === 'newSave' ? db.createNew(true) : db.restoreBackup(cmd.payload.confirmed === true),
      reason: '', revision: db.snapshot?.revision ?? 0,
    }));
  }
  try {
    expect((await owner.open()).status).toBe('corrupt');
    expect((await secondary.open()).status).toBe('corrupt');
    expect(gate(secondary).dispatch(command).ok).toBe(false);
    expect(gate(owner).dispatch({ ...command, kind: 'newSave', requestId: 'wipe' }).ok).toBe(false);
    expect(disk.get(SAVE_KEY)).toBe('{');
    expect(gate(owner).dispatch(command)).toMatchObject({ ok: true, revision: 7 });
    expect(owner.snapshot).toEqual(backup);
  } finally {
    await owner.release();
    await secondary.release();
  }
});

it('binds every choice, reroll and ban to its immutable page and the live raid counters', () => {
  const base = createFreshSave();
  const meta = base.permanent.meta = { reroll: 2, ban: 2 };
  base.permanent.highestTorment = 3;
  const { save, run } = startRaid(base,departure);
  const leveled = collectXp(run,150,0).run;
  const committed = compileLinks(run.links);
  const first = rollLevelUpOffer(leveled,meta,committed,() => 0.5);
  const { offerId, generation } = first.offer;
  expect(first.offer).toMatchObject({ level: 2, remainingLevelUps: 2, rerollsLeft: 2, bansLeft: 2 });
  expect(Object.isFrozen(first.offer)).toBe(true);
  expect(Object.isFrozen(first.offer.choices)).toBe(true);
  expect(Object.isFrozen(first.offer.choices[0])).toBe(true);
  const initial: AuthorizationState = { sessionId: 's', phase: 'levelUp', save, run: first.run, levelUpOffer: first.offer };
  for (const kind of ['choose','ban','reroll'] as const) {
    const payload = kind === 'reroll' ? { offerId, generation } : { offerId, generation, index: 0 };
    expect(allowed(initial,kind,payload)).toBe(true);
  }
  const reroll = rollLevelUpOffer(first.run,meta,committed,() => 0.6,{ kind: 'reroll', offer: first.offer });
  const refreshed = { ...initial, run: reroll.run, levelUpOffer: reroll.offer };
  expect(reroll.offer.generation).toBe(generation + 1);
  expect(reroll.offer.choices[0]).not.toEqual(first.offer.choices[0]);
  expect(reroll.run.rerolls).toBe(1);
  for (const kind of ['choose','ban','reroll'] as const) {
    const payload = kind === 'reroll' ? { offerId, generation } : { offerId, generation, index: 0 };
    expect(allowed(initial,kind,payload)).toBe(false);
    expect(allowed(initial,kind,{ ...payload, offerId: 'other' })).toBe(false);
    expect(allowed(refreshed,kind,payload)).toBe(false);
    expect(allowed(refreshed,kind,{ ...payload, generation: reroll.offer.generation })).toBe(true);
    expect(allowed({ ...refreshed, run: first.run },kind,{ ...payload, generation: reroll.offer.generation })).toBe(false);
  }
  const banned = rollLevelUpOffer(reroll.run,meta,committed,() => 0.5,{ kind: 'ban', offer: reroll.offer, index: 0 });
  expect(banned.run.bans).toBe(1);
  expect(banned.offer.generation).toBe(generation + 2);
  expect(allowed({ ...refreshed, run: banned.run, levelUpOffer: banned.offer },'choose',
    { offerId, generation: reroll.offer.generation, index: 0 })).toBe(false);
  expect(allowed(initial,'choose',{ index: 0 })).toBe(false);
  expect(allowed({ ...initial, run: { ...first.run, pendingChoices: [3] } },'choose',{ offerId, generation, index: 0 })).toBe(false);
  expect(() => rollLevelUpOffer(banned.run,meta,committed,() => 0.2,{ kind: 'reroll', offer: first.offer })).toThrow();
});

it('issues each pending level once and keeps a single generation sequence through rerolls, bans and later levels', () => {
  const base = createFreshSave();
  const meta = base.permanent.meta = { reroll: 2, ban: 1 };
  const { save, run } = startRaid(base, departure);
  const leveled = collectXp(run,150,0).run;
  const committed = compileLinks(run.links);
  let draws = 0;
  const rng = () => { draws++; return 0.5; };
  const first = rollLevelUpOffer(leveled,meta,committed,rng);
  const reroll = rollLevelUpOffer(first.run,meta,committed,rng,{ kind: 'reroll', offer: first.offer });
  const before = draws;
  for (const stale of [leveled, first.run, reroll.run, { ...reroll.run }, structuredClone(reroll.run)]) {
    expect(() => rollLevelUpOffer(stale,meta,committed,rng)).toThrow(RangeError);
  }
  expect(() => rollLevelUpOffer(first.run,meta,committed,rng,{ kind: 'reroll', offer: first.offer })).toThrow();
  const forged = { ...reroll.offer, generation: 0 };
  expect(() => rollLevelUpOffer(reroll.run,meta,committed,rng,{ kind: 'reroll', offer: forged })).toThrow();
  expect(allowed({ sessionId: 's', phase: 'levelUp', save, run: reroll.run, levelUpOffer: forged },
    'choose',{ offerId: forged.offerId, generation: 0, index: 0 })).toBe(false);
  expect(draws).toBe(before);
  const banned = rollLevelUpOffer(reroll.run,meta,committed,rng,{ kind: 'ban', offer: reroll.offer, index: 0 });
  const next = rollLevelUpOffer({ ...banned.run, pendingChoices: [3] },meta,committed,rng);
  expect([first,reroll,banned,next].map(page => page.offer.generation)).toEqual([0,1,2,3]);
  expect(() => rollLevelUpOffer(banned.run,meta,committed,rng)).toThrow();
  expect(allowed({ sessionId: 's', phase: 'levelUp', save, run: banned.run, levelUpOffer: banned.offer },
    'choose',{ offerId: banned.offer.offerId, generation: 2, index: 0 })).toBe(false);
});

function wearing(slot: Extract<EquipSlot, 'weapon' | 'clothes' | 'amulet'>, rarity: 'gold' | 'rainbow' = 'rainbow') {
  const start = startRaid(createFreshSave(),departure);
  start.run.tick = 60;
  const item = rollItem({ uid: 'worn', slot, rarity, iLvl: 1 }, () => 0);
  const { run, save } = changeProtection(start,{ kind: 'pickup', item });
  run.equipped[slot] = item.uid;
  return { sessionId: 's', phase: 'paused' as const, save, run };
}

it('rejects a new capped chain modifier but keeps an existing binding when equipment saturates it', () => {
  const state = wearing('weapon','gold');
  const { run } = state;
  run.links[1].slots.push({ uid: 'arc', id: 'core_chainlightning' });
  run.pool.push({ uid: 'pierce', id: 'mod_pierce_chain' });
  const links = structuredClone(run.links);
  links[1].slots.push(run.pool[0]);
  expect(allowed(state,'editLinks',{ links })).toBe(false);
  const unequipped = planRaidEquipmentChange(state,{ kind: 'unequip', slot: 'weapon' });
  expect(allowed({ ...state, run: unequipped.run },'editLinks',{ links })).toBe(true);
  expect(allowed({ ...state, run: unequipped.run, stats: { chainCount: 1 } },'editLinks',{ links })).toBe(false);
  const linked = { ...unequipped.run, links, pool: [] };
  const equipped = planRaidEquipmentChange({ ...state, run: linked, previousCompilation: compileLinks(links) },
    { kind: 'equip', slot: 'weapon', uid: 'worn' });
  expect(equipped.compilation.warnings).toHaveLength(1);
  expect(allowed({ ...state, run: equipped.run, previousCompilation: equipped.compilation },'editLinks',{ links })).toBe(true);
});

it('rechecks the carried weapon integer bonus at the current raid level', () => {
  const base = createFreshSave();
  base.permanent.stash.push(rollItem({ uid: 'carried', slot: 'weapon', rarity: 'gold', iLvl: 1 }, () => 0));
  base.permanent.loadout.weapon = 'carried';
  const { save, run } = startRaid(base,departure);
  run.links[1].slots.push({ uid: 'arc', id: 'core_chainlightning' });
  run.pool.push({ uid: 'pierce', id: 'mod_pierce_chain' });
  const links = structuredClone(run.links);
  links[1].slots.push(run.pool[0]);
  const state = { phase: 'paused' as const, sessionId: 's', save, run };
  expect(allowed(state,'editLinks',{ links })).toBe(true);
  expect(allowed({ ...state, run: { ...run, level: 13 } },'editLinks',{ links })).toBe(false);
});

it('detaches Mobius loops and returns the exact trigger to the pool in one candidate', () => {
  const state = wearing('weapon');
  const tail = { uid: 'loop', id: 'trig_hit' } as const;
  state.run.links[0].slots.push(tail);
  const next = planRaidEquipmentChange(state,{ kind: 'unequip', slot: 'weapon' });
  expect(next.cancelLoops).toBe(true);
  expect(next.run.links[0].slots).toEqual([{ uid: 'starter', id: 'core_ember' }]);
  expect(next.run.pool).toEqual([tail]);
  expect(next.compilation.chains[0].bindings).toEqual([]);
  expect(state.run.links[0].slots).toHaveLength(2);
  expect(state.run.pool).toHaveLength(0);
});

it('requires confirmation for Foundry removal or replacement during fusion or while a colossus exists', () => {
  const state = wearing('clothes');
  state.run.items.push(rollItem({ uid: 'new', slot: 'clothes', rarity: 'blue', iLvl: 1 }, () => 0));
  for (const active of [{ fusionActive: true }, { fusionActive: false, colossusCount: 1 }]) {
    const live = { ...state, ...active };
    expect(allowed(live,'unequip',{ slot: 'clothes' })).toBe(false);
    expect(allowed(live,'equip',{ slot: 'clothes', uid: 'new' })).toBe(false);
    expect(allowed(live,'equip',{ slot: 'clothes', uid: 'new', confirmed: true })).toBe(true);
    const result = planRaidEquipmentChange(live,{ kind: 'unequip', slot: 'clothes', confirmed: true });
    expect(result).toMatchObject({ cancelFusion: true, dismissColossi: true, run: { hp: 120 } });
  }
  expect(allowed({ ...state, fusionActive: false, colossusCount: 0 },'unequip',{ slot: 'clothes' })).toBe(true);
});

it('clears every independent Triune history on removal while preserving real auras and attachment locks', () => {
  const state = wearing('amulet');
  const target = { ...elementalState(), history: { fire: 1, water: 2 }, ready: { caster: 26 },
    auras: { lightning: { units100: 100, expiry: 360 } } };
  const elementalStates = new Map([['first',target], ['second',structuredClone(target)]]);
  const next = planRaidEquipmentChange({ ...state, elementalStates },{ kind: 'unequip', slot: 'amulet' });
  expect(next.clearTriuneHistory).toBe(true);
  for (const [uid, old] of elementalStates) {
    expect(next.elementalStates?.get(uid)).toEqual({ ...old, history: {} });
    expect(old.history).toEqual({ fire: 1, water: 2 });
  }
});

it.each(['trig_cwdt', 'core_meteor', 'core_ember'] as const)(
  'allows owned %s on chain two but not in place of the fixed ember while paused', id => {
    const { save, run } = startRaid(createFreshSave(),departure);
    const state: AuthorizationState = { sessionId: 's', phase: 'paused', save, run };
    run.pool.push({ uid: 'extra', id });
    if (id === 'trig_cwdt') run.pool.push({ uid: 'follow-up', id: 'core_rain' });
    const links = structuredClone(run.links);
    links[1].slots = run.pool.slice();
    expect(allowed(state,'editLinks',{ links })).toBe(true);
    // Both chains remain well-formed and the original attack is still active on chain two.
    [links[0], links[1]] = [links[1], links[0]];
    expect(allowed(state,'editLinks',{ links })).toBe(false);
    links[1].slots = [];
    expect(allowed(state,'editLinks',{ links })).toBe(false);
    expect(run.links[0].slots).toEqual([{ uid: 'starter', id: 'core_ember' }]);
  },
);

it('allows an unlocked extra trigger to stay in the starter pool through departure', () => {
  const save = createFreshSave();
  save.permanent.highestTorment = 3;
  const state: AuthorizationState = { sessionId: 's', phase: 'sanctuary', save };
  const edit = { links: save.permanent.starter, pool: [{ uid: 'extra', id: 'trig_hit' as const }] };
  expect(allowed(state,'editLinks',edit)).toBe(false);
  save.permanent.meta.starter = 1;
  expect(allowed(state,'editLinks',edit)).toBe(true);
  const saved = sanctuaryAction(save,{ kind: 'editLinks', ...edit });
  expect(validateSaveDataV2(saved)).toBe(true);
  expect(allowed({ ...state, save: saved },'depart',{ arena: 'crypt', torment: 1 })).toBe(true);
  const { run } = startRaid(saved,departure);
  expect(run.links[0].slots).toEqual([{ uid: 'starter', id: 'core_ember' }]);
  expect(run.pool).toEqual(edit.pool);
});

it('rejects non-scalar starter IDs consistently at compile, command, departure, and save boundaries', () => {
  const save = createFreshSave();
  save.permanent.highestTorment = 3;
  save.permanent.meta.starter = 1;
  const state = { sessionId: 's', phase: 'sanctuary' as const, save };
  for (const id of [['core_rain'], { id: 'core_rain' }, new String('core_rain')]) {
    const entry = { uid: 'extra', id: id as unknown as ModuleId };
    save.permanent.starterPool = [entry];
    expect(isModuleInstance(entry)).toBe(false);
    expect(() => checkStarter(save.permanent)).toThrow();
    expect(validateSaveDataV2(save)).toBe(false);
    expect(allowed(state,'editLinks',{ links: save.permanent.starter, pool: [entry] })).toBe(false);
    expect(allowed(state,'depart',{ arena: 'crypt', torment: 1 })).toBe(false);
    const links = structuredClone(save.permanent.starter);
    links[1].slots.push(entry);
    expect(compileLinks(links).ok).toBe(false);
  }
  save.permanent.starterPool = [{ uid: 'extra', id: 'core_rain' }];
  expect(validateSaveDataV2(save)).toBe(true);
});

it('requires four distinct boss kinds in the same raid for achievement 10', () => {
  const { permanent } = createFreshSave();
  const progress = emptyProgress();
  for (const allBossesDefeated of [[1,2,3,1], [4]]) {
    recordAchievements(permanent,[],{ ...progress, allBossesDefeated });
    expect(permanent.achievements.earned).not.toContain(10);
  }
  recordAchievements(permanent,[],{ ...progress, firstCycleBosses: [2,3,4], allBossesDefeated: [2,3,4,1] });
  expect(permanent.achievements.earned).toContain(10);
});
