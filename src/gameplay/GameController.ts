import {
  authorizeCommand, bagUsed, createFreshSave, computeStats, ensure, FixedStepClock, RecentRequestIds, raidRecap, startRaid, unslottedModules, xpNext,
  type AuthorizationState, type RaidEquipmentAction, type SanctuaryRequest,
} from '../systems';
import { ARENAS, ENEMY_DEFS, isSpecial } from '../data';
import type {
  ArenaId, Command, CommandKind, DeepReadonly, GameCommandDispatch, GameSettings, HudSnapshot, RaidRecap, Receipt,
  RecoveryState, SaveDataV2, SessionPhase, Settlement, SpellLink, Torment, V2EnginePorts, Vec2, VolatileRaid, WorldSnapshot,
} from '../types/game';
import { BootSession } from './BootSession';
import { InputController, type InputOptions } from './InputController';
import { RaidSession, type RaidPresentation } from './RaidSession';
import { RandomStreams } from './RandomStreams';
import type { GroundDrop } from './RaidLoot';
import { TutorialDirector, type TutorialVisit } from './TutorialDirector';

type ItemDrop = Extract<GroundDrop, { kind: 'equipment' }>;
type View = {
  save: DeepReadonly<SaveDataV2> | null;
  settlement: DeepReadonly<Settlement> | null;
  run: DeepReadonly<VolatileRaid> | null;
  pendingRequestId: string | null;
};
type Notice = { id: string; message: string; persistent: boolean };

export interface GameControllerOptions {
  engine?: V2EnginePorts & RaidPresentation & {
    setSession?(id: string): void;
    prepare?(assetIds: readonly string[]): Promise<void>;
  };
  onHud?: (hud: HudSnapshot, view?: View, world?: WorldSnapshot | null) => void;
  onWorld?: (world: WorldSnapshot) => void;
  onError?: (error: unknown) => void;
  seed?: () => number;
}

const fresh = createFreshSave();
const randomSeed = () => crypto.getRandomValues(new Uint32Array(1))[0];
function cloneLinks(links: readonly SpellLink[]): SpellLink[] {
  return links.map(l => ({ capacity: l.capacity, slots: l.slots.map(s => ({ uid: s.uid, id: s.id })) }));
}
function cloneRecap(recap: RaidRecap | undefined): RaidRecap | undefined {
  if (!recap) return undefined;
  return {
    durationSeconds: recap.durationSeconds,
    kills: recap.kills,
    causeOfDeath: recap.causeOfDeath,
    secondsToFirstWindow: recap.secondsToFirstWindow,
    unslottedModules: recap.unslottedModules,
    newlyEarnedAchievements: recap.newlyEarnedAchievements.map(a => ({ id: a.id, name: a.name, embers: a.embers })),
  };
}

/** Single writer. Receipt projections never contain an entity or a live storage witness. */
export class GameController implements GameCommandDispatch {
  private readonly sessionId = crypto.randomUUID();
  private readonly store;
  private readonly abort = new AbortController();
  private readonly tutorial = new TutorialDirector();
  private readonly processed = new RecentRequestIds();
  private inputSequence = 0;
  private readonly commerce = new RandomStreams(randomSeed()).stream('sanctuary');
  private save: SaveDataV2 | null;
  private raid?: RaidSession;
  private input?: InputController;
  private clock = new FixedStepClock();
  private state: SessionPhase = 'boot';
  private continuation?: () => void;
  private pickup?: ItemDrop;
  private serial = 0;
  private disposed = false;
  private away = false;
  private graphicsPause?: SessionPhase;
  private releasing?: Promise<void>;
  private readonly notices: Notice[] = [];
  private lastHudTime = -Infinity;
  private recap?: { raidId: string; value: RaidRecap };
  private frameTime = 0;
  private needsView = true;
  private lastFrame?: number;
  private fraction = 0;

  constructor(private readonly session: BootSession, private readonly options: GameControllerOptions = {}) {
    this.store = session.store;
    this.save = this.store.snapshot;
    session.bind(() => this.raid?.simulation(this.state === 'fullBag' ? 'fullBag' :
      this.state === 'paused' ? 'paused' : 'combat', this.pickup) ?? null, this.invalidate);
    this.initialPhase();
    if (typeof window !== 'undefined') {
      const opts = { signal: this.abort.signal };
      window.addEventListener('blur', this.suspend, opts);
      window.addEventListener('focus', this.visibility, opts);
      document.addEventListener('visibilitychange', this.visibility, opts);
      window.addEventListener('pagehide', this.hide, opts);
      window.addEventListener('pageshow', this.show, opts);
    }
  }

