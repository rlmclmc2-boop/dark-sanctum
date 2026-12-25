import { expect, it } from 'vitest';
import { createFreshSave } from '../Defaults';
import { changeProtection, collectXp, settleRaid, startRaid } from '../ExtractionSystem';
import { rollDropBundle, rollItem } from '../LootSystem';
import { computeStats } from '../StatCalculator';

const departure = { raidId: 'r', seed: 7, arena: 'crypt', torment: 1 } as const;
const eligibleTick = 184 * 60;

it('collects 50 individual normal gems with the starter pet for exactly level 5 and zero overflow', () => {
  const { save, run } = startRaid(createFreshSave(), departure);
  const { utility } = computeStats({ petId: save.activeRaid!.petId });
  const rng = () => 0.5;
  let current = run;
  for (let i = 0; i < 50; ++i) {
    const drop = rollDropBundle({ ...departure, source: 'normal', uid: 'enemy-' + i, magicFind: utility.magicFind },
      { count: rng, rarity: rng, slot: rng, level: rng, affix: rng, crystal: rng, module: rng });
    current = collectXp(current, drop.xp, utility.xpGain).run;
    if (i === 48) expect(current).toMatchObject({ level: 4, xp: 162.2 });
  }
  expect(current).toMatchObject({ level: 5, xp: 0, pendingChoices: [2, 3, 4, 5], hp: 176 });
  expect(run).toMatchObject({ level: 1, xp: 0, pendingChoices: [] });
});

function escortDue() {
  const save = createFreshSave();
  save.permanent.unlockedPets.push('pet-5');
  save.permanent.selectedPetId = 'pet-5';
  const start = startRaid(save, departure);
  start.run.tick = eligibleTick - 600;
  const pickup = changeProtection(start, { kind: 'pickup',
    item: rollItem({ uid: 'bound', slot: 'weapon', rarity: 'gold', iLvl: 1 }, () => 0.2) });
  const uids = ['first', 'second'];
  for (const uid of uids) pickup.run.items.push(rollItem({ uid, slot: 'ring', rarity: 'blue', iLvl: 1 }, () => 0.2));
  const pending = changeProtection(pickup, { kind: 'escort', uids });
  pending.run.tick = eligibleTick;
  return pending;
}

it('preempts both the pending escort and extraction when death is already known', () => {
  const pending = escortDue();
  expect(() => changeProtection(pending, { kind: 'completeEscort', playerDead: true })).toThrow();
  expect(pending.save.activeRaid!.protected.map(e => e.item.uid)).toEqual(['bound']);
  const result = settleRaid(pending.save, 'r', { run: pending.run, playerDead: true, outcome: 'extracted' });
  expect(result.lastSettlement).toMatchObject({ outcome: 'death', returned: ['bound'], lost: ['first', 'second'] });
  expect(result.activeRaid).toBeNull();
});

it.each(['playerDead', 'hp', 'death'] as const)('revokes only the same-tick promotion on late %s', signal => {
  const completed = changeProtection(escortDue(), { kind: 'completeEscort' });
  const { run, save } = completed;
  run.currency.gold = 100;
  if (signal === 'hp') run.hp = 0;
  const result = settleRaid(save, 'r', { run, playerDead: signal === 'playerDead',
    outcome: signal === 'death' ? 'death' : 'extracted' });
  expect(result.lastSettlement).toMatchObject({ outcome: 'death', returned: ['bound'],
    lost: ['first', 'second'], currency: { gold: 0 } });
  expect(result.permanent.stash.map(i => i.uid)).toEqual(['bound']);
  expect(result.permanent.currency.gold).toBe(0);
  expect(settleRaid(result, 'r', { outcome: 'extracted', run })).toBe(result);
});

it('preserves the escort on a later death, a crash after completion, or a surviving extraction', () => {
  const { save, run } = changeProtection(escortDue(), { kind: 'completeEscort' });
  for (const input of [
    { outcome: 'death', run: { ...run, tick: run.tick + 1 } },
    { outcome: 'interrupted' },
    { outcome: 'extracted', run },
  ] as const) {
    const result = settleRaid(save, 'r', input);
    expect(result.lastSettlement).toMatchObject({ outcome: input.outcome, returned: ['bound', 'first', 'second'], lost: [] });
  }
});

it('rejects an impossible extraction time before the permanent ledger is updated', () => {
  const { save, run } = startRaid(createFreshSave(), departure);
  run.currency.gold = 100;
  run.progress.firstCycleBosses = [1];
  run.progress.allBossesDefeated = [1];
  for (const tick of [0, 180 * 60, 180 * 60 + 238, 220 * 60]) {
    expect(() => settleRaid(save, 'r', { outcome: 'extracted', run: { ...run, tick } })).toThrow();
  }
  expect(save.permanent).toMatchObject({ highestTorment: 1, currency: { gold: 0 } });
});

it('counts a later-cycle boss for achievement 10 without unlocking the next torment', () => {
  const { save, run } = startRaid(createFreshSave(), departure);
  run.tick = 904 * 60;
  run.progress.kills = 4;
  run.progress.firstCycleBosses = [2, 3, 4];
  run.progress.allBossesDefeated = [2, 3, 4, 1];
  const result = settleRaid(save, 'r', { outcome: 'extracted', run });
  expect(result.permanent.achievements.earned).toContain(10);
  expect(result.permanent.highestTorment).toBe(1);
});
