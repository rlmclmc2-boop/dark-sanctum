import { expect, it, vi } from 'vitest';
import { createFreshSave, rollItem, sanctuaryAction, SAVE_KEY, SaveSystemV2, type SanctuaryAction } from '..';

it('rejects array and boxed node IDs before committing a purchase', async () => {
  const save = createFreshSave();
  save.permanent.currency.embers = 80;
  const storage = new Map([[SAVE_KEY, JSON.stringify(save)]]);
  const setItem = vi.fn((key: string, value: string) => { storage.set(key, value); });
  const db = new SaveSystemV2({ getItem: key => storage.get(key) ?? null, setItem },
    { request: (_, __, callback) => callback({}) });
  try {
    expect((await db.open()).status).toBe('valid');
    expect(db.readOnly).toBe(false);
    for (const id of [['bag'], new String('bag')]) {
      const action = { kind: 'buyNode', id } as unknown as SanctuaryAction;
      expect(db.commitSanctuary(action, save.revision, 'purchase')).toBe(false);
      expect(db.snapshot).toEqual(save);
      expect(setItem).not.toHaveBeenCalled();
    }
    expect(db.commitSanctuary({ kind: 'buyNode', id: 'bag' }, save.revision, 'purchase')).toBe(true);
    expect(db.snapshot?.permanent.meta.bag).toBe(1);
    expect(db.snapshot?.permanent.currency.embers).toBe(0);
  } finally {
    await db.release();
  }
});

it('rejects non-primitive Sanctuary IDs and slots without side effects or random draws', () => {
  const save = createFreshSave();
  const item = (uid: string) => rollItem({ uid, rarity: 'gold', slot: 'weapon', iLvl: 6 }, () => 0.2);
  save.permanent.stash = [item('owned'), item('spare')];
  save.permanent.loadout.weapon = 'owned';
  save.permanent.pending = [item('pending')];
  save.permanent.currency = { gold: 2000, shards: 100, embers: 1000, crystals: 10 };
  save.permanent.meta.reforge = 1;
  save.permanent.highestTorment = 3;
  save.permanent.achievements.earned = [1];
  const before = structuredClone(save);
  const rng = vi.fn(() => 0.2);
  for (const wrap of [(s: string) => [s], (s: string) => new String(s)]) {
    const uid = wrap('spare');
    const slot = wrap('weapon');
    const actions = [
      { kind: 'buyNode', id: wrap('bag') },
      { kind: 'pet', id: wrap('pet-4') },
      { kind: 'unlockPet', id: wrap('pet-0') },
      { kind: 'claim', id: wrap('1') },
      { kind: 'claimPending', uid: wrap('pending') },
      { kind: 'equip', uid, slot: 'weapon' },
      { kind: 'equip', uid: 'spare', slot },
      { kind: 'unequip', slot },
      { kind: 'lock', uid, locked: true },
      { kind: 'enhance', uid },
      { kind: 'reforge', uid, index: 0 },
      { kind: 'gamble', uid: wrap('new'), slot: 'weapon' },
      { kind: 'gamble', uid: 'new', slot },
      { kind: 'salvage', uids: [uid], confirmed: true },
    ];
    for (const action of actions) {
      expect(() => sanctuaryAction(save, action as unknown as SanctuaryAction, rng), action.kind).toThrow(RangeError);
    }
  }
  for (const id of [[1], new Number(1), 1, '01', ' 1']) {
    expect(() => sanctuaryAction(save, { kind: 'claim', id } as unknown as SanctuaryAction)).toThrow(RangeError);
  }
  expect(rng).not.toHaveBeenCalled();
  expect(save).toEqual(before);
});