  private initialPhase() {
    if (this.save) this.options.engine?.applySettings({ ...this.save.settings });
    if (this.store.isSecondaryTabReadOnly) this.transition('readonly');
    else if (this.store.pendingRequestId) this.transition('committing');
    else if (!this.save) this.transition(this.store.recoveryMode === 'missing' ? 'boot' : 'fault');
    else if (this.save.lastSettlement && this.store.confirmedRequestId === 'settle-' + this.save.lastSettlement.raidId)
      this.transition('result');
    else this.transition('sanctuary');
  }

  get phase() { return this.state; }
  get backlog() { return this.clock.backlog; }

  attachInput(surface: Pick<InputOptions, 'canvas' | 'blinkButton' | 'rect' | 'joystick'>) {
    this.input?.dispose();
    this.input = new InputController({ ...surface, phase: () => this.state,
      move: (direction: Vec2) => this.inputCommand('move', direction),
      blink: () => this.inputCommand('blink'), pause: () => this.inputCommand(this.state === 'paused' ? 'resume' : 'pause'),
      cancel: () => this.raid?.clearInput() });
  }

  private id() { return this.sessionId + ':' + ++this.serial; }

  private inputCommand(kind: CommandKind, payload: Command['payload'] = {}) {
    return this.dispatch({ sessionId: this.sessionId, requestId: this.sessionId + '/' + (this.inputSequence + 1), kind, payload,
      revision: this.save?.revision ?? 0, raidId: this.save?.activeRaid?.raidId ?? null });
  }

  private transition(next: SessionPhase) {
    if (next === this.state && next !== 'boot') return;
    this.state = next;
    this.needsView = true;
    this.input?.clear();
    this.raid?.clearInput();
    if (next === 'combat') {
      this.clock.resume();
      this.lastFrame = undefined;
    } else this.clock.pause();
    this.options.engine?.setPaused(!!this.graphicsPause || (next !== 'combat' && next !== 'sanctuary'));
  }

  private authorization(kind: CommandKind): AuthorizationState {
    const raid = this.raid, minions = raid?.vm.minions;
    return { phase: this.state, sessionId: this.sessionId, save: this.save, run: raid?.run,
      pendingRequestId: this.store.pendingRequestId, processed: this.processed, recoveryMode: this.store.recoveryMode,
      isSecondaryTabReadOnly: this.store.isSecondaryTabReadOnly, readOnly: this.store.readOnly,
      canRecover: this.store.canRecover, levelUpOffer: raid?.offer, candidate: raid?.loot.candidate?.item,
      nearbyUids: kind === 'retryPickup' && raid ? raid.loot.nearby(raid.player.positionXZ, raid.stats.utility) : undefined,
      previousCompilation: raid?.vm.compiled, bonuses: raid?.bonuses,
      fusionActive: minions?.fusionActive, colossusCount: minions?.colossusCount };
  }

