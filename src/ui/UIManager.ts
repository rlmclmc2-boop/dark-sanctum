import type {
  Command, CommandKind, DeepReadonly, EquipmentItem, FloatingTextEvent, GameCommandDispatch, HudSnapshot,
  Receipt, SaveDataV2, VolatileRaid, WorldSnapshot,
} from '../types/game';
import { isSpecial } from '../data';
import { CombatModals } from './CombatModals';
import { HudOverlay } from './HudOverlay';
import { SanctuaryUI, type SanctuaryPreview } from './SanctuaryUI';
import { SpellEditor } from './SpellEditor';
import { button, el, itemName, type Confirmation, type UIContext } from './shared';

export type TutorialPage = 'links' | 'forge' | 'stars';
/** Optional sanctuary hook. Order independent: absent until the sanctuary owner lands it. */
type Landing = { landOnReturn?: (permanent: DeepReadonly<SaveDataV2>['permanent']) => void };

/** The HUD is a small, high-frequency stream. Inventory and settings are separate read projections. */
export interface UIProjection {
  save: DeepReadonly<SaveDataV2> | null;
  run?: DeepReadonly<VolatileRaid> | null;
  pendingRequestId?: string | null;
}
export interface UIManagerOptions {
  root: HTMLElement;
  commands: GameCommandDispatch;
  readView?: () => UIProjection;
  externalMovement?: boolean;
  project?: Parameters<HudOverlay['setProjector']>[0];
  /** Reports tutorial pages the player actually sees. The controller gates by state and step. */
  visit?: (page: TutorialPage) => void;
}

interface Pending {
  command: Command;
  phase: HudSnapshot['phase'];
  candidate?: string;
  seq?: number;
  confirmation: Confirmation;
  accept?: () => void;
  origin: HTMLElement | null;
}
interface Frame { hud: HudSnapshot; view?: UIProjection; world?: WorldSnapshot | null }
const accepted: Partial<Record<CommandKind, string>> = {
  settings: '设置已保存', equip: '装备已穿戴', unequip: '装备已卸下', unlockPet: '宠物已解锁', pet: '出征宠物已更新',
  editLinks: '法阵编排已生效', lock: '装备锁定状态已更新', claimPending: '装备已入仓', buyNode: '星图节点已升级',
  enhance: '强化成功', salvage: '回收完成', reforge: '重铸完成，已保留锁定词条', gamble: '定向赌博完成',
  claim: '已领取纪事奖励', bagStore: '已移入安全袋，阵亡后仍保留', bagTake: '已取回装备，安全袋保护已解除',
  escort: '护送已开始，继续战斗满 10 秒后送达', swap: '已交换，换出的装备留在脚下', recover: '备份已恢复', newSave: '已新建存档',
};
const controls = 'button:not(:disabled),select:not(:disabled),input:not(:disabled),[tabindex="0"]';
const scrollables = '[data-scroll],.ds-work,.ds-pair,.ds-scroll,.ds-summary';
const stale = '状态已变更，请重新确认';

export function blockCombatActivation(phase: HudSnapshot['phase'] | undefined, key: string, sinceResult: number) {
  if (key !== ' ' && key !== 'Enter') return false;
  return (phase === 'levelUp' && key === ' ') ||
    ((phase === 'result' || phase === 'sanctuary') && sinceResult < 600);
}

export function salvageWarning(uids: unknown, stash: readonly DeepReadonly<EquipmentItem>[]) {
  if (!Array.isArray(uids)) return '';
  const requested = new Set(uids);
  const enhanced = stash.filter(item => requested.has(item.uid) && item.rank > 0);
  return enhanced.length ? `将永久销毁 ${enhanced.length} 件已强化装备，最高 +${Math.max(...enhanced.map(i => i.rank))}。强化金币不返还。` : '';
}

const hasBadNoticeChar = (text: string) => {
  if (/[a-zA-Z]{4,}|_/.test(text)) return true;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 183 || code === 8212) return true;
  }
  return false;
};
const notice = (message: string, fallback: string) =>
  /[\u3400-\u9fff]/u.test(message) && !hasBadNoticeChar(message) ? message : fallback;

