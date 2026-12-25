import type { ActiveRaidState, LevelUpOfferView, RaidProgress, SaveDataV2, VolatileRaid } from '../types/game';
import { emptyProgress } from './Defaults';

// Only the simulation and its accepted transitions share this identity. A copied
// progress projection cannot start a second history for the same live run.
export type RaidLedger = Pick<ActiveRaidState,'raidId' | 'startRevision' | 'seed' | 'arena' | 'torment'> & {
  offer?: LevelUpOfferView;
};
const ledgers = new WeakMap<RaidProgress,RaidLedger>();
const departures = new WeakMap<ActiveRaidState,RaidLedger>();

export function createRaidProgress(raid: ActiveRaidState) {
  const { raidId,startRevision,seed,arena,torment } = raid;
  const projection = emptyProgress();
  const ledger = { raidId,startRevision,seed,arena,torment };
  ledgers.set(projection,ledger);
  departures.set(raid,ledger);
  return projection;
}

export function departureLedger(raid: ActiveRaidState) {
  const ledger = departures.get(raid);
  if (!ledger || ledger.raidId !== raid.raidId || ledger.startRevision !== raid.startRevision
      || ledger.seed !== raid.seed || ledger.arena !== raid.arena || ledger.torment !== raid.torment)
    throw new RangeError('出征记录已失效');
  return ledger;
}

export function raidLedger(run: VolatileRaid) {
  const ledger = ledgers.get(run.progress);
  if (!ledger || ledger.raidId !== run.raidId) throw new RangeError('局内记录已失效');
  return ledger;
}

export function cloneSaveSnapshot(save: SaveDataV2 | null, ledger?: RaidLedger) {
  const copy = structuredClone(save);
  if (copy?.activeRaid && ledger) departures.set(copy.activeRaid,ledger);
  return copy;
}

/** Copy the public state across a protection transition without copying its authority. */
export function cloneRaidState<T extends { run: VolatileRaid; save?: SaveDataV2 }>(value: T): T {
  const copy = structuredClone(value);
  const ledger = ledgers.get(value.run.progress);
  if (ledger) ledgers.set(copy.run.progress,ledger);
  if (ledger && copy.save?.activeRaid && value.save?.activeRaid && departures.get(value.save.activeRaid) === ledger)
    departures.set(copy.save.activeRaid,ledger);
  return copy;
}