  dispatch(command: DeepReadonly<Command>): Receipt {
    const reply = (ok: boolean, reason = '', value?: unknown): Receipt => ({
      requestId: command?.requestId ?? '', revision: this.save?.revision ?? 0, ok, reason, value,
    });
    if (this.disposed || this.away || this.graphicsPause || !command)
      return reply(false, '请求已过期或当前状态不允许');
    const authorization = this.authorization(command.kind);
    const noCharge = command.kind === 'blink' && authorization.run?.blinkCharges === 0;
    if (!authorizeCommand(authorization, command) &&
        !(noCharge && authorizeCommand({ ...authorization, run: { ...authorization.run!, blinkCharges: 1 } }, command)))
      return reply(false, '请求已过期或当前状态不允许');
    // Locally generated pointer events are ordered. Remember one cursor instead of retaining every motion.
    if (command.kind !== 'retry' && command.kind !== 'inspect' && command.kind !== 'previewVolume') {
      if (command.requestId.startsWith(this.sessionId + '/')) {
        if (command.requestId !== this.sessionId + '/' + (this.inputSequence + 1))
          return reply(false, '输入已过期');
        this.inputSequence++;
      } else this.processed.add(command.requestId);
    }
    try {
      const cmd: Command = command.kind === 'move'
        ? {
            sessionId: command.sessionId, raidId: command.raidId, revision: command.revision,
            kind: 'move', requestId: command.requestId,
            payload: { x: Number(command.payload.x), z: Number(command.payload.z) },
          }
        : command.kind === 'blink' || command.kind === 'inspect'
          ? {
              sessionId: command.sessionId, raidId: command.raidId, revision: command.revision,
              kind: command.kind, requestId: command.requestId, payload: {},
            }
          : command.kind === 'previewVolume'
            ? {
                sessionId: command.sessionId, raidId: command.raidId, revision: command.revision,
                kind: 'previewVolume', requestId: command.requestId,
                payload: { volume: Number(command.payload.volume) },
              }
            : structuredClone(command) as Command;
      const soulSwap = cmd.kind === 'swap' && this.raid?.loot.candidate && isSpecial(this.raid.loot.candidate.item.rarity);
      const result = this.apply(cmd);
      if (cmd.kind !== 'move' && cmd.kind !== 'blink' && cmd.kind !== 'inspect' && cmd.kind !== 'previewVolume' &&
        !(cmd.kind === 'choose' && this.state === 'levelUp')) {
        this.uiSound(!result ? 'sfx_ui_error' : cmd.kind === 'pause' ? 'sfx_ui_panel_open' :
          cmd.kind === 'resume' || cmd.kind === 'return' ? 'sfx_ui_panel_close' : 'sfx_ui_click');
      }
      if (cmd.kind !== 'move' && cmd.kind !== 'blink') this.needsView = true;
      this.publish();
      // Restoring a backup can cross several revisions. Publish again outside the UI's synchronous command.
      if ((this.save?.revision ?? 0) > cmd.revision + 1) this.needsView = true;
      return result ? reply(true, soulSwap ? '已魂绑 本件尚未撤出' : '', cmd.kind === 'inspect' ? this.readView() : undefined)
        : reply(false, this.store.reason || '操作未完成，请重试');
    } catch (error) {
      if (command.kind === 'blink' && this.raid?.urgent) this.publish();
      if (!(error instanceof RangeError)) {
        this.options.onError?.(error);
        if (!this.options.onError) throw error;
      }
      return reply(false, error instanceof RangeError ? error.message : '操作未完成');
    }
  }

  private uiSound(id: string) {
    const audio = this.options.engine?.audio;
    if (audio?.playUi) audio.playUi(id);
    else audio?.playSfx(id);
  }