function bookmark(root: HTMLElement) {
  const current = document.activeElement;
  const path = current instanceof HTMLElement && root.contains(current) ? current : null;
  const index = [...root.querySelectorAll(controls)].findIndex(n => n === path);
  const tab = root.querySelector('[aria-current=page]')?.textContent;
  const scroll = new Map<string, number>();
  root.querySelectorAll<HTMLElement>(scrollables).forEach((node, i) => {
    if (node.scrollTop) scroll.set(node.dataset.scroll || node.className + i, node.scrollTop);
  });
  return (preserveFocus = true) => {
    const samePage = tab === root.querySelector('[aria-current=page]')?.textContent;
    if (samePage && scroll.size) root.querySelectorAll<HTMLElement>(scrollables).forEach((node, i) => {
      const y = scroll.get(node.dataset.scroll || node.className + i);
      if (y) node.scrollTop = y;
    });
    if (!path || !preserveFocus) return;
    const replacement = path.dataset.key
      ? [...root.querySelectorAll<HTMLElement>('[data-key]')].find(n => n.dataset.key === path.dataset.key)
      : root.querySelectorAll<HTMLElement>(controls)[index];
    if (replacement?.tagName === path.tagName) replacement.focus({ preventScroll: true });
  };
}

let nextRequest = 0;
const idPrefix = Date.now().toString(36);
function requestId() {
  return 'ui-' + idPrefix + '-' + (++nextRequest);
}

export class UIManager {
  private readonly root = el('div', 'ds-ui');
  private readonly content = el('div', 'ds-views');
  private readonly prompts = el('div', 'ds-prompts');
  private readonly toast = el('div', 'ds-toast');
  private readonly reading = el('div', 'ds-loading');
  private readonly abort = new AbortController();
  private readonly seen = new Set<string>();
  private sanctuary = new SanctuaryUI();
  private modals = new CombatModals();
  private spells = new SpellEditor();
  private overlay?: HudOverlay;
  private snapshot?: HudSnapshot;
  private world?: WorldSnapshot;
  private view: UIProjection = { save: null };
  private pending?: Pending;
  private inFlight?: Command;
  private deferred?: Frame;
  private waitingRevision?: number;
  private pendingWrite?: string;
  private signature = '';
  private toastTimer?: number;
  private previousFocus?: () => void;
  private watcher?: { destroy(): void };
  private lastVisit = '';
  private lastOffer = '';
  private resultBoundary = -Infinity;
  private landing = false;
  /** Deploy tab with no dialog or confirmation on top. Mobile portrait is checked live, see below. */
  private stageOpen = false;
  /** Matches the dark-sanctum.css breakpoint where .ds-work becomes an opaque full-screen sheet. */
  private readonly sheet = matchMedia('(max-width: 899px) and (orientation: portrait), (max-width: 899px) and (min-height: 501px)');

  constructor(private readonly options: UIManagerOptions) {}

  mount() {
    if (this.overlay) return;
    this.options.root.append(this.root);
    this.overlay = new HudOverlay(this.root, action => {
      if (action === 'bag' || action === 'pause') this.modals.setTab(action === 'bag' ? 'bag' : 'links');
      if (action === 'resume') { this.resume(); return; }
      this.send(action === 'bag' ? 'pause' : action);
    }, this.options.externalMovement ? undefined : (x, z) => {
      if (this.snapshot?.phase === 'combat') this.send('move', { x, z });
    });
    this.overlay.setProjector(this.options.project);
    this.root.append(this.content, this.prompts, this.toast, this.reading);
    this.reading.setAttribute('role', 'status');
    // During boot the recovery dialog is the only loading surface. refresh() reveals this when needed.
    this.reading.hidden = true;
    this.reading.append('正在校验本地存档');
    this.toast.hidden = true;
    this.toast.setAttribute('aria-atomic', 'true');
    const opts = { signal: this.abort.signal, capture: true };
    window.addEventListener('keydown', this.keydown, opts);
    window.addEventListener('keyup', this.guardActivation, opts);
    window.addEventListener('popstate', this.back, opts);
    this.root.addEventListener('click', event => {
      const target = event.target;
      if (target instanceof Element && target.closest('[aria-disabled=true]')) {
        event.stopImmediatePropagation();
        event.preventDefault();
      }
    }, opts);
  }

