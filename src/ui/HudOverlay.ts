import { CLASS_DEFS } from '../data/classes';
import { ENEMY_DEFS } from '../data/enemies';
import { MODULE_BY_ID } from '../data/mageModules';
import type {
  DeepReadonly, FloatingTextEvent, GameSettings, HudSnapshot, PickupNotice, RenderEntitySnapshot, WorldSnapshot,
} from '../types/game';
import {
  FloatingTextManager, glyphShape, inside, intersects, type HudRect, type ProjectPoint,
} from './FloatingTextManager';
import { icon, moduleIcon } from './shared';

type HudAction = 'bag' | 'pause' | 'resume' | 'blink';
type EdgeHint = { kind: 'sword' | 'crown' | 'door'; angle: number; priority: number; eta: number; label: string };
type Point = { x: number; y: number };
type Move = (x: number, z: number) => void;
type Size = { width: number; height: number };
/** One pooled edge hint. Every DOM write is compared against the last value written. */
type HintView = {
  node: HTMLElement; arrow: HTMLElement; label: HTMLElement;
  kind: string; text: string; key: string; turn: string; transform: string;
};
type AuraView = { node: HTMLElement; sig: string; transform: string };
type Obstacle = { node: HTMLElement; rect: HudRect };
const tiers = ['', 'I', 'II', 'III', 'IV', 'V', 'VI'];
const movementKeys = new Set(['KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
const activePhases = new Set<HudSnapshot['phase']>(['combat', 'paused', 'fullBag', 'levelUp']);
const enemyByKey = new Map<string, (typeof ENEMY_DEFS)[keyof typeof ENEMY_DEFS]>();
// First match wins, exactly like the former linear Array.prototype.find scan.
for (const enemy of Object.values(ENEMY_DEFS)) {
  const key = enemy.assetId + '|' + String(enemy.isEliteVariant);
  if (!enemyByKey.has(key)) enemyByKey.set(key, enemy);
}
const auraMeta = { fire: '火', water: '水', ice: '冰', lightning: '雷', frozen: '冻' } as const;
type AuraKey = keyof typeof auraMeta;
const blink = CLASS_DEFS['hero-4'].blink;
const STICK = 96;
const s = Math.sqrt(3) / 2, c = 0.5;
const clamp = (n: number, min = 0, max = 1) => Math.max(min, Math.min(max, n));
const deg = (radians: number) => 'rotate(' + Math.round(radians * 1000) / 1000 + 'rad)';
/** Quarter-percent steps: sub-pixel on every gauge, yet steady values never rewrite the property. */
const percent = (value: number) => Math.round(clamp(value) * 400) / 4 + '%';
/** Half-percent recharge sweeps cut conic-gradient repaints without visible stepping. */
const recharge = (value: number) => Math.round(clamp(value) * 200) / 2 + '%';
const time = (seconds: number) => String(Math.floor(seconds / 60)).padStart(2, '0') + ':' +
  String(Math.floor(seconds % 60)).padStart(2, '0');
export function formatExtraction(progress: number, seconds = 4, heldTicks?: number) {
  const total = seconds.toFixed(1);
  const completedTenths = Math.round(seconds * 10);
  const tenths = heldTicks === undefined ? Math.floor(clamp(progress) * seconds * 10) : Math.floor(heldTicks / 6);
  const elapsed = progress >= 1 ? total : (Math.min(completedTenths - 1, tenths) / 10).toFixed(1);
  return elapsed + ' / ' + total;
}

const auraMargin = 5; // Include the shadow below each rune as well as the visible border.
export function auraSlot(face: HudRect, size: Size, field: HudRect, blocked: readonly HudRect[]): HudRect | null {
  const width = size.width + 2 * auraMargin, height = size.height + 2 * auraMargin;
  const center = Math.round(face.x + (face.width - width) / 2);
  const above = Math.floor(face.y - height);
  const left = Math.floor(face.x - width), right = Math.ceil(face.x + face.width);
  const side = Math.floor(face.y + (face.height - height) / 2);
  for (const [x, y] of [[center, above], [left, above], [right, above], [left, side], [right, side], [center, above - height]]) {
    const box = { x, y, width, height };
    if (inside(box, field) && !blocked.some(other => intersects(other, box))) return box;
  }
  return null;
}

const clean = (value: string, fallback: string) => {
  if (!/[\u4e00-\u9fff]/u.test(value) || /[a-z]+_/i.test(value)) return fallback;
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out += code === 183 || code === 8212 ? ' ' : value[i];
  }
  return out;
};

function element(parent: HTMLElement, cls: string, tag: 'div' | 'span' = 'div') {
  const node = document.createElement(tag);
  node.className = cls;
  parent.append(node);
  return node;
}
function setText(node: HTMLElement, text: string) {
  if (node.textContent !== text) node.textContent = text;
}
function hide(node: HTMLElement, hidden: boolean) {
  if (node.hidden !== hidden) node.hidden = hidden;
}
function setStyle(node: HTMLElement, key: string, value: string) {
  if (node.style.getPropertyValue(key) !== value) node.style.setProperty(key, value);
}

const pickupSource = { player: '拾取', pet: '宠物拾取', swap: '换入', levelUp: '升级' };
function pickupName(item: PickupNotice): string {
  const name = clean(item.label, item.kind === 'equipment' ? '装备' : '本局奖励');
  if (item.kind !== 'equipment' || !item.note || name.endsWith(item.note)) return name;
  return name + ' ' + clean(item.note, '');
}
function pickupDetail(item: PickupNotice): string {
  if (item.protection === 'soul') return '已魂绑　尚未撤出　阵亡保留';
  if (item.kind === 'module') return '暂停后可编入法阵';
  if (item.protection === 'volatile') {
    const slots = item.bagUsed === undefined || !item.bagCapacity ? '' : '行囊 ' + item.bagUsed + '/' + item.bagCapacity + ' ';
    return slots + '阵亡失去';
  }
  return item.kind === 'duo' ? '已获得双重机制' : '本局生效';
}

/** Read the confirmed projection, including every soul-bound item even after ordinary entries roll off. */
export function pickupHistory(hud: HudSnapshot): HTMLDetailsElement {
  const history = document.createElement('details');
  history.className = 'ds-pickup-history';
  const records = hud.pickupFeed?.filter(item => item.sessionId === hud.sessionId && item.raidId === hud.raidId) ?? [];
  history.hidden = !records.length;
  const title = document.createElement('summary');
  title.textContent = '近期收获 ' + records.length;
  history.append(title);
  for (const item of records.reverse()) {
    const row = element(history, 'ds-pickup-entry');
    row.dataset.rarity = item.rarity ?? '';
    row.dataset.seq = String(item.seq);
    row.dataset.uid = item.uid;
    element(row, 'ds-pickup-name', 'span').textContent = time(item.tick / 60) + '　' + pickupSource[item.source] + ' ' + pickupName(item);
    element(row, 'ds-pickup-detail', 'span').textContent = pickupDetail(item) +
      (item.protection === 'soul' ? '，撤离前回收收益仅一成' : '');
  }
  return history;
}

type PickupBatch = {
  first: PickupNotice; protectedItems: PickupNotice[]; shown: number;
  total: number; equipment: number; modules: number;
};

function button(parent: HTMLElement, id: string, label: string) {
  const node = document.createElement('button');
  node.className = 'ds-hud-' + id;
  node.type = 'button';
  node.append(icon(id), label);
  node.setAttribute('aria-label', label);
  parent.append(node);
  return node;
}
function angleArrow() {
  const arrow = document.createElement('span');
  arrow.className = 'ds-bearing';
  arrow.setAttribute('aria-hidden', 'true');
  return arrow;
}
function box(rect: DOMRect): HudRect {
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}
function gauge(host: HTMLElement, cls: string) {
  const meter = element(host, 'ds-meter ' + cls);
  const label = element(meter, 'ds-meter-label', 'span');
  const track = element(meter, 'ds-meter-track', 'span');
  meter.setAttribute('role', 'meter');
  meter.setAttribute('aria-valuemin', '0');
  meter.setAttribute('aria-valuemax', '100');
  let last = '', fill = '';
  return {
    meter, track,
    update(name: string, value: number, text = name) {
      const amount = Math.round(100 * clamp(value));
      const next = percent(value);
      if (fill !== next) { fill = next; track.style.setProperty('--ds-fill', next); }
      if (last === name + amount + text) return;
      last = name + amount + text;
      setText(label, text);
      meter.setAttribute('aria-label', name);
      meter.setAttribute('aria-valuenow', String(amount));
    },
  };
}

// The engine may inject its actual camera projection. The default reproduces 03 section 2
// for unshaken previews, using the same net rectangle and world-space player anchor.
function projection(rect: HudRect, player: Point, landscape: boolean, portrait: boolean): ProjectPoint {
  const [base, fov] = landscape ? [22, 44] : portrait ? [24.5, 50] : [21, 42];
  const u = Math.tan(fov * Math.PI / 360), a = u * rect.width / rect.height;
  const radiusFactor = (vertical: number, horizontal: number) =>
    Math.min(vertical / (s + vertical * c), horizontal / Math.hypot(1, horizontal * c));
  const insetFactor = radiusFactor(u * (1 - 16 / rect.height), a * (1 - 16 / rect.width));
  const d = Math.max(base, 7.5 / radiusFactor(u, a), insetFactor > 0 ? 6 / insetFactor : 0);
  return (x, y, z) => {
    const depth = d - s * y - c * (z - player.y);
    if (depth < 0.2 || depth > 180) return null;
    const scale = rect.height / (2 * u * depth);
    return { x: rect.x + rect.width / 2 + (x - player.x) * scale,
      y: rect.y + rect.height / 2 + (s * (z - player.y) - c * y) * scale };
  };
}

/**
 * Combat HUD. Geometry is read only from ResizeObserver callbacks (layout is already clean there),
 * on explicit invalidation, or once when a surface first appears. The per-frame path performs
 * zero synchronous layout reads: every rectangle it needs is cached or derived arithmetically.
 */
export class HudOverlay {
  readonly root = document.createElement('div');
  private readonly top = element(this.root, 'ds-hud-top');
  private readonly telemetry = element(this.top, 'ds-telemetry');
  private readonly stats = element(this.telemetry, 'ds-hud-stats');
  private readonly message = element(this.telemetry, 'ds-hud-announcement');
  private readonly pickup = element(this.telemetry, 'ds-hud-pickup');
  private readonly pickupLabel = element(this.pickup, 'ds-pickup-name', 'span');
  private readonly pickupInfo = element(this.pickup, 'ds-pickup-detail', 'span');
  private readonly pickupBatches: PickupBatch[] = [];
  private lastPickupSeq = -1;
  private pickupTick?: number;
  private readonly portal = element(this.telemetry, 'ds-hud-portal');
  private readonly compass = document.createElement('span');
  private readonly portalArrow = angleArrow();
  private readonly portalTime = document.createElement('span');
  private readonly boss = element(this.top, 'ds-boss');
  private readonly bossName = element(this.boss, 'ds-boss-name');
  private readonly windup = element(this.boss, 'ds-boss-windup');
  private readonly bars = element(this.boss, 'ds-boss-bars');
  private readonly mainHp = gauge(this.bars, 'ds-boss-hp');
  private readonly parts = [gauge(this.bars, 'ds-boss-part'), gauge(this.bars, 'ds-boss-part')];
  private readonly poise = gauge(this.bars, 'ds-boss-poise');
  private readonly field = element(this.root, 'ds-battlefield');
  private readonly extraction = gauge(this.field, 'ds-extraction');
  private readonly joystick = element(this.field, 'ds-joystick');
  private readonly thumb = element(this.joystick, 'ds-stick-thumb');
  private readonly bottom = element(this.root, 'ds-hud-bottom');
  private readonly globe = element(this.bottom, 'ds-health');
  private readonly hp = element(this.globe, 'ds-hp-value');
  private readonly hpCurrent = element(this.hp, '', 'span');
  private readonly hpLimit = element(this.hp, '', 'span');
  private readonly guard = element(this.globe, 'ds-guard');
  private readonly meniscus = element(this.globe, 'ds-health-meniscus', 'span');
  private readonly shield = element(this.guard, 'ds-shield-value');
  private readonly fans = element(this.bottom, 'ds-fans');
  private readonly slots = Array.from({ length: 5 }, () => element(this.fans, 'ds-fan'));
  private readonly xp = gauge(this.bottom, 'ds-xp');
  private readonly fps = element(this.xp.meter, 'ds-frame-rate', 'span');
  private readonly legion = element(this.bottom, 'ds-legion');
  private readonly items = element(this.bottom, 'ds-hud-counts');
  private readonly currency = element(this.bottom, 'ds-hud-currency');
  private readonly money = element(this.currency, 'ds-hud-money', 'span');
  private readonly moneyHint = element(this.currency, 'ds-hud-risk', 'span');
  private readonly bag = button(this.bottom, 'bag', '行囊');
  private readonly slotsUsed = document.createElement('span');
  private readonly pause = button(this.bottom, 'pause', '暂停');
  readonly blinkButton = button(this.bottom, 'blink', '闪现');
  private readonly blinkFeedback = element(this.bottom, 'ds-blink-feedback', 'span');
  private readonly pips = element(this.blinkButton, 'ds-charges', 'span');
  private readonly labels = element(this.root, 'ds-hud-labels');
  readonly floatingText = new FloatingTextManager(this.labels, text => {
    setText(this.message, text);
    hide(this.message, !text);
  });
  private readonly hints: HintView[] = [];
  private readonly hintSizes = new Map<string, Size>();
  private readonly auraBadges: AuraView[] = [];
  private readonly auraSizes = new Map<number, Size>();
  private readonly abort = new AbortController();
  private readonly reduced = matchMedia('(prefers-reduced-motion: reduce)');
  private readonly landscape = matchMedia('(orientation: landscape) and (max-height: 500px)');
  private readonly portrait = matchMedia('(orientation: portrait)');
  private readonly canvas: HTMLCanvasElement | null;
  private readonly held = new Set<string>();
  private readonly observer: ResizeObserver;
  private readonly overlayWatch: MutationObserver;
  private readonly sessionMotion = { x: 0, z: 0 };
  private snapshot?: HudSnapshot;
  private world?: WorldSnapshot;
  private settings?: DeepReadonly<GameSettings>;
  private session = '';
  private lastUpdate = -Infinity;
  private lastHealth = '';
  private lastCharges = -1;
  private sampleStart = 0;
  private sampleFrames = 0;
  private lastFrame = 0;
  private blinkStart?: number;
  private blinkId?: number;
  private stick?: { id: number; x: number; y: number };
  private project?: ProjectPoint;
  private rect: HudRect = { x: 0, y: 0, width: 0, height: 0 };
  private reducedMotion = false;
  private portalTurn = '';
  private thresholds = '';
  private stickTransform = '';
  private stickX = 0;
  private stickY = 0;
  private extractionRect: HudRect | null = null;
  private extractionDirty = true;
  private obstacles: Obstacle[] = [];
  private obstaclesDirty = true;
  private lastProjected?: WorldSnapshot;
  private lastProjectedTick = -1;
  private lastProjectedPhase = '';
  private lastProjectedRect?: HudRect;

  constructor(host: HTMLElement, private readonly onAction: (action: HudAction) => void, private readonly move?: Move) {
    this.root.className = 'ds-hud';
    this.root.hidden = true;
    this.root.setAttribute('aria-label', '战斗状态');
    this.message.setAttribute('role', 'status');
    this.pickup.hidden = true;
    this.pickup.setAttribute('role', 'status');
    this.pickup.setAttribute('aria-atomic', 'true');
    this.bag.replaceChildren('行囊 ', this.slotsUsed);
    this.moneyHint.textContent = '阵亡会失去所拾货币';
    this.fans.setAttribute('role', 'group');
    this.fans.setAttribute('aria-label', '法阵冷却时间');
    this.compass.className = 'ds-compass';
    this.compass.setAttribute('aria-hidden', 'true');
    this.compass.append(this.portalArrow);
    this.portal.append(icon('door'), this.compass, this.portalTime);
    this.meniscus.setAttribute('aria-hidden', 'true');
    this.shield.before(icon('shield'));
    this.pips.append(document.createElement('i'), document.createElement('i'));
    this.joystick.hidden = this.message.hidden = this.extraction.meter.hidden = true;
    this.showFps(false);
    this.blinkFeedback.hidden = true;
    this.blinkFeedback.setAttribute('role', 'status');
    this.labels.setAttribute('aria-hidden', 'true');
    host.append(this.root);
    this.canvas = host.ownerDocument.querySelector<HTMLCanvasElement>('#game-canvas');
    // Callbacks run after layout, so reading rectangles here never forces an extra reflow.
    this.observer = new ResizeObserver(() => {
      this.measure();
      this.syncOverlays(true);
    });
    this.observer.observe(this.field);
    this.observer.observe(this.root);
    this.observer.observe(this.extraction.meter);
    // Tutorial and toast surfaces can move without resizing (class, hidden or inline style changes).
    this.overlayWatch = new MutationObserver(() => { this.obstaclesDirty = true; });
    const opts = { signal: this.abort.signal };
    this.pause.addEventListener('click', () => {
      if (this.snapshot?.phase === 'paused') this.onAction('resume');
      else if (this.live()) this.stopAndOpen('pause');
    }, opts);
    this.bag.addEventListener('click', () => { if (this.live()) this.stopAndOpen('bag'); }, opts);
    this.blinkButton.addEventListener('pointerdown', e => {
      if (!this.live() || e.button !== 0 || this.blinkId !== undefined) return;
      e.preventDefault();
      this.blinkId = e.pointerId;
      this.blinkButton.setPointerCapture(e.pointerId);
      this.onAction('blink');
    }, opts);
    this.blinkButton.addEventListener('click', e => {
      if (this.live() && e.detail === 0 && !(e instanceof PointerEvent && e.pointerType)) this.onAction('blink');
    }, opts);
    this.blinkButton.addEventListener('keydown', e => { if (e.repeat) e.preventDefault(); }, opts);
    if (move) {
      this.canvas?.addEventListener('pointerdown', this.startStick, opts);
      this.canvas?.addEventListener('pointermove', this.moveStick, opts);
      window.addEventListener('keydown', this.keyDown, opts);
      window.addEventListener('keyup', this.keyUp, opts);
    }
    window.addEventListener('pointerup', this.release, opts);
    window.addEventListener('pointercancel', this.clearInput, opts);
    window.addEventListener('lostpointercapture', e => {
      if (e.pointerId === this.blinkId || e.pointerId === this.stick?.id) this.clearInput();
    }, opts);
    window.addEventListener('blur', this.clearInput, opts);
    window.addEventListener('resize', this.resize, opts);
    window.addEventListener('orientationchange', this.resize, opts);
    window.visualViewport?.addEventListener('resize', this.resize, opts);
    host.ownerDocument.fonts?.addEventListener('loadingdone', this.resetMeasurements, opts);
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.clearInput(); }, opts);
  }

  private live() { return this.snapshot?.phase === 'combat' && !this.root.inert && !this.root.hidden; }

  private stopAndOpen(action: 'pause' | 'bag') {
    this.clearInput();
    this.onAction(action);
  }

  private readonly keyDown = (e: KeyboardEvent) => {
    if (!this.live() || e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    if ((e.target as HTMLElement)?.closest?.('input,textarea,select,[contenteditable=true]')) return;
    if (e.code === 'Space') {
      // UI-11: Space always blinks in combat. A focused HUD button is released instead of swallowing the key.
      const host = e.target instanceof Element ? e.target.closest('button') : null;
      if (host && !host.closest('.ds-hud')) return;
      e.preventDefault();
      if (host instanceof HTMLElement) host.blur();
      if (!e.repeat) this.onAction('blink');
    } else if (movementKeys.has(e.code)) {
      e.preventDefault();
      if (!e.repeat) { this.held.add(e.code); this.keyboardMotion(); }
    }
  };

  private readonly keyUp = (e: KeyboardEvent) => {
    if (this.held.delete(e.code)) this.keyboardMotion();
  };

  private keyboardMotion() {
    if (this.stick || !this.live()) return;
    const held = (k: string, a: string) => Number(this.held.has(k) || this.held.has(a));
    this.sendMotion(held('KeyD', 'ArrowRight') - held('KeyA', 'ArrowLeft'),
      held('KeyS', 'ArrowDown') - held('KeyW', 'ArrowUp'));
  }

  private sendMotion(x: number, z: number) {
    const len = Math.max(1, Math.hypot(x, z));
    x /= len;
    z /= len;
    if (x === this.sessionMotion.x && z === this.sessionMotion.z) return;
    this.sessionMotion.x = x;
    this.sessionMotion.z = z;
    this.move?.(x, z);
  }

  private readonly startStick = (e: PointerEvent) => {
    if (!this.live() || this.stick || e.button !== 0 || !this.canvas) return;
    const r = this.rect;
    if (e.clientX < r.x || e.clientX > r.x + r.width / 2 || e.clientY < r.y || e.clientY > r.y + r.height) return;
    e.preventDefault();
    this.stick = { id: e.pointerId, x: e.clientX, y: e.clientY };
    this.canvas.setPointerCapture(e.pointerId);
    this.joystick.hidden = false;
    this.joystick.style.transform = 'translate3d(' + (e.clientX - r.x - STICK / 2) + 'px,' +
      (e.clientY - r.y - STICK / 2) + 'px,0)';
    this.clearStickArea(this.stickRect());
    this.moveStick(e);
  };

  /** The stick is a fixed 96px disc translated inside the battlefield, so its box is pure arithmetic. */
  private stickRect(): HudRect {
    const t = this.joystick.style.transform;
    if (t !== this.stickTransform) {
      this.stickTransform = t;
      const m = /translate(?:3d)?\(\s*([-+\d.e]+)px\s*,\s*([-+\d.e]+)px/i.exec(t);
      this.stickX = m ? Number(m[1]) || 0 : 0;
      this.stickY = m ? Number(m[2]) || 0 : 0;
    }
    return { x: this.rect.x + this.stickX, y: this.rect.y + this.stickY, width: STICK, height: STICK };
  }

  /** Slides the combat tutorial aside when the stick lands on it, using cached rectangles only. */
  private clearStickArea(stick: HudRect) {
    for (const { node, rect } of this.obstacles) {
      const list = node.classList;
      if (list.contains('ds-tutorial-combat') && !list.contains('ds-clear-stick') && intersects(rect, stick)) {
        list.add('ds-clear-stick');
      }
    }
  }

  private readonly moveStick = (e: PointerEvent) => {
    if (!this.stick || e.pointerId !== this.stick.id) return;
    const dx = e.clientX - this.stick.x, dy = e.clientY - this.stick.y;
    const len = Math.hypot(dx, dy);
    const scale = Math.min(1, 48 / (len || 1));
    this.thumb.style.transform = 'translate3d(' + (dx * scale) + 'px,' + (dy * scale) + 'px,0)';
    const gain = len <= 8 ? 0 : (len - 8) / (40 * len);
    this.sendMotion(dx * gain, dy * gain);
  };

  private readonly release = (e: PointerEvent) => {
    if (this.blinkId === e.pointerId) this.blinkId = undefined;
    if (this.stick?.id === e.pointerId) {
      this.stick = undefined;
      this.joystick.hidden = true;
      document.querySelector('.ds-tutorial-combat')?.classList.remove('ds-clear-stick');
      this.keyboardMotion();
    }
  };

  readonly clearInput = () => {
    const stick = this.stick?.id, finger = this.blinkId;
    this.blinkId = this.stick = undefined;
    this.held.clear();
    hide(this.joystick, true);
    document.querySelector('.ds-tutorial-combat.ds-clear-stick')?.classList.remove('ds-clear-stick');
    if (stick !== undefined && this.canvas?.hasPointerCapture(stick)) this.canvas.releasePointerCapture(stick);
    if (finger !== undefined && this.blinkButton.hasPointerCapture(finger)) this.blinkButton.releasePointerCapture(finger);
    this.sendMotion(0, 0);
  };

  private readonly resize = () => {
    this.clearInput();
    this.resetMeasurements();
    this.measure();
    this.obstaclesDirty = this.extractionDirty = true;
  };

  /** Zoom, DPR and late web fonts change glyph advances: forget every cached label size. */
  private readonly resetMeasurements = () => {
    this.hintSizes.clear();
    this.auraSizes.clear();
    this.floatingText.resetMeasurements();
  };

  /** Tutorial bars and toasts changed outside the HUD. Re-read them before the next projection. */
  invalidateOverlays(): void {
    this.obstaclesDirty = true;
  }

  private measure() {
    if (this.root.hidden) return;
    const topH = this.top.getBoundingClientRect().height;
    const mode = !this.landscape.matches || topH >= 44 ? 'normal' : topH >= 20 ? 'compact' : 'side';
    if (this.root.dataset.mode !== mode) this.root.dataset.mode = mode;
    this.rect = box(this.field.getBoundingClientRect());
    this.extractionDirty = true;
  }

  /** Read-only batch. Call before any write of the current frame, or from an observer callback. */
  private syncOverlays(force = false) {
    if (this.root.hidden) return;
    if (force || this.obstaclesDirty) {
      this.obstaclesDirty = false;
      const nodes = [...this.root.ownerDocument.querySelectorAll<HTMLElement>('.ds-tutorial, .ds-toast, .ds-blink-feedback')];
      const known = this.obstacles.map(o => o.node);
      if (nodes.length !== known.length || nodes.some((node, i) => node !== known[i])) {
        for (const node of known) if (!nodes.includes(node)) this.observer.unobserve(node);
        for (const node of nodes) if (!known.includes(node)) this.observer.observe(node);
        this.overlayWatch.disconnect();
        for (const node of nodes) {
          this.overlayWatch.observe(node, { attributes: true, attributeFilter: ['class', 'hidden', 'style'] });
        }
      }
      this.obstacles = [];
      for (const node of nodes) {
        if (node.hidden) continue;
        const rect = box(node.getBoundingClientRect());
        if (rect.width && rect.height) this.obstacles.push({ node, rect });
      }
    }
    if (this.extraction.meter.hidden) this.extractionRect = null;
    else if (force || this.extractionDirty || !this.extractionRect) {
      this.extractionDirty = false;
      this.extractionRect = box(this.extraction.meter.getBoundingClientRect());
    }
  }

  getBattlefieldRect(): HudRect {
    this.measure();
    return { ...this.rect };
  }

  setProjector(project?: ProjectPoint) { this.project = project; }

  emitFloatingText(event: FloatingTextEvent): void {
    if (this.settings?.damageNumbers !== false || event.tier === 0) this.floatingText.emit(event);
  }

  private showFps(visible: boolean) {
    hide(this.fps, !visible);
    const flag = visible ? 'true' : 'false';
    if (this.xp.meter.dataset.fps !== flag) this.xp.meter.dataset.fps = flag;
  }

  private collectPickups(hud: HudSnapshot) {
    const feed = hud.pickupFeed;
    if (!feed?.length || feed[feed.length - 1].seq <= this.lastPickupSeq) return;
    const previous = this.pickupBatches[0];
    for (const item of feed) {
      if (item.sessionId !== hud.sessionId || item.raidId !== hud.raidId || item.seq <= this.lastPickupSeq) continue;
      let batch = this.pickupBatches.find(entry => entry.first.tick === item.tick);
      if (!batch) {
        batch = { first: item, protectedItems: [], shown: 0, total: 0, equipment: 0, modules: 0 };
        this.pickupBatches.push(batch);
      }
      batch.total++;
      if (item.kind === 'equipment') batch.equipment++;
      if (item.kind === 'module') batch.modules++;
      if (item.protection === 'soul') {
        if (!batch.protectedItems.length) {
          batch.shown = 0;
          if (batch === previous) this.pickupTick = undefined;
        }
        batch.protectedItems.push(item);
      }
      this.lastPickupSeq = item.seq;
    }
    // Preserve high-rarity arrival order and the interrupted notice's elapsed time. Keep only
    // one waiting ordinary summary behind the current one; the expanded log uses the source feed.
    const rare = this.pickupBatches.filter(entry => entry.protectedItems.length);
    const ordinary = this.pickupBatches.filter(entry => !entry.protectedItems.length);
    if (ordinary.length > 2) {
      const latest = ordinary.pop()!;
      for (const pending of ordinary.splice(1)) {
        latest.total += pending.total;
        latest.equipment += pending.equipment;
        latest.modules += pending.modules;
      }
      ordinary.push(latest);
    }
    this.pickupBatches.splice(0, this.pickupBatches.length, ...rare, ...ordinary);
    if (this.pickupBatches[0] !== previous) this.pickupTick = undefined;
  }

  private showPickup(tick: number, boss: boolean) {
    // Announcements and modal changes suspend the visible lifetime, including the first frame.
    const busy = !this.live() || !this.message.hidden || this.obstacles.some(o => o.node.classList.contains('ds-toast'));
    const batch = this.pickupBatches[0];
    if (batch && !busy) {
      if (this.pickupTick !== undefined) batch.shown += Math.max(0, tick - this.pickupTick);
      this.pickupTick = tick;
      const { protectedItems, total, equipment, modules } = batch;
      const index = Math.floor(batch.shown / 180);
      if (index < Math.max(1, protectedItems.length)) {
        const first = protectedItems[index] ?? batch.first;
        const source = first.protection === 'soul' ? '' : pickupSource[first.source] + ' ';
        const more = total > 1 ? '　共' + total + '项' : '';
        const compact = boss && this.rect.width < 700;
        hide(this.stats, compact);
        hide(this.pickup, false);
        this.pickup.classList.toggle('ds-pickup-inline', boss);
        if (this.pickup.dataset.rarity !== (first.rarity ?? '')) this.pickup.dataset.rarity = first.rarity ?? '';
        setText(this.pickupLabel, source + pickupName(first) + more);
        const summary = !protectedItems.length && total > 1 ? [
          equipment ? '装备 ' + equipment : '', modules ? '组件 ' + modules : '',
          total > equipment + modules ? '升级 ' + (total - equipment - modules) : '',
        ].filter(Boolean).join('　') : pickupDetail(first);
        setText(this.pickupInfo, summary);
        return;
      }
      this.pickupBatches.shift();
      if (this.pickupBatches.length) { this.showPickup(tick, boss); return; }
    }
    this.pickupTick = undefined;
    hide(this.pickup, true);
    hide(this.stats, !this.message.hidden);
  }

  update(snapshot: HudSnapshot, world?: WorldSnapshot | null, settings?: DeepReadonly<GameSettings>): void {
    const prev = this.snapshot;
    const session = snapshot.sessionId + '\n' + (snapshot.raidId ?? '\0');
    const changed = this.session !== session;
    const active = activePhases.has(snapshot.phase);
    if (changed) {
      this.pickupBatches.length = 0;
      this.lastPickupSeq = -1;
      this.pickupTick = undefined;
    }
    this.collectPickups(snapshot);
    if (changed || (prev?.phase === 'combat' && snapshot.phase !== 'combat')) {
      this.clearInput();
      this.floatingText.clear();
      this.lastUpdate = -Infinity;
      this.world = this.lastProjected = undefined;
      this.blinkStart = undefined;
      this.sampleStart = this.sampleFrames = this.lastFrame = 0;
      this.showFps(false);
      this.session = session;
    }
    if (settings && this.settings?.damageNumbers && !settings.damageNumbers) this.floatingText.clear();
    if (settings) this.settings = settings;
    // UIManager mirrors the saved preference on its root right before this call. One attribute read, no ancestor walk.
    this.reducedMotion = !!this.settings?.reducedMotion || this.root.parentElement?.dataset.reducedMotion === 'true';
    if (!this.settings?.showFps) {
      this.showFps(false);
      this.sampleStart = this.sampleFrames = 0;
    }
    this.snapshot = snapshot;
    if (world !== undefined) this.world = world ?? undefined;
    if (this.root.hidden === active) {
      this.root.hidden = !active;
      if (active) {
        this.measure();
        this.obstaclesDirty = true;
      }
    }
    if (!active) return;
    this.syncOverlays();
    const paused = snapshot.phase === 'paused';
    const unslotted = snapshot.unslottedPoolCount ?? 0;
    if (changed || prev?.phase !== snapshot.phase || unslotted !== (prev?.unslottedPoolCount ?? 0)) {
      const action = paused ? '继续' : '暂停';
      // The pending-module badge replaces the glyph outright, so no :has() selector has to watch the button.
      if (unslotted > 0) {
        const count = document.createElement('span');
        count.className = 'ds-pending-modules';
        count.textContent = '待编' + unslotted;
        this.pause.replaceChildren(action, count);
        this.pause.setAttribute('aria-label', action + ' 还有 ' + unslotted + ' 枚组件未编入法阵');
      } else {
        this.pause.replaceChildren(icon(paused ? 'resume' : 'pause'), action);
        this.pause.setAttribute('aria-label', action);
      }
    }
    const rejected = snapshot.blinkRejectedTick;
    const showReject = snapshot.phase === 'combat' && snapshot.blinkRejectReason && rejected !== undefined
      && snapshot.tick >= rejected && snapshot.tick - rejected < 75;
    if (this.blinkFeedback.hidden === !!showReject) this.obstaclesDirty = true;
    hide(this.blinkFeedback, !showReject);
    if (showReject) setText(this.blinkFeedback, snapshot.blinkRejectReason === 'blocked' ? '前方受阻' : '闪现未就绪');
    const health = snapshot.hp + '/' + snapshot.stats.maxHp + '/' + snapshot.shield;
    if (health !== this.lastHealth) {
      this.lastHealth = health;
      const { hp, shield, stats: { maxHp } } = snapshot;
      const current = String(Math.round(hp)), limit = String(Math.round(maxHp)), guard = String(Math.round(shield));
      setText(this.hpCurrent, current);
      setText(this.hpLimit, '/' + limit);
      setText(this.shield, guard);
      hide(this.guard, Math.round(shield) === 0);
      this.globe.classList.toggle('ds-low-hp', hp <= maxHp * 0.25);
      this.globe.setAttribute('aria-label', '生命 ' + current + '/' + limit + ' 护盾 ' + guard);
      setStyle(this.globe, '--ds-hp', percent(hp / maxHp));
      // The liquid surface spans the circle's chord at the fill height, so the meniscus meets the glass wall.
      const level = clamp(hp / maxHp);
      setStyle(this.globe, '--ds-hp-frac', level.toFixed(4));
      setStyle(this.globe, '--ds-meniscus-frac', (2 * Math.sqrt(level * (1 - level))).toFixed(4));
      setStyle(this.globe, '--ds-guard-glow', shield > 0 ? '1' : '0');
      hide(this.meniscus, level < 0.04 || level > 0.97);
      setStyle(this.globe, '--ds-guard', percent(shield / maxHp));
    }
    if (changed || this.lastCharges !== snapshot.blinkCharges) {
      if (snapshot.blinkCharges === blink.charges) this.blinkStart = undefined;
      else if (this.blinkStart === undefined || this.lastCharges < snapshot.blinkCharges) this.blinkStart = snapshot.tick;
      this.lastCharges = snapshot.blinkCharges;
      this.blinkButton.dataset.charges = String(snapshot.blinkCharges);
      this.blinkButton.setAttribute('aria-label', '闪现 剩余 ' + snapshot.blinkCharges + ' 层');
    }
    const used = snapshot.bagUsed ?? snapshot.bagCount;
    if (changed || used !== (prev?.bagUsed ?? prev?.bagCount) || snapshot.bagCapacity !== prev?.bagCapacity ||
      snapshot.volatileCount !== prev?.volatileCount || snapshot.protectedCount !== prev?.protectedCount) {
      const capacity = used + '/' + snapshot.bagCapacity;
      const full = used >= snapshot.bagCapacity;
      setText(this.slotsUsed, capacity);
      this.bag.classList.toggle('ds-bag-full', full);
      const risks = '阵亡失去 ' + snapshot.volatileCount + '　保留 ' + snapshot.protectedCount;
      setText(this.items, risks);
      this.bag.setAttribute('aria-label', '行囊 ' + capacity + (full ? ' 已满，拾取需交换 ' : ' ') + risks);
    }
    if (snapshot.tick - this.lastUpdate >= 6 || snapshot.tick < this.lastUpdate || prev?.phase !== snapshot.phase) {
      this.lastUpdate = snapshot.tick;
      setText(this.stats, time(snapshot.elapsedSeconds) + '　折磨 ' + tiers[snapshot.torment] + '　击杀 ' + snapshot.kills);
      setText(this.legion, '军团 ' + snapshot.minionCount + '/' + snapshot.minionCap);
      const { gold, shards, crystals } = snapshot.currency;
      const money = '阵亡失去　金币 ' + gold + '　碎片 ' + shards + '　结晶 ' + crystals;
      setText(this.money, money);
      const compactMoney = '金' + gold + ' 碎' + shards + ' 晶' + crystals;
      setText(this.moneyHint, '阵亡失去\n' + (compactMoney.length <= 13 ? compactMoney : '详见行囊'));
      if (this.currency.getAttribute('aria-label') !== money) this.currency.setAttribute('aria-label', money);
      this.xp.update('等级 ' + snapshot.level + ' 经验 ' + Math.round(snapshot.xp) + '/' + Math.round(snapshot.xpNext),
        snapshot.xp / Math.max(1, snapshot.xpNext), '等级 ' + snapshot.level);
    }
    if (world) this.sampleFrame();
    // The controller calls renderWorld(world) and then update(hud, world) inside the same animation
    // frame. Re-run the projection pass only when its inputs actually changed since that call.
    const tick = Math.max(snapshot.tick, this.world?.tick ?? 0);
    const stale = !this.world || this.world !== this.lastProjected || tick !== this.lastProjectedTick
      || snapshot.phase !== this.lastProjectedPhase || this.rect !== this.lastProjectedRect
      || this.floatingText.hasQueued;
    this.renderFrame(stale);
    this.showPickup(tick, !!(this.world && this.world.tick >= snapshot.tick ? this.world.bossHud : snapshot.bossHud));
  }

  renderWorld(world: WorldSnapshot): void {
    this.world = world;
    if (!this.root.hidden && this.snapshot) {
      this.syncOverlays();
      this.sampleFrame();
      this.renderFrame(true);
      this.showPickup(world.tick, !!world.bossHud);
    }
  }

  private sampleFrame() {
    if (!this.settings?.showFps || this.snapshot?.phase !== 'combat') return;
    const now = performance.now();
    if (now - this.lastFrame < 2) return;
    this.lastFrame = now;
    if (!this.sampleStart) { this.sampleStart = now; return; }
    this.sampleFrames++;
    const elapsed = now - this.sampleStart;
    if (elapsed < 500) return;
    setText(this.fps, '画面 ' + Math.round(this.sampleFrames * 1000 / elapsed) + '/秒');
    this.showFps(true);
    this.sampleStart = now;
    this.sampleFrames = 0;
  }

  private renderFrame(projectLabels: boolean) {
    const hud = this.snapshot!;
    const world = this.world;
    const tick = Math.max(hud.tick, world?.tick ?? 0);
    const currentWorld = world && world.tick >= hud.tick;
    const boss = currentWorld ? world.bossHud : hud.bossHud;
    const portal = currentWorld ? world.portal : hud.portal;
    const player = world?.player;
    const x = player?.x ?? 0, z = player?.z ?? 0;
    const r = this.rect;
    const project = this.project ?? projection(r, { x, y: z }, this.landscape.matches, this.portrait.matches);
    const bearing = (target: { x: number; z: number }) => {
      const point = project(target.x, 0, target.z);
      return point ? Math.atan2(point.x - r.x - r.width / 2, r.y + r.height / 2 - point.y)
        : Math.atan2(target.x - x, (z - target.z) * s);
    };
    hide(this.boss, !boss);
    if (boss) {
      setText(this.bossName, clean(boss.name, '首领'));
      const windup = boss.windup;
      const winding = windup && windup.startTick <= tick && windup.endTick > tick;
      setText(this.windup, winding ? '预警 ' + clean(windup.name, '首领招式') + ' ' +
        (Math.ceil((windup.endTick - tick) / 6) / 10).toFixed(1) + ' 秒' : '');
      this.mainHp.update('本体生命', boss.hpRatio, '本体 ' + Math.round(boss.hpRatio * 100) + '%');
      const thresholds = boss.thresholds?.join(',') ?? '';
      if (thresholds !== this.thresholds) {
        this.thresholds = thresholds;
        const track = this.mainHp.track;
        track.replaceChildren(...(boss.thresholds ?? []).map(value => {
          const mark = document.createElement('i');
          mark.className = 'ds-phase-mark';
          mark.style.left = percent(value);
          mark.setAttribute('aria-hidden', 'true');
          return mark;
        }));
        if (boss.thresholds) this.mainHp.meter.setAttribute('aria-description',
          '二阶段 ' + percent(boss.thresholds[0]) + '，三阶段 ' + percent(boss.thresholds[1]));
        else this.mainHp.meter.removeAttribute('aria-description');
      }
      for (let i = 0; i < this.parts.length; i++) {
        const bar = this.parts[i], part = boss.parts[i];
        hide(bar.meter, !part);
        if (part) {
          const name = clean(part.name, '部件');
          bar.update(name, part.hpRatio);
        }
      }
      this.poise.update('韧性', boss.poiseRatio, '韧性 ' + Math.round(boss.poiseRatio * 100));
    }
    hide(this.portal, !portal);
    const late = !!portal?.active && portal.canFinish === false;
    const metering = !!portal?.active && (portal.heldTicks ?? portal.progress) > 0;
    this.portal.classList.toggle('ds-window-short', late);
    this.extraction.meter.classList.toggle('ds-window-short', late);
    this.labels.classList.toggle('ds-window-short', late);
    if (metering && this.extraction.meter.hidden) this.extractionDirty = true;
    hide(this.extraction.meter, !metering);
    if (portal) {
      const pointing = portal.active && !!player;
      hide(this.compass, !pointing);
      if (pointing) {
        const turn = deg(bearing(portal));
        if (turn !== this.portalTurn) { this.portalTurn = turn; this.portalArrow.style.transform = turn; }
      }
      const next = portal.nextOpenTick === undefined ? portal.nextWindowSeconds : Math.max(0, portal.nextOpenTick - tick) / 60;
      const remaining = portal.windowEndExclusive === undefined ? portal.remainingSeconds
        : Math.max(0, portal.windowEndExclusive - tick) / 60;
      setText(this.portalTime, late ? '来不及撤离\n下次开启 ' + time(Math.ceil(next))
        : portal.active ? '光圈还剩 ' + Math.ceil(remaining) + ' 秒' : '距光圈开启 ' + time(Math.ceil(next)));
      if (metering) {
        const required = portal.requiredTicks ?? hud.utility.extractionTicks;
        const progress = portal.heldTicks === undefined ? portal.progress : portal.heldTicks / required;
        const label = '撤离 ' + formatExtraction(progress, required / 60, portal.heldTicks) + ' 秒';
        this.extraction.update('撤离进度', progress, label + (late ? '\n已来不及撤离，剩余 ' + Math.ceil(remaining) + ' 秒'
          : '\n圈内可移动，受伤不中断，离圈重计'));
      }
    }
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i], link = hud.links[i];
      hide(slot, !link);
      if (!link) continue;
      const root = link.slots[0];
      const id = root?.id ?? '';
      if (slot.dataset.spell !== id) {
        slot.dataset.spell = id;
        slot.replaceChildren(...(root ? [moduleIcon(root.id)] : []));
        slot.setAttribute('role', 'img');
        slot.setAttribute('aria-label', '第 ' + (i + 1) + ' 链 ' + (root ? MODULE_BY_ID[root.id].name : '空位'));
      }
      let timer: (typeof hud.cooldowns)[number] | undefined;
      if (root) for (const cd of hud.cooldowns) if (cd.uid === root.uid) { timer = cd; break; }
      const pending = timer && timer.end > timer.start ? (timer.end - tick) / (timer.end - timer.start) : 0;
      setStyle(slot, '--ds-recharge', recharge(pending));
    }
    let blinkTimer: (typeof hud.cooldowns)[number] | undefined;
    for (const cd of hud.cooldowns) if (cd.uid === 'blink') { blinkTimer = cd; break; }
    const pending = blinkTimer && blinkTimer.end > blinkTimer.start
      ? (blinkTimer.end - tick) / (blinkTimer.end - blinkTimer.start)
      : this.blinkStart !== undefined ? 1 - (tick - this.blinkStart) / blink.rechargeTicks : 0;
    setStyle(this.blinkButton, '--ds-recharge', recharge(pending));
    if (!projectLabels || hud.phase !== 'combat' || r.width <= 0 || r.height <= 0) return;
    // A surface that just appeared is measured once here; ResizeObserver keeps it fresh afterwards.
    if (this.obstaclesDirty || (metering && (this.extractionDirty || !this.extractionRect))) this.syncOverlays();
    this.lastProjected = world;
    this.lastProjectedTick = tick;
    this.lastProjectedPhase = hud.phase;
    this.lastProjectedRect = r;
    const blocked: HudRect[] = [];
    const important = new Set<string>();
    const hints: EdgeHint[] = [];
    if (player && world) {
      this.blockEntity(player, project, blocked);
      for (const entity of world.entities) {
        if (entity.kind === 'boss' || entity.kind === 'part' || entity.isElite) important.add(entity.uid);
        this.blockEntity(entity, project, blocked);
        if (entity.faction !== 'enemy' || entity.hpRatio <= 0) continue;
        const foot = project(entity.x, 0, entity.z);
        const head = project(entity.x, entity.height, entity.z);
        if (entity.ditherFade <= 0 && foot && head &&
          inside({ ...foot, width: 1, height: 1 }, r) && inside({ ...head, width: 1, height: 1 }, r)) continue;
        const angle = bearing(entity);
        if (entity.kind === 'boss') {
          hints.push({ kind: 'crown', angle, priority: 1, eta: 0, label: '首领' });
          if (boss?.windup && boss.windup.endTick > tick) {
            const eta = (boss.windup.endTick - tick) / 60;
            hints.push({ kind: 'sword', angle, priority: 0, eta, label: eta.toFixed(1) + ' 秒' });
          }
        } else if (entity.animState === 'windup') {
          const enemy = enemyByKey.get(entity.assetId + '|' + String(entity.isElite));
          if (!enemy) continue;
          const flight = enemy.behavior.kind === 'projectile' ? Math.hypot(entity.x - x, entity.z - z) / enemy.behavior.speed : 0;
          const eta = (1 - clamp(entity.animPhase)) * enemy.windupTicks / 60 + flight;
          hints.push({ kind: 'sword', angle, priority: eta < 1 ? 0 : 3, eta, label: eta.toFixed(1) + ' 秒' });
        } else if (Math.hypot(entity.x - x, entity.z - z) <= 6) {
          hints.push({ kind: 'sword', angle, priority: 3, eta: Infinity, label: '逼近 1' });
        }
      }
      for (const missile of world.projectiles) {
        if (missile.kind !== 'enemy' && missile.kind !== 'boss' && missile.kind !== 'environment') continue;
        const p = project(missile.x, missile.y, missile.z);
        if (p && inside({ ...p, width: 1, height: 1 }, r)) continue;
        const dx = missile.x - x, dz = missile.z - z;
        const speed2 = missile.vx ** 2 + missile.vz ** 2;
        const dot = -(dx * missile.vx + dz * missile.vz);
        const disc = dot ** 2 - speed2 * (dx ** 2 + dz ** 2 - (missile.radius + player.radius) ** 2);
        if (speed2 === 0 || dot <= 0 || disc < 0) continue;
        const eta = Math.max(0, (dot - Math.sqrt(disc)) / speed2);
        hints.push({ kind: 'sword', angle: bearing(missile), priority: eta < 1 ? 0 : 3,
          eta, label: eta.toFixed(1) + ' 秒' });
      }
      if (portal?.active) {
        const distance = Math.hypot(portal.x - x, portal.z - z);
        if (distance > portal.radius) hints.push({ kind: 'door', angle: bearing(portal),
          priority: 2, eta: 0, label: Math.round(distance) + ' 米 ' + (late ? '等下次' : Math.ceil(portal.remainingSeconds) + ' 秒') });
      }
      let count = 0, left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      const corner = (cx: number, cz: number) => {
        const p = project(cx, 0, cz);
        if (!p) return;
        count++;
        if (p.x < left) left = p.x;
        if (p.x > right) right = p.x;
        if (p.y < top) top = p.y;
        if (p.y > bottom) bottom = p.y;
      };
      for (const t of world.telegraphs) {
        // Circumscribe whole effects, including tips and danger cores. Perspective is
        // monotone along the edges of each ground-aligned bounding rectangle.
        const length = t.shape === 'line' || t.shape === 'cone' ? t.length : 0;
        const endX = t.x + Math.sin(t.yaw) * length, endZ = t.z + Math.cos(t.yaw) * length;
        const radius = Math.max(t.radius, t.shape === 'cone' ? length : 0);
        const minX = Math.min(t.x, endX) - radius, maxX = Math.max(t.x, endX) + radius;
        const minZ = Math.min(t.z, endZ) - radius, maxZ = Math.max(t.z, endZ) + radius;
        count = 0;
        left = top = Infinity;
        right = bottom = -Infinity;
        corner(minX, minZ);
        corner(minX, maxZ);
        corner(maxX, minZ);
        corner(maxX, maxZ);
        if (count === 0) continue;
        if (count < 4) { blocked.push(r); continue; }
        blocked.push({ x: left - 3, y: top - 3, width: right - left + 6, height: bottom - top + 6 });
      }
    } else {
      this.blockEntity({ x, z, radius: 0.5, height: 1.85 }, project, blocked);
    }
    if (metering && this.extractionRect) blocked.push(this.extractionRect);
    // InputController also drives this element when movement is owned externally.
    if (!this.joystick.hidden) {
      const stick = this.stickRect();
      this.clearStickArea(stick);
      blocked.push(stick);
    }
    for (const { rect } of this.obstacles) blocked.push(rect);
    this.placeHints(hints, blocked);
    this.placeAuraBadges(world?.entities ?? [], project, r, blocked);
    this.floatingText.update({ sessionId: this.session, tick, project, rect: r, obstacles: blocked,
      importantTargets: important, heroUid: player?.uid ?? '', reducedMotion: this.reduced.matches || this.reducedMotion });
  }

  private placeAuraBadges(entities: readonly RenderEntitySnapshot[], project: ProjectPoint, rect: HudRect, blocked: HudRect[]) {
    const px = this.world?.player.x ?? 0, pz = this.world?.player.z ?? 0;
    const candidates: { labels: AuraKey[]; score: number; face: HudRect }[] = [];
    for (const e of entities) {
      if (e.faction !== 'enemy' || e.hpRatio <= 0) continue;
      if (!(e.freezeTint > 0) && !e.auras?.length) continue;
      const tags: AuraKey[] = [];
      if (e.freezeTint > 0) tags.push('frozen');
      if (e.auras?.length) {
        for (const a of e.auras) {
          if (a === 'ice' && e.freezeTint > 0) continue;
          tags.push(a);
        }
      }
      if (!tags.length) continue;
      const face = this.faceBounds(e, project);
      if (!face || !intersects(face, rect)) continue;
      const dist = Math.hypot(e.x - px, e.z - pz);
      const priority = e.kind === 'boss' ? -100 : e.isElite ? -50 : 0;
      candidates.push({ labels: tags, score: priority + dist, face });
    }
    candidates.sort((a, b) => a.score - b.score);
    const limit = Math.min(24, candidates.length);
    let count = 0;
    for (const cand of candidates) {
      if (count >= limit) break;
      const view = this.auraBadges[count] ??= (() => {
        const div = element(this.labels, 'ds-enemy-auras');
        div.setAttribute('aria-hidden', 'true');
        return { node: div, sig: '', transform: '' };
      })();
      const sig = cand.labels.join(',');
      if (view.sig !== sig) {
        view.sig = sig;
        view.node.replaceChildren(...cand.labels.map(key => {
          const badge = document.createElement('span');
          badge.className = 'ds-aura-pip';
          badge.dataset.element = key;
          badge.textContent = auraMeta[key];
          return badge;
        }));
      }
      // Pips are fixed-size. Measure the actual strip once per length after a font/viewport change.
      let size = this.auraSizes.get(cand.labels.length);
      if (!size) {
        hide(view.node, false);
        const bounds = view.node.getBoundingClientRect();
        if (!bounds.width || !bounds.height) continue;
        size = { width: Math.ceil(bounds.width), height: Math.ceil(bounds.height) };
        this.auraSizes.set(cand.labels.length, size);
      }
      const slot = auraSlot(cand.face, size, rect, blocked);
      if (!slot) continue;
      blocked.push(slot);
      hide(view.node, false);
      const transform = 'translate3d(' + (slot.x + auraMargin) + 'px,' + (slot.y + auraMargin) + 'px,0)';
      if (view.transform !== transform) { view.transform = transform; view.node.style.transform = transform; }
      count++;
    }
    for (let i = count; i < this.auraBadges.length; i++) hide(this.auraBadges[i].node, true);
  }

  private faceBounds(e: Pick<RenderEntitySnapshot, 'x' | 'z' | 'height' | 'radius'>, project: ProjectPoint) {
    const head = project(e.x, e.height, e.z);
    if (!head) return;
    const left = project(e.x - e.radius, e.height, e.z);
    const radius = Math.max(14, left ? Math.abs(head.x - left.x) : 0);
    return { x: head.x - radius, y: head.y - radius - 10, width: radius * 2, height: radius * 2 + 10 };
  }

  private blockEntity(e: Pick<RenderEntitySnapshot, 'x' | 'z' | 'height' | 'radius'>, project: ProjectPoint, blocked: HudRect[]) {
    const box = this.faceBounds(e, project);
    if (box && intersects(box, this.rect)) blocked.push(box);
  }

  private hintView(): HintView {
    const node = element(this.labels, 'ds-edge');
    return { node, arrow: angleArrow(), label: document.createElement('span'),
      kind: '', text: '', key: '', turn: '', transform: '' };
  }

  private moveHint(view: HintView, x: number, y: number) {
    const transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)';
    if (view.transform !== transform) { view.transform = transform; view.node.style.transform = transform; }
  }

  private placeHints(hints: EdgeHint[], blocked: HudRect[]) {
    const r = this.rect;
    const merged = new Map<number, { count: number; hint: EdgeHint }>();
    const queue: EdgeHint[] = [];
    for (const hint of hints.sort((a, b) => Number(b.kind !== 'sword') - Number(a.kind !== 'sword') ||
      a.priority - b.priority || a.eta - b.eta)) {
      if (hint.kind === 'sword') {
        const key = (Math.round(hint.angle * 4 / Math.PI) + 8) % 8;
        const group = merged.get(key);
        if (group) { group.count++; continue; }
        merged.set(key, { hint, count: 1 });
      }
      queue.push(hint);
    }
    for (const { hint, count } of merged.values()) if (count > 1) hint.label = Number.isFinite(hint.eta) ? hint.label + ' ×' + count : '逼近 ' + count;
    const n = Math.min(24, queue.length);
    const sizes: Size[] = [];
    let misses: number[] | undefined;
    // Write pass: content, bearings and cache lookups. Labels with the same glyph shape share one size,
    // because the HUD sets tabular numerals and CJK glyphs share one advance.
    for (let i = 0; i < n; i++) {
      const hint = queue[i];
      const view = this.hints[i] ??= this.hintView();
      if (view.kind !== hint.kind) {
        view.kind = hint.kind;
        view.text = '';
        view.node.dataset.kind = hint.kind;
        view.node.replaceChildren(view.arrow, icon(hint.kind), view.label);
      }
      const turn = deg(hint.angle);
      if (view.turn !== turn) { view.turn = turn; view.arrow.style.transform = turn; }
      if (view.text !== hint.label) {
        view.text = hint.label;
        view.label.textContent = hint.label;
        view.key = hint.kind + '|' + glyphShape(hint.label);
      }
      const size = this.hintSizes.get(view.key);
      if (size) sizes[i] = size;
      else {
        hide(view.node, false);
        (misses ??= []).push(i);
      }
    }
    for (let i = n; i < this.hints.length; i++) hide(this.hints[i].node, true);
    // Read pass, only for label shapes never seen this viewport (a handful per raid).
    if (misses) {
      for (const i of misses) {
        const view = this.hints[i];
        const { width, height } = view.node.getBoundingClientRect();
        sizes[i] = { width, height };
        if (width && height) this.hintSizes.set(view.key, sizes[i]);
      }
    }
    const reserved: HudRect[] = [];
    for (let i = 0; i < n; i++) {
      const { width, height } = sizes[i], view = this.hints[i];
      const dx = Math.sin(queue[i].angle), dy = -Math.cos(queue[i].angle);
      const sx = (r.width / 2 - width / 2 - 8) / Math.abs(dx);
      const sy = (r.height / 2 - height / 2 - 8) / Math.abs(dy);
      const x = r.x + (r.width - width) / 2 + Math.min(sx, sy) * dx;
      const y = r.y + (r.height - height) / 2 + Math.min(sx, sy) * dy;
      const xEdge = dx >= 0 ? r.x + r.width - width - 8 : r.x + 8;
      const yEdge = dy >= 0 ? r.y + r.height - height - 8 : r.y + 8;
      let fits = false;
      // Keep the original arrow bearing while sliding along the nearest two edges.
      for (const vertical of [sx < sy, sx >= sy]) {
        for (let step = 0; step < 35; step++) {
          const offset = Math.ceil(step / 2) * (step % 2 ? -1 : 1) * 12;
          const b = { x: vertical ? xEdge : x + offset, y: vertical ? y + offset : yEdge, width, height };
          if (b.x < r.x + 7.99 || b.y < r.y + 7.99 || b.x + width > r.x + r.width - 7.99 ||
            b.y + height > r.y + r.height - 7.99 || blocked.some(other => intersects(other, b))) continue;
          this.moveHint(view, b.x, b.y);
          blocked.push(b);
          reserved.push(b);
          fits = true;
          break;
        }
        if (fits) break;
      }
      const critical = queue[i].priority < 3;
      if (!fits && critical) {
        // Keep critical indicators at the perimeter even when projected obstacles fill it.
        let fallback: HudRect | undefined;
        for (let slot = 0; slot < 12 && !fallback; slot++) {
          const candidate = {
            x: r.x + 8 + (slot % 3) * (r.width - width - 16) / 2,
            y: slot < 6 ? r.y + 8 + Math.floor(slot / 3) * height
              : r.y + r.height - 8 - (1 + Math.floor((slot - 6) / 3)) * height,
            width, height,
          };
          if (!reserved.some(other => intersects(other, candidate))) fallback = candidate;
        }
        fallback ??= { x, y, width, height };
        this.moveHint(view, fallback.x, fallback.y);
        blocked.push(fallback);
        reserved.push(fallback);
      }
      hide(view.node, !fits && !critical);
    }
  }

  dispose(): void {
    this.clearInput();
    this.abort.abort();
    this.observer.disconnect();
    this.overlayWatch.disconnect();
    this.floatingText.dispose();
    this.root.remove();
  }
}