  private apply(cmd: Command): boolean {
    const { kind, payload: p, requestId: id, revision } = cmd;
    switch (kind) {
      case 'inspect': return true;
      case 'previewVolume':
        this.options.engine?.applySettings({ ...(this.save ?? fresh).settings, masterVolume: p.volume as number });
        return true;
      case 'newSave': return this.write(this.store.createNew(true), () => this.initialPhase());
      case 'recover': return this.write(this.store.restoreBackup(true), () => this.initialPhase());
      case 'retry': return this.retry(id);
      case 'return': this.transition('sanctuary'); return true;
      case 'settings': return this.write(this.store.commit({ ...this.save!, settings: p.settings as GameSettings }, revision, id),
        () => this.options.engine?.applySettings({ ...this.save!.settings }));
      case 'tutorial': {
        const tutorial = this.tutorial.command(this.save!.tutorial, p.action as 'skip' | 'replay');
        return this.write(this.store.commit({ ...this.save!, tutorial }, revision, id), () => this.tutorial.reset());
      }
      case 'depart': {
        const departure = startRaid(this.save!, { seed: (this.options.seed ?? randomSeed)(), raidId: crypto.randomUUID(),
          arena: p.arena as ArenaId, torment: p.torment as Torment });
        return this.write(this.store.commit(departure.save, revision, id), () => {
          this.clock = new FixedStepClock();
          this.fraction = 0;
          this.raid = new RaidSession(this.save!, departure.run, this.tutorial, this.options.engine);
          this.options.engine?.setSession?.(departure.run.raidId);
          const { arena, petId } = this.save!.activeRaid!;
          const assets = ['hero-4', petId, ...ARENAS[arena].pool.map(id => ENEMY_DEFS[id].assetId)];
          // The renderer keeps shared prototypes across setSession, and coalesces pending loads.
          void this.options.engine?.prepare?.(assets).catch(error => {
            if (!this.graphicsPause && this.raid?.run.raidId === departure.run.raidId) this.options.onError?.(error);
          });
          this.tutorial.reset();
          this.tutorial.record('depart');
          this.transition('combat');
        });
      }
    }
    if (this.state === 'sanctuary') {
      const action = { ...p, kind, ...(kind === 'gamble' ? { uid: crypto.randomUUID() } : {}) } as SanctuaryRequest;
      return this.write(this.store.commitSanctuary(action, revision, id, this.commerce), () => {
        if (kind === 'salvage') this.tutorial.record('forge');
        if (kind === 'buyNode') this.tutorial.record('stars');
      });
    }
    const raid = this.raid!, run = raid.run;
    switch (kind) {
      case 'move': raid.move(p.x as number, p.z as number); break;
      case 'blink': raid.queueBlink(); break;
      case 'pause': this.transition('paused'); break;
      case 'resume': case 'decline':
        raid.loot.decline();
        this.afterChoice();
        break;
      case 'abandon': return this.settle('abandoned');
      case 'choose': raid.choose(p.index as number); this.afterChoice(); break;
      case 'ban': case 'reroll': raid.roll(kind, p.index as number); break;
      case 'equip': case 'unequip':
        raid.equipment(this.authorization(kind), { ...p, kind } as RaidEquipmentAction);
        break;
      case 'editLinks': raid.edit(p.links as SpellLink[]); break;
      case 'lock': run.items.find(i => i.uid === p.uid)!.locked = p.locked as boolean; break;
      case 'escort': {
        const next = this.store.beginEscort(run.raidId, p.uids as string[], id);
        if (!next) return false;
        raid.run = next;
        break;
      }
      case 'bagStore': case 'bagTake':
        return this.protect(id, () => kind === 'bagStore'
          ? this.store.storeInAlpacaBag(run.raidId, p.uid as string, id)
          : this.store.takeFromAlpacaBag(run.raidId, p.uid as string, id), () => {
            if (raid.loot.candidate && bagUsed(this.save!.activeRaid!, raid.run) < raid.stats.utility.bagCapacity) {
              raid.loot.candidate = undefined;
              this.transition('paused');
            }
          });
      case 'swap': case 'retryPickup': {
        const drop = raid.loot.getItem(p.uid as string);
        ensure(drop, '掉落已失效');
        if (kind === 'retryPickup' && this.full()) {
          raid.loot.candidate = drop;
          this.transition('fullBag');
          return true;
        }
        const after = () => { if (kind === 'swap') this.afterChoice(); };
        return this.equipmentPickup(drop, id, p.replaceUid as string | undefined, after);
      }
      default: return false;
    }
    return true;
  }

  private afterChoice() {
    const raid = this.raid!;
    if (raid.run.pendingChoices.length) {
      const newOffer = !raid.offer;
      if (newOffer) raid.roll();
      this.transition('levelUp');
      if (newOffer) this.uiSound('sfx_level_up');
    } else if (raid.loot.candidate) this.transition('fullBag');
    else this.transition('combat');
  }

  private syncSave() {
    this.save = this.store.snapshot;
    if (this.raid && this.save?.activeRaid) this.raid.save = this.save;
    this.needsView = true;
  }

  /** Resume only the suffix of the accepted action, never re-roll or repeat the combat tick. */
  private write(ok: boolean, accepted: () => void) {
    if (ok) {
      this.syncSave();
      accepted();
    } else if (this.store.pendingRequestId) {
      const previous = this.state;
      this.continuation = () => {
        this.transition(previous === 'combat' ? 'paused' : previous);
        accepted();
      };
      this.transition('committing');
    }
    return ok;
  }

  private retry(id: string) {
    if (!this.store.reconcile(id)) return false;
    this.confirmRetry();
    return true;
  }

  private confirmRetry() {
    this.syncSave();
    const continuation = this.continuation;
    this.continuation = undefined;
    if (continuation) continuation();
    else this.initialPhase();
  }

  private protect(id: string, submit: () => unknown, after: () => void) {
    return this.write(!!submit(), () => {
      const receipt = this.store.confirmedProtection;
      ensure(receipt && receipt.requestId === id, '保护回执不匹配');
      this.raid!.run = receipt.run;
      after();
    });
  }