  get hud() { return this.overlay; }
  /** Live, uncommitted sanctuary selections for the 3D stage. Read-only. */
  get sanctuaryPreview(): Readonly<SanctuaryPreview> | undefined { return this.sanctuary.preview; }
  /** True only when the 3D sanctum stage is actually visible behind the shell. */
  isSanctuaryStageVisible(): boolean { return this.stageOpen && !this.sheet.matches; }
  getActiveBounds() { return this.overlay?.floatingText.getActiveBounds() ?? []; }
  getBattlefieldRect() { return this.overlay?.getBattlefieldRect(); }
  renderWorld(world: WorldSnapshot) {
    this.world = world;
    this.overlay?.renderWorld(world);
  }
  emitFloatingText(event: FloatingTextEvent) { this.overlay?.emitFloatingText(event); }
  setProjector(project: Parameters<HudOverlay['setProjector']>[0]) { this.overlay?.setProjector(project); }

  update(hud: HudSnapshot, projection?: UIProjection | DeepReadonly<SaveDataV2> | null,
    run?: DeepReadonly<VolatileRaid> | null, world?: WorldSnapshot | null) {
    const view = projection === undefined ? undefined : projection && 'save' in projection ? projection : { save: projection, run };
    const frame = { hud, view, world };
    // A synchronous dispatch may publish before it returns its receipt.
    if (this.inFlight) this.deferred = frame;
    else this.publish(frame);
  }

  private publish({ hud, view, world }: Frame) {
    if (!this.overlay) this.mount();
    const prev = this.snapshot;
    const changed = prev?.sessionId !== hud.sessionId;
    if (!changed && prev && hud.revision < prev.revision) return;
    if (prev?.phase === 'sanctuary' && hud.phase !== 'sanctuary' && this.toast.getAttribute('role') === 'status') {
      this.dismiss();
    }
    if (changed) {
      this.resultBoundary = -Infinity;
      this.seen.clear();
      this.dismiss();
      this.cancel();
      this.pendingWrite = this.waitingRevision = undefined;
      this.sanctuary = new SanctuaryUI();
      this.modals = new CombatModals();
      this.spells = new SpellEditor();
      this.view = { save: null };
      this.signature = '';
      this.previousFocus = undefined;
      this.lastVisit = '';
      this.landing = false;
    }
    if (prev?.phase === 'result' && hud.phase === 'sanctuary') {
      this.landing = true;
      this.resultBoundary = performance.now();
    }
    else if (hud.phase !== 'sanctuary') this.landing = false;
    if (changed || hud.raidId !== prev?.raidId || world === null) this.world = undefined;
    if (world) this.world = world;
    this.snapshot = hud;
    if (hud.phase === 'result' && prev?.phase !== 'result' && this.toast.getAttribute('role') === 'status') {
      this.dismiss();
    }
    if (this.waitingRevision !== undefined && hud.revision >= this.waitingRevision) {
      this.waitingRevision = undefined;
      this.content.removeAttribute('aria-busy');
    }
    const needsView = changed || prev?.revision !== hud.revision || prev.phase !== hud.phase || prev.raidId !== hud.raidId;
    const supplied = view ?? (needsView ? this.options.readView?.() : undefined);
    if (supplied && (!supplied.save || supplied.save.revision === hud.revision)) {
      this.view = { ...supplied, run: supplied.run?.raidId === hud.raidId ? supplied.run : null };
    }
    if (this.pending && !this.matches(this.pending)) {
      this.cancel();
      this.report(stale, true);
    }
    if (hud.phase === 'committing') {
      this.pendingWrite = hud.pendingConfirm?.requestId ?? supplied?.pendingRequestId ?? this.pendingWrite;
    } else this.pendingWrite = undefined;
    const save = this.view.save?.revision === hud.revision ? this.view.save : null;
    const land = this.landing && !this.pending && hud.phase === 'sanctuary';
    if (land && save) {
      this.landing = false;
      (this.sanctuary as SanctuaryUI & Landing).landOnReturn?.(save.permanent);
      this.signature = '';
    }
    this.modals.observe(hud, save, this.view.run);
    const reducedMotion = String(!!save?.settings.reducedMotion);
    if (this.root.dataset.reducedMotion !== reducedMotion) this.root.dataset.reducedMotion = reducedMotion;
    const sig = [hud.sessionId, hud.raidId, hud.phase, hud.revision, save?.revision, hud.phase === 'combat' ? null : this.view.run?.seq,
      hud.tutorial.active, hud.tutorial.skipped, hud.tutorial.completed, hud.tutorial.step, !!hud.bossHud, hud.unslottedPoolCount,
      hud.levelUpOffer?.offerId, hud.levelUpOffer?.generation, hud.fullBagOffer?.candidate.uid,
      hud.recoveryState?.mode, hud.recoveryState?.canRecover, hud.recoveryState?.canCreate, hud.readOnlyReason,
      this.waitingRevision, hud.tutorial.active && !!hud.portal?.active,
      hud.tutorial.active && hud.portal?.canFinish].join('|');
    if (this.signature !== sig) {
      this.signature = sig;
      this.refresh();
    }
    if (land && save) this.focusLanding();
    this.publishNotices();
    this.overlay?.update(hud, world, save?.settings);
    if (!view && needsView && !this.reading.hidden && this.waitingRevision === undefined) this.send('inspect');
  }

