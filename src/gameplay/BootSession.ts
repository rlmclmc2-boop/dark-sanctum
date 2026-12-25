import { inspectSave, SaveSystemV2, type LockPort, type RaidSimulationReader, type SaveInspection, type StorageLike } from '../systems';

/** The adapter is opened once, before any renderer or controller can observe a save. */
export class BootSession {
  readonly store: SaveSystemV2;
  private reader?: RaidSimulationReader;
  private invalidate?: () => void;
  private initial!: SaveInspection;

  private constructor(storage?: StorageLike, locks?: LockPort, fromHistory = false) {
    // An evicted history entry boots again without pageshow.persisted or a live raid owner.
    // Check under the lock, before open() can turn a foreign marker into an interrupted result.
    const historyLocks: LockPort = {
      request: (name, options, hold) => (locks ?? navigator.locks).request(name, options, lock => {
        if (!lock || this.initial) return hold(lock);
        const observed = inspectSave(storage ?? globalThis.localStorage);
        return hold(observed.status === 'inaccessible' || observed.save?.activeRaid ? null : lock);
      }),
    };
    this.store = new SaveSystemV2(storage, fromHistory ? historyLocks : locks,
      () => this.invalidate?.(), () => this.reader?.() ?? null);
  }

  static async boot(storage?: StorageLike, locks?: LockPort, fromHistory = false) {
    const session = new BootSession(storage, locks, fromHistory);
    try {
      session.initial = await session.store.open();
      return session;
    } catch (error) {
      await session.store.release();
      throw error;
    }
  }

  get status() { return this.initial.status; }

  bind(reader: RaidSimulationReader, invalidate: () => void) {
    if (this.reader) throw new Error('该会话已有战场控制器');
    this.reader = reader;
    this.invalidate = invalidate;
  }

  dispose() {
    this.reader = this.invalidate = undefined;
    return this.store.release();
  }
}