  private equipmentPickup(drop: ItemDrop, id: string, replaceUid?: string, after = () => {}) {
    const raid = this.raid!;
    if (!isSpecial(drop.item.rarity)) {
      raid.run = raid.loot.acceptOrdinary(this.save!, raid.run, drop, replaceUid);
      after();
      return true;
    }
    this.pickup = drop;
    try {
      return this.protect(id, () => this.store.recordProtectedPickup(raid.run.raidId, drop.uid, id, replaceUid), () => {
        raid.loot.confirm(drop, this.store.confirmedProtection?.displaced);
        this.notice('已魂绑 本件尚未撤出');
        after();
      });
    } finally { this.pickup = undefined; }
  }

  private full() {
    return bagUsed(this.save!.activeRaid!, this.raid!.run) >= this.raid!.stats.utility.bagCapacity;
  }

  private settle(outcome: 'extracted' | 'death' | 'abandoned') {
    const raid = this.raid!;
    this.needsView = true;
    this.publish();
    const before = this.save!;
    const result = this.store.commitRaidSettlement(raid.run.raidId, outcome, outcome === 'abandoned');
    return this.write(!!result, () => {
      const recap = raidRecap(before, this.save!, raid.run);
      if (recap) this.recap = { raidId: raid.run.raidId, value: recap };
      if (this.save!.lastSettlement?.outcome === 'extracted') this.tutorial.record('extract');
      this.options.engine?.setSession?.(this.sessionId);
      this.raid = undefined;
      this.processed.clear();
      this.transition('result');
    });
  }

  private tick() {
    const raid = this.raid!;
    if (!raid.combatTick()) {
      this.automatic(this.settle('death'));
      return;
    }
    this.collect(raid.loot.contacts(raid.player.positionXZ, raid.stats.utility));
  }

  private automatic(ok: boolean) {
    if (!ok && !this.store.pendingRequestId && !this.store.readOnly) {
      this.notice(this.store.reason || '未能核对战场记录', true);
      this.transition('fault');
    }
  }

  private collect(drops: GroundDrop[]) {
    const raid = this.raid!;
    for (const [index, drop] of drops.entries()) {
      if (drop.kind !== 'equipment') raid.collectLoose(drop);
      else if (this.full()) raid.loot.candidate ??= drop;
      else if (isSpecial(drop.item.rarity)) {
        const ok = this.equipmentPickup(drop, this.id());
        if (!ok) {
          this.continueTick(() => this.collect(drops.slice(index + 1)));
          return;
        }
      } else raid.run = raid.loot.acceptOrdinary(this.save!, raid.run, drop);
    }
    const pet = raid.loot.petContact(raid.player.positionXZ, this.save!, raid.run, raid.stats.utility, raid.bodyYaw);
    if (pet?.kind === 'equipment') raid.run = raid.loot.acceptOrdinary(this.save!, raid.run, pet);
    else if (pet) raid.collectLoose(pet);
    if (raid.run.escort?.dueTick === raid.run.tick) {
      const id = this.id();
      if (!this.protect(id, () => this.store.recordEscortComplete(raid.run.raidId, id), () => this.notice('护送完成'))) {
        this.continueTick(() => this.finishTick());
        return;
      }
    }
    this.finishTick();
  }

  private continueTick(resume: () => void) {
    const completed = this.continuation;
    if (!completed) { this.automatic(false); return; }
    this.continuation = () => {
      completed();
      this.transition('combat');
      resume();
      if (this.state === 'combat') this.transition('paused');
    };
  }

  private finishTick() {
    const raid = this.raid!;
    if (raid.advancePortal()) this.automatic(this.settle('extracted'));
    else if (raid.run.pendingChoices.length || raid.loot.candidate) this.afterChoice();
  }

  visit(page: TutorialVisit) {
    if ((page === 'links' && (this.state === 'paused' || this.state === 'fullBag')) ||
      (page !== 'links' && this.state === 'sanctuary' && this.save?.tutorial.step === 5)) this.tutorial.record(page);
  }

  private progressTutorial() {
    if (!this.save?.tutorial.active || this.store.frozen || this.state === 'committing') return;
    const tutorial = this.tutorial.next(this.save.tutorial);
    if (tutorial === this.save.tutorial) return;
    this.automatic(this.write(this.store.commit({ ...this.save, tutorial }, this.save.revision, this.id()), () => {}));
  }

