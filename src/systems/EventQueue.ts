import type { CastFlags, CastIdentity } from '../types/spells';
export type { CastFlags, CastIdentity } from '../types/spells';

/** Fixed simulation units. For computed durations pass a numerator and denominator
 * in the same units, e.g. durationTicks(baseMs * (100 - cdr), 100000). */
export function durationTicks(seconds: number, denominator = 1): number {
  if (!Number.isFinite(seconds) || seconds < 0 || !Number.isSafeInteger(denominator) || denominator < 1)
    throw new RangeError('无效的时长');
  const [coefficient, power = '0'] = seconds.toString().split('e');
  const decimals = (coefficient.split('.')[1]?.length ?? 0) - Number(power);
  const numerator = BigInt(coefficient.replace('.', '')) * 60n * 10n ** BigInt(Math.max(0, -decimals));
  const divisor = BigInt(denominator) * 10n ** BigInt(Math.max(0, decimals));
  const ticks = Number((numerator + divisor - 1n) / divisor);
  if (!Number.isSafeInteger(ticks)) throw new RangeError('时长超过上限');
  return ticks;
}

export class FixedStepClock {
  private previous: number | null = null;
  private credit = 0;
  private paused = false;
  private elapsed = 0;

  get tick(): number { return this.elapsed; }
  get backlog(): number { return Math.floor(this.credit / 1_000_000); }

  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; this.previous = null; }

  /** Absolute foreground timestamp in milliseconds. Never discard accumulated steps. */
  frame(nowMs: number, simulate: (tick: number) => void): number {
    if (this.paused) return 0;
    // Quantize after converting to millionths of a tick. Rounding the
    // timestamp to microseconds first makes a 60 Hz clock alternate 0/2.
    const now = Math.round(nowMs * 60_000);
    if (!Number.isSafeInteger(now) || now < (this.previous ?? 0)) throw new RangeError('时钟倒退');
    this.credit += now - (this.previous ?? now);
    this.previous = now;
    let count = 0;
    while (!this.paused && count < 5 && this.credit >= 1_000_000) {
      this.credit -= 1_000_000;
      simulate(this.elapsed++);
      count++;
    }
    return count;
  }
}

/** Use only on a new causal edge. Movement, hit, pulse, expiry and fusion
 * keep the prior identity. A minion's next attack only changes castId. */
export function forkCast(parent: CastIdentity, castId: string, flags: CastFlags = {}): CastIdentity | null {
  if (parent.depth >= 4) return null;
  const originFlags = { ...parent.originFlags, ...flags,
    duoMask: (parent.originFlags.duoMask ?? 0) | (flags.duoMask ?? 0) };
  return { ...parent, castId, depth: parent.depth + 1, originFlags };
}

export const COMBAT_PHASES = [
  'expiry', 'spawn', 'move', 'attack', 'collision', 'reaction', 'death', 'loot', 'fusion', 'extraction', 'choice',
] as const;
type Phase = typeof COMBAT_PHASES[number];
export interface CombatEvent<P> extends CastIdentity {
  dueTick: number;
  phase: Phase;
  seq: number;
  targetId: string | null;
  payload: P;
}
type Request<P> = Omit<CombatEvent<P>, 'seq'>;
type Work = 'optional' | 'cast' | 'settlement';
type Entry<P> = { kind: Work; event: CombatEvent<P>; continuation?: boolean };
type Credit = { tick: number; events: number; casts: number };
interface Root<P> {
  references: number;
  pending: number;
  continuations: number;
  settlement: Map<number, CombatEvent<P>[]>;
  window: Credit[];
  events: number;
  casts: number;
}
interface Batch<P> {
  optional: number;
  phases: Entry<P>[][];
  settlementRoots: Set<string>;
}

/** Single-owner, integer-tick queue. Each live root owns one settlement packet
 * for all of its accepted entities. Its due actions are indexed alongside
 * optional events so interleaved roots retain global phase and sequence order.
 * Actions inside packets don't consume optional-event or derived-cast credit. */
export class EventQueue<P> {
  private readonly roots = new Map<string, Root<P>>();
  private readonly retired = new Set<string>();
  private readonly calendar = new Map<number, Batch<P>>();
  private serial = 0;
  private phase = -1;
  private now = 0;
  private optional = 0;
  private continuationRoot: string | null = null;
  readonly rejected = { root: 0, depth: 0, queue: 0, tick: 0, pending: 0, events: 0, casts: 0, samePhase: 0 };

  get tick(): number { return this.now; }
  get activeRoots(): number { return this.roots.size; }
  get reservedSize(): number { return this.optional + this.roots.size; }

  openRoot(rootCastId: string): boolean {
    if (!rootCastId || this.roots.has(rootCastId) || this.retired.has(rootCastId)
        || this.roots.size + this.retired.size >= 1024) return this.reject('root');
    this.roots.set(rootCastId, { references: 1, pending: 0, continuations: 0,
      settlement: new Map(), window: [], events: 0, casts: 0 });
    return true;
  }

  /** Live descendants such as a permanent attacker hold references independently
   * of the event budget. Queued work keeps roots alive after the owner releases. */
  retain(rootCastId: string): void { this.lookup(rootCastId).references++; }
  release(rootCastId: string): void {
    const root = this.lookup(rootCastId);
    if (root.references === 0) throw new RangeError('重复释放施法来源');
    root.references--;
    this.collect(rootCastId, root);
  }

