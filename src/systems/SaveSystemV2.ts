import type { EquipmentItem, RaidOutcome, RecoveryMode, SaveDataV2, Settlement, VolatileRaid } from '../types/game';
import { ensure, sanctuaryAction, sanctuaryCommand, type SanctuaryRequest } from './Sanctuary';
import { createFreshSave } from './Defaults';
import { cloneRaidState, cloneSaveSnapshot, departureLedger, type RaidLedger } from './RaidLedger';
import { changeProtection, settleRaid, startRaid, type ProtectionAction, type SettlementInput } from './ExtractionSystem';
import { readRaidFrame, validateExtraction, validatePickup, type RaidSimulationReader } from './RaidTransitions';
export type { RaidSimulationFrame, RaidSimulationReader } from './RaidTransitions';
import { LEGACY_STORAGE_KEY, LegacySaveV1Schema, migrateLegacySaveV1ToV2 } from './LegacySaveV1';
import { decodeSaveV2, validateSaveDataV2 } from './SaveValidation';
import { RecentRequestIds } from './Commands';

export { authorizeCommand } from './Commands';

export const SAVE_KEY = 'dark-sanctum-save-v2';
export const BACKUP_KEY = 'dark-sanctum-save-v2-backup';
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
export interface LockPort {
  request(name: string, options: { mode: 'exclusive'; ifAvailable: true },
    callback: (lock: unknown) => Promise<void>): Promise<unknown>;
}
export type SaveStatus = 'missing' | 'corrupt' | 'inaccessible' | 'future' | 'valid' | 'legacy' | 'recovery';
export interface SaveInspection {
  status: SaveStatus;
  raw: string | null;
  backup?: string;
  save?: SaveDataV2;
}
function parse(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return null; }
}
function future(value: unknown, version: number) {
  return typeof value === 'object' && value !== null && 'version' in value
    && typeof value.version === 'number' && value.version > version;
}
export function inspectSave(storage: StorageLike): SaveInspection {
  try {
    const raw = storage.getItem(SAVE_KEY);
    if (raw !== null) {
      const save = decodeSaveV2(raw);
      if (save) return { status: 'valid', raw, save };
      if (future(parse(raw),2)) return { status: 'future', raw };
    }
    const backup = storage.getItem(BACKUP_KEY);
    if (backup !== null) {
      if (future(parse(backup),2)) return { status: 'future', raw, backup };
      if (decodeSaveV2(backup)) return { status: raw === null ? 'recovery' : 'corrupt', raw, backup };
      return { status: 'corrupt', raw, backup };
    }
    if (raw !== null) return { status: 'corrupt', raw };
    const legacy = storage.getItem(LEGACY_STORAGE_KEY);
    if (legacy === null) return { status: 'missing', raw: null };
    return { status: LegacySaveV1Schema.decode(legacy) ? 'legacy' : future(parse(legacy),1) ? 'future' : 'corrupt', raw: legacy };
  } catch { return { status: 'inaccessible', raw: null }; }
}
function browserStorage(): StorageLike | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}
function browserLocks(): LockPort | undefined {
  try { return globalThis.navigator?.locks; } catch { return undefined; }
}
async function sourceDigest(raw: string) {
  const bytes = new TextEncoder().encode(raw);
  const hash = await globalThis.crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,'0')).join('');
}
type WritePurpose = 'state' | 'protection' | 'settlement' | 'sanctuary' | 'migration' | 'restore' | 'new';
export interface ProtectionReceipt {
  requestId: string;
  run: VolatileRaid;
  displaced?: EquipmentItem;
}
interface PendingWrite {
  purpose: WritePurpose;
  previous: string | null;
  bytes: string;
  requestId: string;
  backup: boolean;
  protection?: ProtectionReceipt;
  departure?: RaidLedger;
  acceptDrops?: () => void;
}
const unchanged = (a: unknown,b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function validTransition(old: SaveDataV2, next: SaveDataV2, purpose: WritePurpose) {
  if (old.migrationSourceHash !== next.migrationSourceHash || !unchanged(old.legacyHistory,next.legacyHistory)) return false;
  const before = old.activeRaid;
  const after = next.activeRaid;
  if (!before) {
    if (!unchanged(old.lastSettlement,next.lastSettlement)) return false;
    if (!after) return purpose === 'sanctuary' || unchanged(old.permanent,next.permanent);
    if (purpose !== 'state') return false;
    const { save } = startRaid(old,after);
    return unchanged({ ...save, revision: next.revision },next);
  }
  if (!after) return purpose === 'settlement' && next.lastSettlement?.raidId === before.raidId;
  if (!unchanged(old.permanent,next.permanent) || !unchanged(old.lastSettlement,next.lastSettlement)) return false;
  if (purpose !== 'protection') return unchanged(before,after);
  return after.seq === before.seq + 1 && after.volatileCheckpoint.tick >= before.volatileCheckpoint.tick
    && unchanged({ ...before, seq: after.seq, protected: after.protected, volatileCheckpoint: after.volatileCheckpoint },after);
}

/** One instance per browser session. No write access exists until the lock callback starts. */
export class SaveSystemV2 {
  readonly #sessionOwnerToken = Symbol('raid owner');
  #raidOwner: symbol | null = null;
  readonly #readSimulation?: RaidSimulationReader;
  #ledger?: RaidLedger;
  #lastProtection: ProtectionReceipt | null = null;
  #escort: VolatileRaid['escort'] = null;
  #current: SaveDataV2 | null = null;
  #disk: string | null = null;
  #pending: PendingWrite | null = null;
  #unlock?: () => void;
  private lifetime?: Promise<void>;
  #invalidated = false;
  #openedAsObserver = false;
  private acquiring = false;
  private epoch = 0;
  #initial?: SaveInspection;
  #lastRequest = '';
  readonly #appliedRequests = new RecentRequestIds();
  reason = '';

  constructor(private readonly storage = browserStorage(), private readonly locks = browserLocks(),
    private readonly onInvalidate?: () => void, readSimulation?: RaidSimulationReader) {
    this.#readSimulation = readSimulation;
  }

  get snapshot() { return cloneSaveSnapshot(this.#current,this.#ledger); }
  private get hasLock() { return !!this.#unlock && !this.#invalidated && !!this.storage; }
  get isSecondaryTabReadOnly() { return !this.hasLock; }
  get recoveryMode(): RecoveryMode | null {
    const status = this.#initial?.status;
    if (this.#current || !this.hasLock) return null;
    return status === 'corrupt' || status === 'recovery' || status === 'missing' ? status : null;
  }
  get canRecover() {
    return !!this.recoveryMode && !this.#pending && !!this.#initial?.backup && !!decodeSaveV2(this.#initial.backup);
  }
  get readOnly() {
    return !this.hasLock || (!this.#current && !!this.#initial && !this.recoveryMode && this.#initial.status !== 'legacy');
  }
  get pendingRequestId() { return this.#pending?.requestId ?? null; }
  get confirmedRequestId() { return this.#lastRequest; }
  get retainedRequestCount() { return this.#appliedRequests.size; }
  get frozen() {
    return this.readOnly || !!this.#pending || !this.#current ||
      (!!this.#current.activeRaid && this.#raidOwner !== this.#sessionOwnerToken);
  }
  /** Also available after a quota or readback retry. Apply the run only for the matching request. */
  get confirmedProtection() { return this.#lastProtection && cloneRaidState(this.#lastProtection); }

  private fail(message: string): false { this.reason = message; return false; }
  private invalidate() {
    this.#invalidated = true;
    this.#raidOwner = null;
    this.reason = '存档已变化或写锁已丢失，请重新核对';
    this.onInvalidate?.();
  }
  private readonly storageChanged = (event: StorageEvent) => {
    if (event.key === null || event.key === SAVE_KEY || event.key === BACKUP_KEY) this.invalidate();
  };

  async acquire(): Promise<boolean> {
    if (this.#initial) {
      if (this.#unlock) return false;
      await this.resume();
      return this.hasLock;
    }
    return this.#acquireLock();
  }
  async #acquireLock(): Promise<boolean> {
    if (this.#unlock || this.acquiring || !this.storage || !this.locks) return this.fail('无法取得独占写锁，当前只读');
    this.acquiring = true;
    const token = ++this.epoch;
    return new Promise<boolean>(resolve => {
      const denied = () => {
        if (token === this.epoch) {
          this.acquiring = false;
          if (this.#unlock) { this.invalidate(); this.release(); }
          else this.reason = '另一页面持有写锁或此环境不支持写锁，当前只读';
        }
        resolve(false);
      };
      try {
        this.lifetime = this.locks!.request(SAVE_KEY, { mode: 'exclusive', ifAvailable: true }, async lock => {
          if (!lock || token !== this.epoch) { denied(); return; }
          this.acquiring = false;
          this.#invalidated = false;
          globalThis.addEventListener?.('storage',this.storageChanged);
          await new Promise<void>(release => { this.#unlock = release; resolve(true); });
        }).then(denied,denied);
      } catch { denied(); }
    });
  }
  release(): Promise<void> {
    ++this.epoch;
    this.acquiring = false;
    globalThis.removeEventListener?.('storage',this.storageChanged);
    this.#unlock?.();
    this.#unlock = undefined;
    return this.lifetime ?? Promise.resolve();
  }
  /** On BFCache return only the same, byte-identical session may continue. */
  async resume(): Promise<boolean> {
    if (!this.#initial) return false;
    if (this.#openedAsObserver) {
      // A cached observer can refresh its projection, but never compete with the returning writer.
      const observed = this.storage && inspectSave(this.storage);
      if (observed?.save) {
        this.#current = observed.save;
        this.#disk = observed.raw;
      }
      return false;
    }
    if (!await this.#acquireLock()) return false;
    try {
      const bytes = this.storage!.getItem(SAVE_KEY);
      if (this.#pending && (bytes === this.#pending.previous || bytes === this.#pending.bytes)) {
        const recovery = this.#pending.purpose === 'settlement' || this.#pending.purpose === 'restore';
        return this.reconcile(this.#pending.requestId) && !recovery;
      }
      if (!this.#pending) {
        const previous = this.#current?.activeRaid;
        const owned = this.#raidOwner === this.#sessionOwnerToken;
        if (this.#current && bytes === this.#disk && (!previous || owned)) return true;
        const observed = bytes && decodeSaveV2(bytes);
        if (observed && !observed.activeRaid && previous && observed.lastSettlement?.raidId === previous.raidId) {
          this.#raidOwner = null;
          this.#ledger = undefined;
          this.#lastProtection = null;
          this.#escort = null;
          this.#appliedRequests.clear();
          this.#current = observed;
          this.#disk = bytes;
          return false; // Another page already settled this world.
        }
        if (!this.#current && this.recoveryMode && unchanged(inspectSave(this.storage!),this.#initial)) return true;
      }
      this.invalidate();
      await this.release();
      return false;
    } catch {
      this.invalidate();
      await this.release();
      return false;
    }
  }

  async open(): Promise<SaveInspection> {
    if (this.#pending || this.#current || this.#initial) throw new Error('该会话已经引导');
    if (!this.#unlock) await this.#acquireLock();
    this.#openedAsObserver = !this.hasLock;
    const initial = this.#initial = this.storage ? inspectSave(this.storage) : { status: 'inaccessible' as const, raw: null };
    if (initial.status === 'valid' && initial.save) {
      this.#current = structuredClone(initial.save);
      this.#disk = initial.raw;
      const raid = this.#current.activeRaid;
      if (raid && this.hasLock) this.#finish(raid.raidId,{ outcome:'interrupted' });
    } else if (initial.status === 'legacy' && initial.raw && !this.readOnly) {
      try {
        const hash = await sourceDigest(initial.raw);
        const migrated = migrateLegacySaveV1ToV2(initial.raw, hash);
        this.#persist(migrated,0,'migration','migration');
      } catch { this.fail('无法安全迁移旧存档，原文已保留'); }
    } else if (initial.status !== 'missing' && this.hasLock) {
      this.fail('存档需要恢复，请保留原文并核对版本');
    }
    if (this.#pending) return { status: 'recovery', raw: this.#disk };
    return this.#current ? { status: 'valid', raw: this.#disk, save: this.snapshot! } : structuredClone(initial);
  }
  createNew(confirmed = false): boolean {
    if (confirmed !== true || this.recoveryMode !== 'missing' || this.#pending) return this.fail('无法新建或尚未确认');
    return this.#persist(createFreshSave(),0,'new','new');
  }
  restoreBackup(confirmed: boolean): boolean {
    const initial = this.#initial;
    if (confirmed !== true || !this.hasLock || this.#current || this.#pending || !initial?.backup ||
      (initial.status !== 'recovery' && initial.status !== 'corrupt')) return this.fail('无法恢复或尚未确认');
    const save = decodeSaveV2(initial.backup);
    if (!save) return this.fail('恢复副本损坏');
    try {
      if (this.storage!.getItem(SAVE_KEY) !== initial.raw || this.storage!.getItem(BACKUP_KEY) !== initial.backup)
        return this.fail('恢复来源已变化');
      this.#pending = { purpose: 'restore', previous: initial.raw, bytes: initial.backup, requestId: 'restore', backup: false };
      return this.#writePending();
    } catch { return this.fail('无法读取恢复副本'); }
  }

  /** Candidate is based on expectedRevision. Only this adapter advances it. */
  commit(candidate: SaveDataV2, expectedRevision: number, requestId = 'commit-' + (expectedRevision + 1)): boolean {
    if (this.frozen) return this.fail('尚未取得可写存档');
    return this.#persist(candidate,expectedRevision,requestId,'state');
  }

  commitSanctuary(action: SanctuaryRequest, expectedRevision: number, requestId: string, rng?: () => number): boolean {
    if (this.frozen || !this.#current || this.#current.revision !== expectedRevision ||
        typeof requestId !== 'string' || !requestId.trim() || this.#appliedRequests.has(requestId)) return this.fail('圣所请求重复或已失效');
    try {
      const candidate = sanctuaryAction(this.#current,sanctuaryCommand(action),rng);
      return this.#persist(candidate,expectedRevision,requestId,'sanctuary');
    } catch (error) { return this.fail(error instanceof RangeError ? error.message : '圣所操作无效'); }
  }

  #persist(candidate: SaveDataV2, expectedRevision: number, requestId: string, purpose: WritePurpose,
    protection?: ProtectionReceipt, acceptDrops?: () => void): boolean {
    if (this.readOnly || this.#pending || !this.#initial || !requestId.trim()) return this.fail('当前只读或有未确认写入');
    try {
      if (candidate.revision !== expectedRevision || expectedRevision !== (this.#current?.revision ?? 0))
        return this.fail('存档版本不符');
      const next = { ...candidate, revision: expectedRevision + 1 };
      if (!validateSaveDataV2(next)) return this.fail('存档校验失败');
      const bytes = JSON.stringify(next);
      const decoded = decodeSaveV2(bytes);
      if (!decoded) return this.fail('存档序列化复验失败');
      if (this.#current) {
        if (!validTransition(this.#current,decoded,purpose)) return this.fail('存档局次或账目变更无效');
      } else {
        const fresh = inspectSave(this.storage!);
        if (fresh.status !== this.#initial.status || fresh.raw !== this.#initial.raw || fresh.backup !== this.#initial.backup ||
          !((purpose === 'new' && fresh.status === 'missing' && unchanged(candidate,createFreshSave())) ||
            (fresh.status === 'legacy' && fresh.raw && candidate.migrationSourceHash && purpose === 'migration'
              && unchanged(candidate,migrateLegacySaveV1ToV2(fresh.raw,candidate.migrationSourceHash)))))
          return this.fail('不能覆盖现有存档');
      }
      // Preserve the candidate before the final disk check, even if that read throws.
      const previous = this.#disk;
      const departure = !this.#current?.activeRaid && candidate.activeRaid ? departureLedger(candidate.activeRaid) : undefined;
      this.#pending = { purpose, previous, bytes, requestId, backup: this.#disk !== null, protection, departure, acceptDrops };
      const raw = this.storage!.getItem(SAVE_KEY);
      // Exact prior bytes bind revision, raid ID and seq to the last validated snapshot.
      if (raw !== previous) { this.#pending = null; this.invalidate(); return false; }
      return this.#writePending();
    } catch { return this.fail('无法读取或序列化存档'); }
  }

  #publish(raw: string | null): boolean {
    const pending = this.#pending;
    if (!pending || raw !== pending.bytes) return this.fail('写入结果未知，请核对后重试');
    const save = decodeSaveV2(raw);
    if (!save) return this.fail('写后校验失败');
    if (pending.purpose === 'state' && !this.#current?.activeRaid && save.activeRaid) {
      this.#raidOwner = this.#sessionOwnerToken;
      this.#ledger = pending.departure;
    }
    if (!save.activeRaid) { this.#raidOwner = null; this.#ledger = undefined; }
    pending.acceptDrops?.();
    if (!save.activeRaid || pending.protection && !pending.protection.run.escort) this.#escort = null;
    this.#lastProtection = pending.protection ?? null;
    this.#current = save;
    this.#disk = raw;
    this.#lastRequest = pending.requestId;
    if (pending.purpose === 'settlement') this.#appliedRequests.clear();
    else if (pending.purpose === 'sanctuary' || pending.purpose === 'protection') this.#appliedRequests.add(pending.requestId);
    this.#pending = null;
    this.reason = '';
    if (pending.purpose === 'restore' && save.activeRaid) {
      return !!this.#finish(save.activeRaid.raidId,{outcome:'interrupted'},pending.requestId);
    }
    return true;
  }
  #writePending(): boolean {
    const write = this.#pending!;
    const storage = this.storage!;
    try {
      if (write.backup && write.previous !== null) {
        storage.setItem(BACKUP_KEY,write.previous);
        if (storage.getItem(BACKUP_KEY) !== write.previous) return this.fail('备份回读不一致');
      }
      storage.setItem(SAVE_KEY,write.bytes);
      return this.#publish(storage.getItem(SAVE_KEY));
    } catch { return this.fail('存储访问或容量不足，写入尚未确认'); }
  }
  reconcile(requestId: string): boolean {
    if (!this.hasLock || !this.#pending || requestId !== this.#pending.requestId) return this.fail('没有匹配的待核对请求');
    try {
      const raw = this.storage!.getItem(SAVE_KEY);
      if (raw === this.#pending.bytes) return this.#publish(raw);
      if (raw !== this.#pending.previous) return this.fail('主档与请求不符，请保留原文恢复');
      if (this.#pending.purpose === 'new' && inspectSave(this.storage!).status !== 'missing')
        return this.fail('不能覆盖现有存档');
      return this.#writePending();
    } catch { return this.fail('无法核对写入结果'); }
  }
  recordProtectedPickup(raidId: string, uid: string, requestId: string, replaceUid?: string) {
    return this.#transfer(raidId,requestId,{kind:'pickup',uid,replaceUid});
  }
  storeInAlpacaBag(raidId: string, uid: string, requestId: string) {
    return this.#transfer(raidId,requestId,{kind:'bagStore',uid});
  }
  takeFromAlpacaBag(raidId: string, uid: string, requestId: string) {
    return this.#transfer(raidId,requestId,{kind:'bagTake',uid});
  }
  /** Volatile until the due tick. The session keeps only a witness to the accepted start. */
  beginEscort(raidId: string, uids: readonly string[], requestId: string): VolatileRaid | null {
    try {
      ensure(!this.frozen && this.#current && !this.#escort && typeof requestId === 'string' && requestId.trim()
        && !this.#appliedRequests.has(requestId) && Array.isArray(uids), '护送请求重复或已失效');
      const { frame,run,dead } = readRaidFrame(this.#current,raidId,this.#readSimulation,this.#ledger);
      ensure(!dead && frame.phase !== 'combat', '请在暂停时安排护送');
      const acceptDrops = validatePickup(this.#current,frame);
      const next = changeProtection({save:this.#current,run},{kind:'escort',uids:[...uids]}).run;
      acceptDrops();
      this.#escort = structuredClone(next.escort);
      this.#appliedRequests.add(requestId);
      return next;
    } catch (error) {
      this.fail(error instanceof RangeError ? error.message : '护送请求无效');
      return null;
    }
  }
  recordEscortComplete(raidId: string, requestId: string) {
    return this.#transfer(raidId,requestId,{kind:'completeEscort'});
  }
  #transfer(raidId: string, requestId: string, action:
    | { kind:'pickup'; uid:string; replaceUid?:string }
    | Extract<ProtectionAction,{kind:'bagStore'|'bagTake'|'completeEscort'}>): ProtectionReceipt | null {
    try {
      ensure(!this.frozen && this.#current && typeof requestId === 'string' && requestId.trim()
        && !this.#appliedRequests.has(requestId), '保护请求重复或已失效');
      const { frame,run,dead } = readRaidFrame(this.#current,raidId,this.#readSimulation,this.#ledger);
      ensure(!dead && unchanged(run.escort,this.#escort), '阵亡或护送记录已失效');
      if (action.kind === 'pickup') {
        ensure(typeof action.uid === 'string' && action.uid.trim() &&
          (action.replaceUid === undefined ? frame.phase !== 'fullBag' : frame.phase === 'fullBag'), '拾取目标或状态无效');
      } else {
        ensure(action.kind === 'completeEscort' ? frame.phase === 'combat' : frame.phase !== 'combat', '当前不能操作宠物');
      }
      const acceptDrops = validatePickup(this.#current,frame,action.kind === 'pickup' ? action.uid : undefined);
      const change = changeProtection({ save:this.#current,run }, action.kind === 'pickup'
        ? {kind:'pickup',item:frame.pickup!.item,replaceUid:action.replaceUid} : action);
      ensure(change.persistent, '保护账没有变化');
      const receipt = { requestId,run:change.run,displaced:change.displaced };
      return this.#persist(change.save,this.#current.revision,requestId,'protection',receipt,acceptDrops) ? this.confirmedProtection : null;
    } catch (error) {
      this.fail(error instanceof RangeError ? error.message : '保护请求无效');
      return null;
    }
  }
  commitRaidSettlement(raidId: string, outcome: Exclude<RaidOutcome,'interrupted'>, confirmed = false): Settlement | null {
    if (this.#current?.lastSettlement?.raidId === raidId) return structuredClone(this.#current.lastSettlement);
    try {
      ensure(!this.frozen && this.#current && ['death','abandoned','extracted'].includes(outcome), '当前不能结算');
      const { frame,run,dead } = readRaidFrame(this.#current,raidId,this.#readSimulation,this.#ledger);
      if (!dead) {
        ensure(unchanged(run.escort,this.#escort), '护送记录已失效');
        if (outcome === 'extracted') validateExtraction(this.#current,frame);
        else ensure(outcome === 'abandoned' && confirmed === true && frame.phase !== 'combat', '尚未确认放弃本局');
      }
      return this.#finish(raidId,{ outcome:dead ? 'death' : outcome,run,playerDead:dead });
    } catch (error) {
      this.fail(error instanceof RangeError ? error.message : '结算请求无效');
      return null;
    }
  }
  /** Existing callers may retrieve receipts, but never supply a replacement simulation or force recovery. */
  settle(raidId: string, input: SettlementInput | RaidOutcome): Settlement | null {
    if (this.#current?.lastSettlement?.raidId === raidId) return structuredClone(this.#current.lastSettlement);
    if (typeof input !== 'string' || input === 'interrupted') { this.fail('结算需要当前模拟记录'); return null; }
    return this.commitRaidSettlement(raidId,input);
  }
  #finish(raidId: string, input: SettlementInput, requestId = 'settle-' + raidId): Settlement | null {
    if (!this.hasLock || !this.#current || this.#pending) { this.fail('当前不能结算'); return null; }
    try {
      const next = settleRaid(this.#current,raidId,input);
      return this.#persist(next,this.#current.revision,requestId,'settlement') ? this.snapshot!.lastSettlement : null;
    } catch { this.fail('结算局次或战果无效'); return null; }
  }
}