  frame(timestamp: number) {
    if (this.disposed || this.away || this.graphicsPause) return;
    this.frameTime = timestamp;
    this.progressTutorial();
    if (this.state === 'combat') {
      if (this.store.frozen) { this.invalidate(); return; }
      this.fraction += (timestamp - (this.lastFrame ?? timestamp)) * 0.06;
      this.lastFrame = timestamp;
      this.fraction -= this.clock.frame(timestamp, () => this.tick());
      this.progressTutorial();
    }
    const raid = this.raid;
    const world = raid && this.state === 'combat' && (this.options.engine || this.options.onWorld) ? raid.world() : undefined;
    if (world) {
      this.options.engine?.render(world, Math.min(1, Math.max(0, this.fraction)));
      this.options.onWorld?.(world);
    }
    if (this.needsView || raid?.urgent || (this.state === 'combat' && timestamp - this.lastHudTime >= 100))
      this.publish(world);
  }

  private get lastRecap() {
    const receipt = this.save?.lastSettlement;
    return receipt?.recap ?? (this.recap?.raidId === receipt?.raidId ? this.recap?.value : undefined);
  }

  readView(): View {
    const save = structuredClone(this.save);
    const recap = this.lastRecap;
    const receipt = save?.lastSettlement;
    const settlement = receipt && recap ? { ...receipt, recap: structuredClone(recap) } : receipt ?? null;
    return { save, settlement, run: this.raid ? structuredClone(this.raid.run) : null,
      pendingRequestId: this.store.pendingRequestId };
  }

  world(): WorldSnapshot | null { return this.raid?.world() ?? null; }

  private recovery(): RecoveryState | null {
    if (this.save) return null;
    const mode = this.store.recoveryMode ??
      (this.session.status === 'future' || this.session.status === 'inaccessible' ? this.session.status : null);
    return mode ? { mode, canRecover: this.store.canRecover, canCreate: mode === 'missing' && !this.store.readOnly } : null;
  }

  hud(): HudSnapshot {
    const raid = this.raid, run = raid?.run, save = this.save ?? fresh, p = save.permanent;
    const active = save.activeRaid;
    const equipped = run?.equipped ?? p.loadout;
    const stats = raid?.stats ?? computeStats({ meta: p.meta, petId: p.selectedPetId,
      equipment: p.stash.filter(i => Object.values(equipped).includes(i.uid)), bringIn: new Set(Object.values(equipped)) });
    const tick = run?.tick ?? 0;
    const result = this.state === 'result' ? save.lastSettlement : null;
    const unslotted = !run || run.pool.length === 0
      ? { count: 0, categories: { core: 0, summon: 0, trigger: 0, modifier: 0 } }
      : unslottedModules(run);
    return {
      sessionId: this.sessionId, raidId: active?.raidId ?? null, revision: save.revision, phase: this.state, tick,
      hp: run?.hp ?? stats.combat.maxHp, shield: run?.shield ?? 0, level: run?.level ?? 1,
      xp: run?.xp ?? 0, xpNext: xpNext(run?.level ?? 1), blinkCharges: run?.blinkCharges ?? 2,
      stats: { ...stats.combat }, utility: { ...stats.utility }, currency: { ...(run?.currency ?? p.currency) },
      equipped: { ...equipped }, links: cloneLinks(run?.links ?? p.starter),
      tutorial: { ...save.tutorial, stepsDone: [...save.tutorial.stepsDone] },
      unslottedPoolCount: unslotted.count, unslottedCategories: unslotted.categories,
      blinkRejectedTick: raid?.blinkRejectedTick, blinkRejectReason: raid?.blinkRejectReason,
      lastRecap: cloneRecap(this.lastRecap),
      cooldowns: raid?.cooldowns ?? [], arena: active?.arena ?? result?.arena ?? 'crypt',
      torment: active?.torment ?? result?.torment ?? 1, kills: run?.progress.kills ?? 0, elapsedSeconds: tick / 60,
      bagCount: active && run ? bagUsed(active, run) : 0, bagCapacity: stats.utility.bagCapacity,
      volatileCount: run?.items.length ?? 0, protectedCount: active?.protected.length ?? 0,
      minionCount: raid?.vm.minions.used ?? 0, minionCap: stats.combat.maxMinions,
      bossHud: raid?.horde.bossHud() ?? null, portal: raid?.portalView ?? null,
      levelUpOffer: raid?.offer ?? null, fullBagOffer: raid?.loot.offer(raid.run) ?? null,
      toastQueue: this.notices.map(event => ({ ...event })), readOnlyReason: this.store.reason || null,
      recoveryState: this.recovery(), pendingConfirm: null,
    };
  }