  private collect(id: string, root: Root<P>): void {
    if (!root.references && !root.pending && !root.settlement.size) {
      this.roots.delete(id);
      // A reservation already consumed this tick may only be reused on the next tick.
      this.retired.add(id);
    }
  }
  private lookup(id: string): Root<P> {
    const root = this.roots.get(id);
    if (!root) throw new RangeError('无效的施法来源');
    return root;
  }
  private reject(reason: keyof EventQueue<P>['rejected']): false {
    this.rejected[reason]++;
    return false;
  }

  enqueue(input: Request<P>, kind: Work = 'optional', castCount = 1): boolean {
    const root = this.lookup(input.rootCastId);
    if (kind === 'cast' && (!Number.isSafeInteger(castCount) || castCount <= 0)) throw new RangeError('无效的施法次数');
    if (!Number.isInteger(input.depth) || input.depth < 0 || input.depth > 4) return this.reject('depth');
    let dueTick = input.dueTick;
    let phase = COMBAT_PHASES.indexOf(input.phase);
    if (!Number.isSafeInteger(dueTick) || dueTick < this.now || phase < 0) throw new RangeError('无效的事件时刻');
    if (dueTick === this.now && phase < this.phase) {
      if (kind === 'settlement') phase = this.phase;
      else dueTick++;
    }
    // A callback can append a final ordered packet to its current phase.
    // That packet must iterate its effects directly. It may still schedule
    // later phases (e.g. deaths) even when the continuation budget is full.
    const continuation = kind === 'settlement' && dueTick === this.now && phase === this.phase;
    if (continuation) {
      if (this.continuationRoot === input.rootCastId || root.continuations >= 1024) return this.reject('samePhase');
      root.continuations++;
    }
    const batch: Batch<P> = this.calendar.get(dueTick) ?? {
      optional: 0, phases: COMBAT_PHASES.map(() => []), settlementRoots: new Set(),
    };
    if (kind !== 'settlement') {
      if (batch.optional >= 3072) return this.reject('tick');
      if (this.optional >= 12288) return this.reject('queue');
      if (root.pending >= 255) return this.reject('pending'); // One slot belongs to the settlement packet.
      while (root.window.length && root.window[0].tick <= this.now - 60) {
        const old = root.window.shift()!;
        root.events -= old.events;
        root.casts -= old.casts;
      }
      if (root.events >= 2048) return this.reject('events');
      if (kind === 'cast' && root.casts + castCount > 128) return this.reject('casts');
      let credit = root.window.at(-1);
      if (credit?.tick !== this.now) {
        credit = { tick: this.now, events: 0, casts: 0 };
        root.window.push(credit);
      }
      if (kind === 'cast') { root.casts += castCount; credit.casts += castCount; }
      root.events++;
      credit.events++;
      root.pending++;
      batch.optional++;
      this.optional++;
    }
    const event = { ...input, dueTick, phase: COMBAT_PHASES[phase], seq: this.serial++,
      originFlags: { ...input.originFlags } };
    if (kind === 'settlement') {
      const actions = root.settlement.get(dueTick) ?? [];
      root.settlement.set(dueTick, actions);
      batch.settlementRoots.add(event.rootCastId);
      // During a drain, all previously accepted actions are already indexed.
      // New actions have a larger sequence than anything in their phase.
      if (dueTick === this.now && this.phase !== -1) batch.phases[phase].push({ kind, event, continuation });
      else actions.push(event);
    } else {
      batch.phases[phase].push({ kind, event });
    }
    this.calendar.set(dueTick, batch);
    return true;
  }

  /** Events appended in the current phase run after earlier admissions. Past
   * optional phases roll forward one tick. No recursive event dispatch. */
  step(consume: (event: Readonly<CombatEvent<P>>) => void): void {
    if (this.phase !== -1) throw new Error('战斗事件禁止递归处理');
    const batch = this.calendar.get(this.now);
    if (batch) {
      // Materialize only the actions due now. Each root keeps its packet
      // reservation until all actions and any newly created deaths finish.
      if (batch.settlementRoots.size) {
        for (const id of batch.settlementRoots) {
          for (const event of this.lookup(id).settlement.get(this.now)!) {
            batch.phases[COMBAT_PHASES.indexOf(event.phase)].push({ kind: 'settlement', event });
          }
        }
        for (const phase of batch.phases) phase.sort((a, b) => a.event.seq - b.event.seq);
      }
      for (this.phase = 0; this.phase < batch.phases.length; this.phase++) {
        for (const { kind, event, continuation } of batch.phases[this.phase]) {
          const root = this.lookup(event.rootCastId);
          this.continuationRoot = continuation ? event.rootCastId : null;
          consume(event);
          if (kind !== 'settlement') { root.pending--; this.optional--; }
          this.collect(event.rootCastId, root);
        }
      }
      for (const id of batch.settlementRoots) {
        const root = this.lookup(id);
        root.settlement.delete(this.now);
        root.continuations = 0;
        this.collect(id, root);
      }
      this.calendar.delete(this.now);
      this.phase = -1;
      this.continuationRoot = null;
    }
    this.retired.clear();
    this.now++;
  }
}