  /** Pickup batches have their own lifetime in the HUD. Only consume toasts actually displayed here. */
  private publishNotices() {
    const waiting = this.snapshot?.toastQueue.filter(event => !this.seen.has(event.id));
    if (!waiting?.length) return;
    const urgent = waiting.some(event => event.persistent);
    if (!this.toast.hidden && (!urgent || this.toast.getAttribute('role') === 'alert')) return;
    const batch = waiting.filter(event => event.persistent === urgent);
    this.report(batch.map(e => notice(e.message, urgent ? '操作未完成，请重试' : '状态已更新')).join('　'), urgent);
    for (const event of batch) this.seen.add(event.id);
    while (this.seen.size > 128) this.seen.delete(this.seen.values().next().value!);
  }

  private readonly refresh = () => {
    const hud = this.snapshot;
    if (!hud) return;
    const save = this.view.save?.revision === hud.revision ? this.view.save : null;
    const run = this.view.run?.raidId === hud.raidId ? this.view.run : null;
    const ctx: UIContext = {
      hud, save, run, world: this.world, spells: this.spells, refresh: this.refresh, resume: this.resume,
      settings: () => { this.modals.openSettings(); this.refresh(); }, send: this.send,
    };
    const restore = bookmark(this.content);
    const oldDialog = this.content.querySelector('[role=dialog]')?.getAttribute('aria-label');
    const wasDrawer = this.content.querySelector('.has-drawer [data-source=true]');
    const needsSave = ['sanctuary', 'paused', 'fullBag', 'result'].includes(hud.phase);
    const needsRun = hud.phase === 'paused' || hud.phase === 'fullBag';
    this.reading.hidden = !(needsSave && !save || needsRun && !run);
    this.overlay?.invalidateOverlays();
    if (!this.reading.hidden) {
      this.stageOpen = false;
      this.content.inert = true;
      if (this.overlay) this.overlay.root.inert = true;
      this.reading.replaceChildren('正在读取最新状态', button('重试', () => this.send('inspect')));
      return;
    }
    const dialog = this.modals.render(ctx);
    const shell = hud.phase === 'sanctuary' ? this.sanctuary.render(ctx) : null;
    const tutorial = this.modals.tutorial(ctx, this.sanctuary.activeTab);
    const arrangement = this.modals.arrangementPrompt(ctx);
    if (shell) {
      shell.inert = !!dialog;
      shell.classList.toggle('has-tutorial', !!tutorial);
    }
    if (this.overlay) this.overlay.root.inert = !!dialog;
    this.content.replaceChildren(...[shell, arrangement ?? tutorial, dialog].filter((n): n is HTMLElement => !!n));
    this.content.inert = !!this.pending || this.waitingRevision !== undefined;
    this.stageOpen = !!shell && !dialog && !this.pending && this.sanctuary.preview?.tab === 'deploy';
    const panel = dialog?.querySelector<HTMLElement>('[role=dialog]');
    const label = panel?.getAttribute('aria-label');
    if (hud.phase === 'result' && label && label !== oldDialog) this.resultBoundary = performance.now();
    const drawerSource = shell?.querySelector<HTMLElement>('.has-drawer [data-source=true]');
    restore(oldDialog === label);
    if (drawerSource && drawerSource.dataset.key !== wasDrawer?.getAttribute('data-key')) {
      drawerSource.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    const offerChanged = this.freshOffer(hud);
    if (label && (label !== oldDialog || offerChanged)) {
      if (label !== oldDialog) this.previousFocus = restore;
      (panel?.querySelector<HTMLElement>('[data-autofocus]') ?? panel?.querySelector<HTMLElement>('[data-key=keep-draft]')
        ?? panel)?.focus({ preventScroll: true });
    } else if (label && document.activeElement === document.body) {
      // A one-shot control such as tutorial skip can disappear while the dialog stays open.
      panel?.focus({ preventScroll: true });
    } else if (oldDialog && !label) {
      // Never hand focus back into the HUD during combat, or the next Space presses a HUD button.
      if (hud.phase !== 'combat') this.previousFocus?.();
      else this.blurHud();
      this.previousFocus = undefined;
    }
    this.syncBack();
    this.reportVisit(hud, shell, dialog);
  };

  /** Each new offer returns focus to the dialog, never to a selection from the prior level. */
  private freshOffer(hud: HudSnapshot) {
    const offer = hud.phase === 'levelUp' && hud.levelUpOffer
      ? hud.sessionId + '|' + hud.levelUpOffer.offerId + '|' + hud.levelUpOffer.generation : '';
    const fresh = !!offer && offer !== this.lastOffer;
    this.lastOffer = offer;
    return fresh;
  }

  private blurHud() {
    const active = document.activeElement;
    if (active instanceof HTMLElement && this.overlay?.root.contains(active)) active.blur();
  }

  /** Tell the controller which tutorial page is really on screen. */
  private reportVisit(hud: HudSnapshot, shell: HTMLElement | null, dialog: HTMLElement | null) {
    let page: TutorialPage | undefined;
    if (hud.phase === 'sanctuary' && shell && !dialog) {
      const tab = this.sanctuary.activeTab;
      page = tab === 1 ? 'stars' : tab === 2 ? 'forge' : undefined;
    } else if ((hud.phase === 'paused' || hud.phase === 'fullBag') && this.modals.activeTab === 'links'
      && this.content.querySelector('.ds-paused-links')) page = 'links';
    if (!page) return;
    const id = [hud.sessionId, hud.phase, page, hud.revision, hud.tutorial.step].join('|');
    if (id === this.lastVisit) return;
    this.lastVisit = id;
    this.options.visit?.(page);
  }

  /** A carried activation must not start another raid on the landing page. */
  private focusLanding() {
    if (this.pending || this.content.querySelector('[role=dialog]')) return;
    const claim = this.sanctuary.activeTab === 2
      ? this.content.querySelector<HTMLElement>('[data-key^="pending-"]:not([aria-disabled=true])') : null;
    (claim ?? this.content.querySelector<HTMLElement>('[aria-current=page]'))?.focus({ preventScroll: true });
  }

  private matches(pending: Pending) {
    const h = this.snapshot;
    const c = pending.command;
    return h && h.phase === pending.phase && h.sessionId === c.sessionId && h.raidId === c.raidId && h.revision === c.revision
      && pending.seq === this.view.run?.seq && pending.candidate === h.fullBagOffer?.candidate.uid;
  }

  private readonly send: UIContext['send'] = (kind, payload = {}, confirmation, accept) => {
    const hud = this.snapshot;
    if (!hud || this.inFlight || this.pending || this.waitingRevision !== undefined) return;
    if (hud.phase === 'committing' && kind !== 'retry') return;
    const request = kind === 'retry' ? this.pendingWrite : requestId();
    if (!request) {
      this.report('尚未取得待核对的请求，请稍后重试', true);
      return;
    }
    // Movement and blink carry flat numeric payloads at input rate. A shallow copy is an exact clone there.
    const command: Command = { sessionId: hud.sessionId, raidId: hud.raidId, revision: hud.revision,
      kind, requestId: request, payload: kind === 'move' || kind === 'blink' ? { ...payload } : structuredClone(payload) };
    if (!confirmation) { this.dispatch(command, accept); return; }
    this.pending = { command, phase: hud.phase, confirmation, accept, seq: this.view.run?.seq,
      candidate: hud.fullBagOffer?.candidate.uid,
      origin: document.activeElement instanceof HTMLElement ? document.activeElement : null };
    this.showConfirmation(this.pending);
  };

  private showConfirmation(pending: Pending) {
    this.stageOpen = false;
    this.overlay?.clearInput();
    this.content.inert = true;
    if (this.overlay) this.overlay.root.inert = true;
    const { title, lines, confirm } = pending.confirmation;
    const cancel = button('取消', this.cancel, 'ds-secondary');
    const submit = button(confirm, () => {
      if (pending !== this.pending) return;
      const valid = this.matches(pending);
      this.cancel();
      if (!valid) this.report(stale, true);
      else this.dispatch(pending.command, pending.accept);
    }, 'ds-primary');
    const warning = pending.command.kind === 'salvage'
      ? salvageWarning(pending.command.payload.uids, this.view.save?.permanent.stash ?? []) : '';
    const info = el('div', 'ds-scroll', ...lines
      .filter(line => !(warning && line.includes('件强化装备') && line.includes('不返还')))
      .map(line => el('p', '', line)));
    info.id = 'ds-quote';
    const warningText = warning ? el('p', 'ds-salvage-warning', warning) : null;
    if (warningText) warningText.id = 'ds-enhanced-warning';
    const dialog = el('section', 'ds-confirm', el('h2', '', title), info,
      el('div', '', warningText, el('div', 'ds-row', cancel, submit)));
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', title);
    dialog.setAttribute('aria-describedby', warningText ? warningText.id + ' ' + info.id : info.id);
    this.prompts.replaceChildren(el('div', 'ds-confirm-shade', dialog));
    cancel.focus({ preventScroll: true });
    this.syncBack();
  }

  private readonly cancel = () => {
    const origin = this.pending?.origin;
    this.pending = undefined;
    this.prompts.replaceChildren();
    this.content.inert = false;
    const dialog = !!this.content.querySelector('[role=dialog]');
    if (this.overlay) this.overlay.root.inert = dialog;
    this.stageOpen = this.snapshot?.phase === 'sanctuary' && !dialog && this.sanctuary.preview?.tab === 'deploy'
      && !!this.content.querySelector('.ds-shell');
    if (origin?.isConnected) origin.focus({ preventScroll: true });
    this.syncBack();
  };

  private dispatch(command: Command, accept?: () => void) {
    const { kind, requestId: id, revision } = command;
    this.inFlight = command;
    let receipt: DeepReadonly<Receipt>;
    try {
      receipt = this.options.commands.dispatch(command);
    } catch {
      this.deferred = undefined;
      this.report('操作未确认，请核对最新状态', true);
      return;
    } finally { this.inFlight = undefined; }
    const frame = this.deferred;
    this.deferred = undefined;
    if (!receipt || receipt.requestId !== id || this.snapshot?.sessionId !== command.sessionId
      || !Number.isSafeInteger(receipt.revision) || receipt.revision < revision) {
      this.report(stale, true);
      return;
    }
    const matchingFrame = frame && frame.hud.sessionId === command.sessionId && frame.hud.revision === receipt.revision;
    // A backup has its own revision history. Require the restored projection from this dispatch.
    if (receipt.revision > revision + 1 && !((kind === 'recover' || kind === 'retry')
      && receipt.ok && matchingFrame && frame.view?.save?.revision === receipt.revision)) {
      this.report(stale, true);
      return;
    }
    if (frame?.hud.phase === 'committing') this.pendingWrite = id;
    if (matchingFrame) this.publish(frame);
    if (!receipt.ok) {
      if (kind !== 'move') this.report(notice(receipt.reason, '当前状态不可执行该操作'), true);
      return;
    }
    if (receipt.revision > this.snapshot.revision) {
      this.waitingRevision = receipt.revision;
      this.content.inert = true;
      this.content.setAttribute('aria-busy', 'true');
      this.reading.hidden = false;
      this.reading.replaceChildren('正在读取最新状态');
    } else this.content.removeAttribute('aria-busy');
    if (kind === 'inspect') {
      const result = receipt.value;
      if (result && typeof result === 'object') {
        if ('save' in result) this.update(this.snapshot, result as UIProjection);
        else if ('version' in result && result.version === 2) this.update(this.snapshot, result as DeepReadonly<SaveDataV2>);
      }
      if (!this.reading.hidden) this.report('尚未取得最新状态，请重试', true);
      return;
    }
    accept?.();
    if (kind === 'move' || kind === 'blink' || kind === 'previewVolume') return;
    if (kind === 'resume' || kind === 'choose') this.blurHud();
    const hasSwapNotice = kind === 'swap' && this.snapshot.pickupFeed?.some(item =>
      item.sessionId === command.sessionId && item.raidId === command.raidId && item.requestId === id && item.source === 'swap');
    if ((kind === 'retry' || hasSwapNotice) && this.toast.getAttribute('role') === 'alert') this.dismiss();
    const text = hasSwapNotice ? undefined : kind === 'tutorial'
      ? (command.payload.action === 'skip' ? '已跳过引导，可在设置中重播' : '引导已重新开始') : accepted[kind];
    if (text) this.report(notice(receipt.reason, text), false, true);
    if (!frame && this.options.readView && !this.waitingRevision) this.update(this.snapshot, this.options.readView());
    if (!this.waitingRevision && (!frame || accept || frame.hud.phase === 'paused' || frame.hud.phase === 'fullBag')) this.refresh();
  }

  private dismiss = () => {
    clearTimeout(this.toastTimer);
    this.root.classList.remove('has-error');
    this.toast.hidden = true;
    this.toast.replaceChildren();
    this.overlay?.invalidateOverlays();
  };

  private report(message: string, error: boolean, resolved = false) {
    if (!error && !resolved && !this.toast.hidden && this.toast.getAttribute('role') === 'alert') return;
    this.dismiss();
    this.toast.setAttribute('role', error ? 'alert' : 'status');
    this.toast.setAttribute('aria-live', error ? 'assertive' : 'polite');
    this.toast.hidden = false;
    this.root.classList.toggle('has-error', error);
    this.toast.append(el('span', '', message));
    if (error) this.toast.append(button('关闭', () => {
      this.dismiss();
      this.publishNotices();
      this.content.querySelector<HTMLElement>('[role=dialog]')?.focus({ preventScroll: true });
    }, 'ds-quiet'));
    else this.toastTimer = window.setTimeout(() => { this.dismiss(); this.publishNotices(); }, 3000);
    this.overlay?.invalidateOverlays();
  }

  private readonly resume = () => {
    const hud = this.snapshot;
    if (hud?.phase !== 'paused') return;
    this.modals.requestResume({
      hud, save: this.view.save, run: this.view.run ?? null, spells: this.spells,
      refresh: this.refresh, resume: this.resume, settings: () => {}, send: this.send,
    });
  };

  private readonly back = () => {
    if (this.pending) { this.cancel(); return; }
    const h = this.snapshot;
    if (!h) return;
    if (this.modals.back() || (h.phase === 'sanctuary' && this.sanctuary.back())) this.refresh();
    else if (h.phase === 'paused') this.resume();
    else if (h.phase === 'fullBag' && h.fullBagOffer) {
      // A reflexive close must never throw loot away. Ask first, with focus on Cancel.
      const c = h.fullBagOffer.candidate;
      this.send('decline', { uid: c.uid }, {
        title: '放弃拾取', confirm: '确认放弃',
        lines: [itemName(c), isSpecial(c.rarity)
          ? '传奇与神话装备放弃后留在原地，离开范围将无法找回。'
          : '装备留在原地，靠近后可在行囊页重新拾取。'],
      });
    }
    else if (h.phase === 'combat') {
      this.modals.setTab('links');
      this.send('pause');
    }
  };

  private syncBack() {
    this.watcher?.destroy();
    this.watcher = undefined;
    if (!this.pending && !this.content.querySelector('.has-drawer,[role=dialog]')) return;
    const Watcher = (window as Window & { CloseWatcher?: new () => EventTarget & { destroy(): void } }).CloseWatcher;
    if (!Watcher) return;
    const watcher = new Watcher();
    watcher.addEventListener('close', this.back, { once: true });
    this.watcher = watcher;
  }

  private readonly guardActivation = (event: KeyboardEvent) => {
    const key = event.code === 'Space' ? ' ' : event.key;
    if (!blockCombatActivation(this.snapshot?.phase, key, performance.now() - this.resultBoundary)) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  };

  private readonly keydown = (event: KeyboardEvent) => {
    if (this.guardActivation(event)) return;
    const dialog = this.root.querySelector<HTMLElement>('[role=alertdialog]') ?? this.content.querySelector<HTMLElement>('[role=dialog]');
    if (event.key === 'Escape') {
      event.stopImmediatePropagation();
      event.preventDefault();
      if (!event.repeat) this.back();
      return;
    }
    if (event.code === 'KeyP' && this.snapshot?.phase === 'paused' && !event.isComposing && !event.altKey
      && !event.metaKey && !event.ctrlKey
      && !(event.target instanceof Element && event.target.closest('input,select,textarea,[contenteditable=true]'))) {
      event.stopImmediatePropagation();
      event.preventDefault();
      if (!event.repeat) this.back();
      return;
    }
    const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
    if (digit && this.digit(Number(digit[1]), event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (event.repeat && (event.key === 'Enter' || event.key === ' ') && (dialog || this.root.contains(event.target as Node))) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    if (!dialog || event.key !== 'Tab') return;
    const list = [...dialog.querySelectorAll<HTMLElement>(controls)].filter(n => n.getClientRects().length && !n.closest('[inert]'));
    const close = this.toast.querySelector('button');
    if (!this.pending && close) list.push(close);
    const index = list.indexOf(document.activeElement as HTMLElement);
    if (!list.length || (event.shiftKey ? index <= 0 : index < 0 || index === list.length - 1)) {
      event.preventDefault();
      (event.shiftKey ? list.at(-1) : list[0])?.focus();
    }
  };

  /** Digit shortcuts for tabs and level-up cards. Combat has none: the cooldown bar is read-only. */
  private digit(n: number, event: KeyboardEvent) {
    const h = this.snapshot;
    if (!h || event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return false;
    if (event.target instanceof Element && event.target.closest('input,select,textarea,[contenteditable=true]')) return false;
    if (this.pending || this.waitingRevision !== undefined || this.content.inert
      || this.content.querySelector('[role=dialog][aria-label=设置]')) return false;
    let selector: string | undefined;
    if (h.phase === 'sanctuary' && n <= 5 && !this.content.querySelector('[role=dialog]')) selector = '[data-key="tab-' + (n - 1) + '"]';
    else if (h.phase === 'paused' && n <= 3) selector = '.ds-pause-head .ds-segments > button:nth-child(' + n + ')';
    else if (h.phase === 'levelUp' && n <= 4) selector = '[data-key="offer-' + (n - 1) + '"]';
    const target = selector ? this.content.querySelector<HTMLElement>(selector) : null;
    if (!target) return false;
    target.click();
    // Focus the selected card, never the separate confirmation button.
    (this.content.querySelector<HTMLElement>(selector!) ?? target).focus();
    return true;
  }

  destroy() {
    this.snapshot = undefined;
    this.abort.abort();
    this.watcher?.destroy();
    this.dismiss();
    this.overlay?.dispose();
    this.overlay = undefined;
    this.root.remove();
  }
}