  private notice(message: string, persistent = false) {
    this.notices.push({ id: this.id(), message, persistent });
    if (this.notices.length > 8) this.notices.shift();
    this.needsView = true;
  }

  publish(world?: WorldSnapshot) {
    if (this.disposed) return;
    const full = this.needsView;
    this.needsView = false;
    this.lastHudTime = this.frameTime;
    if (this.raid) this.raid.urgent = false;
    this.options.onHud?.(this.hud(), full ? this.readView() : undefined,
      world ?? (full ? this.world() : undefined));
  }

  private readonly invalidate = () => {
    if (this.disposed) return;
    this.continuation = undefined;
    this.raid = undefined;
    this.transition('readonly');
    this.publish();
  };

  private readonly suspend = () => {
    this.input?.clear();
    this.raid?.clearInput();
    if (this.state === 'combat') this.transition('paused');
    this.options.engine?.setPaused(true);
    this.publish();
  };

  pauseForGraphics() {
    this.graphicsPause ??= this.state;
    this.suspend();
  }

  /** Only the recovery dialog's explicit Continue action may release this pause. */
  continueAfterGraphics(): boolean {
    const previous = this.graphicsPause;
    if (!previous || this.disposed || this.away) return false;
    this.graphicsPause = undefined;
    if (previous === 'combat' && this.state === 'paused') this.inputCommand('resume');
    else if (this.state === 'sanctuary') this.options.engine?.setPaused(false);
    return true;
  }

  private flush() {
    const id = this.store.pendingRequestId;
    if (id && !this.store.readOnly) this.retry(id);
    if (this.state === 'combat') this.transition('paused');
    this.progressTutorial();
  }

  private readonly visibility = () => {
    if (document.hidden) {
      this.flush();
      this.suspend();
    } else if (!this.graphicsPause && document.hasFocus() && this.state === 'sanctuary') this.options.engine?.setPaused(false);
  };

  private readonly hide = () => {
    this.flush();
    this.suspend();
    this.away = true;
    this.releasing = this.store.release();
  };

  private readonly show = (event: PageTransitionEvent) => {
    if (event.persisted) void this.restorePage().catch(error => {
      this.invalidate();
      this.options.onError?.(error);
    });
  };

  private async restorePage() {
    await this.releasing;
    if (this.disposed) return;
    const previous = this.save;
    const pending = this.store.pendingRequestId;
    // An observed marker is not a live simulation. Never compete with its cached writer.
    if (this.state === 'readonly' || (!pending && previous?.activeRaid && previous.activeRaid.raidId !== this.raid?.run.raidId)) {
      this.away = false;
      this.invalidate();
      return;
    }
    const same = await this.store.resume();
    if (this.disposed) { await this.store.release(); return; }
    this.away = false;
    const current = this.store.snapshot;
    if (pending && !this.store.readOnly && pending === this.store.pendingRequestId) {
      // A quota failure may still be pending under the reacquired lock.
      this.transition('committing');
    } else if (pending && !this.store.readOnly && !this.store.pendingRequestId
      && (pending === this.store.confirmedRequestId
        || (!current?.activeRaid && current?.lastSettlement && this.store.confirmedRequestId === `settle-${current.lastSettlement.raidId}`))) {
      this.confirmRetry();
    } else if (!same || this.store.readOnly || current?.activeRaid?.raidId !== this.raid?.run.raidId ||
      current?.revision !== previous?.revision ||
      current?.activeRaid?.raidId !== previous?.activeRaid?.raidId || current?.activeRaid?.seq !== previous?.activeRaid?.seq) {
      this.raid = undefined;
      this.continuation = undefined;
      this.syncSave();
      if (this.store.pendingRequestId && !this.store.readOnly) this.transition('committing');
      else if (!this.store.readOnly && !current?.activeRaid && current?.lastSettlement &&
        current.lastSettlement.raidId === previous?.activeRaid?.raidId) this.transition('result');
      else this.transition('readonly');
    }
    if (this.state === 'combat') this.transition('paused');
    if (!this.graphicsPause && this.state === 'sanctuary') this.options.engine?.setPaused(false);
    this.publish();
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.abort.abort();
    this.input?.dispose();
    this.clock.pause();
    this.raid = undefined;
    this.continuation = undefined;
    try { this.options.engine?.dispose(); }
    finally { await this.session.dispose(); }
  }
}
