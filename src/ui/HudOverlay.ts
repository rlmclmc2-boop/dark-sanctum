import { CLASS_DEFS } from '../data/classes';
import { ENEMY_DEFS } from '../data/enemies';
import { MODULE_BY_ID } from '../data/mageModules';
import type {
  DeepReadonly, FloatingTextEvent, GameSettings, HudSnapshot, RenderEntitySnapshot, WorldSnapshot,
} from '../types/game';
import { FloatingTextManager, inside, intersects, type HudRect, type ProjectPoint } from './FloatingTextManager';
import { icon, moduleIcon } from './shared';

type HudAction = 'bag' | 'pause' | 'resume' | 'blink';
type EdgeHint = { kind: 'sword' | 'crown' | 'door'; angle: number; priority: number; eta: number; label: string };
type Point = { x: number; y: number };
type Move = (x: number, z: number) => void;
const tiers = ['', 'I', 'II', 'III', 'IV', 'V', 'VI'];
const movementKeys = new Set(['KeyW', 'KeyS', 'KeyA', 'KeyD', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
const enemyCatalog = Object.values(ENEMY_DEFS);
const blink = CLASS_DEFS['hero-4'].blink;
const s = Math.sqrt(3) / 2, c = 0.5;
const clamp = (n: number, min = 0, max = 1) => Math.max(min, Math.min(max, n));
const deg = (radians: number) => 'rotate(' + radians + 'rad)';
const percent = (value: number) => (100 * clamp(value)).toFixed(2) + '%';
const time = (seconds: number) => String(Math.floor(seconds / 60)).padStart(2, '0') + ':' +
  String(Math.floor(seconds % 60)).padStart(2, '0');
export function formatExtraction(progress: number, seconds = 4) {
  const total = seconds.toFixed(1);
  const completedTenths = Math.round(seconds * 10);
  const elapsed = progress >= 1 ? total : (Math.min(completedTenths - 1,
    Math.floor(clamp(progress) * seconds * 10)) / 10).toFixed(1);
  return elapsed + ' / ' + total;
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
function gauge(host: HTMLElement, cls: string) {
  const meter = element(host, 'ds-meter ' + cls);
  const label = element(meter, 'ds-meter-label', 'span');
  const track = element(meter, 'ds-meter-track', 'span');
  meter.setAttribute('role', 'meter');
  meter.setAttribute('aria-valuemin', '0');
  meter.setAttribute('aria-valuemax', '100');
  let last = '';
  return {
    meter,
    update(name: string, value: number, text = name) {
      const amount = Math.round(100 * clamp(value));
      setStyle(track, '--ds-fill', percent(value));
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

export class HudOverlay {
  readonly root = document.createElement('div');
  private readonly top = element(this.root, 'ds-hud-top');
  private readonly telemetry = element(this.top, 'ds-telemetry');
  private readonly stats = element(this.telemetry, 'ds-hud-stats');
  private readonly message = element(this.telemetry, 'ds-hud-announcement');
  private readonly portal = element(this.telemetry, 'ds-hud-portal');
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
  private readonly bag = button(this.bottom, 'bag', '行囊');
  private readonly pause = button(this.bottom, 'pause', '暂停');
  readonly blinkButton = button(this.bottom, 'blink', '闪现');
  private readonly blinkFeedback = element(this.bottom, 'ds-blink-feedback', 'span');
  private readonly pips = element(this.blinkButton, 'ds-charges', 'span');
  private readonly labels = element(this.root, 'ds-hud-labels');
  readonly floatingText = new FloatingTextManager(this.labels, text => {
    setText(this.message, text);
    this.message.hidden = !text;
    this.stats.hidden = !!text;
  });
  private readonly hints: HTMLElement[] = [];
  private readonly auraBadges: HTMLElement[] = [];
  private readonly abort = new AbortController();
  private readonly reduced = matchMedia('(prefers-reduced-motion: reduce)');
  private readonly landscape = matchMedia('(orientation: landscape) and (max-height: 500px)');
  private readonly portrait = matchMedia('(orientation: portrait)');
  private readonly canvas: HTMLCanvasElement | null;
  private readonly held = new Set<string>();
  private readonly observer: ResizeObserver;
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

  constructor(host: HTMLElement, private readonly onAction: (action: HudAction) => void, private readonly move?: Move) {
    this.root.className = 'ds-hud';
    this.root.hidden = true;
    this.root.setAttribute('aria-label', '战斗状态');
    this.message.setAttribute('role', 'status');
    this.fans.setAttribute('role', 'group');
    this.fans.setAttribute('aria-label', '自动法阵冷却');
    const compass = document.createElement('span');
    compass.className = 'ds-compass';
    compass.setAttribute('aria-hidden', 'true');
    compass.append(this.portalArrow);
    this.portal.append(icon('door'), compass, this.portalTime);
    this.meniscus.setAttribute('aria-hidden', 'true');
    this.shield.before(icon('shield'));
    this.pips.append(document.createElement('i'), document.createElement('i'));
    this.joystick.hidden = this.message.hidden = this.extraction.meter.hidden = this.fps.hidden = true;
    this.blinkFeedback.hidden = true;
    this.blinkFeedback.setAttribute('role', 'status');
    this.labels.setAttribute('aria-hidden', 'true');
    host.append(this.root);
    this.canvas = host.ownerDocument.querySelector<HTMLCanvasElement>('#game-canvas');
    this.observer = new ResizeObserver(() => this.measure());
    this.observer.observe(this.field);
    this.observer.observe(this.root);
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
    this.joystick.style.transform = 'translate(' + (e.clientX - r.x - 48) + 'px,' + (e.clientY - r.y - 48) + 'px)';
    this.clearStickArea();
    this.moveStick(e);
  };

  private clearStickArea() {
    const tutorial = document.querySelector('.ds-tutorial-combat:not(.ds-clear-stick)');
    if (tutorial && intersects(tutorial.getBoundingClientRect(), this.joystick.getBoundingClientRect())) {
      tutorial.classList.add('ds-clear-stick');
    }
  }

  private readonly moveStick = (e: PointerEvent) => {
    if (!this.stick || e.pointerId !== this.stick.id) return;
    const dx = e.clientX - this.stick.x, dy = e.clientY - this.stick.y;
    const len = Math.hypot(dx, dy);
    const scale = Math.min(1, 48 / (len || 1));
    this.thumb.style.transform = 'translate(' + (dx * scale) + 'px,' + (dy * scale) + 'px)';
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
    this.joystick.hidden = true;
    document.querySelector('.ds-tutorial-combat')?.classList.remove('ds-clear-stick');
    if (stick !== undefined && this.canvas?.hasPointerCapture(stick)) this.canvas.releasePointerCapture(stick);
    if (finger !== undefined && this.blinkButton.hasPointerCapture(finger)) this.blinkButton.releasePointerCapture(finger);
    this.sendMotion(0, 0);
  };

  private readonly resize = () => {
    this.clearInput();
    this.measure();
  };

  private measure() {
    if (this.root.hidden) return;
    const topH = this.top.getBoundingClientRect().height;
    const mode = !this.landscape.matches || topH >= 44 ? 'normal' : topH >= 20 ? 'compact' : 'side';
    if (this.root.dataset.mode !== mode) this.root.dataset.mode = mode;
    const { x, y, width, height } = this.field.getBoundingClientRect();
    this.rect = { x, y, width, height };
  }

  getBattlefieldRect(): HudRect {
    this.measure();
    return { ...this.rect };
  }

  setProjector(project?: ProjectPoint) { this.project = project; }

  emitFloatingText(event: FloatingTextEvent): void {
    if (this.settings?.damageNumbers !== false || event.tier === 0) this.floatingText.emit(event);
  }

  update(snapshot: HudSnapshot, world?: WorldSnapshot | null, settings?: DeepReadonly<GameSettings>): void {
    const prev = this.snapshot;
    const session = JSON.stringify([snapshot.sessionId, snapshot.raidId]);
    const changed = this.session !== session;
    const active = ['combat', 'paused', 'fullBag', 'levelUp'].includes(snapshot.phase);
    if (changed || (prev?.phase === 'combat' && snapshot.phase !== 'combat')) {
      this.clearInput();
      this.floatingText.clear();
      this.lastUpdate = -Infinity;
      this.world = undefined;
      this.blinkStart = undefined;
      this.sampleStart = this.sampleFrames = this.lastFrame = 0;
      this.fps.hidden = true;
      this.session = session;
    }
    if (settings && this.settings?.damageNumbers && !settings.damageNumbers) this.floatingText.clear();
    if (settings) this.settings = settings;
    if (!this.settings?.showFps) {
      hide(this.fps, true);
      this.sampleStart = this.sampleFrames = 0;
    }
    this.snapshot = snapshot;
    if (world !== undefined) this.world = world ?? undefined;
    if (this.root.hidden === active) {
      this.root.hidden = !active;
      if (active) this.measure();
    }
    if (!active) return;
    const paused = snapshot.phase === 'paused';
    const unslotted = snapshot.unslottedPoolCount ?? 0;
    if (changed || prev?.phase !== snapshot.phase || unslotted !== (prev?.unslottedPoolCount ?? 0)) {
      const action = paused ? '继续' : '暂停';
      const count = document.createElement('span');
      count.className = 'ds-pending-modules';
      count.textContent = '待编 ' + unslotted;
      this.pause.replaceChildren(icon(paused ? 'resume' : 'pause'), action, ...(unslotted > 0 ? [count] : []));
      this.pause.setAttribute('aria-label', action + (unslotted > 0 ? ' ' + count.textContent : ''));
    }
    const rejected = snapshot.blinkRejectedTick;
    const showReject = snapshot.phase === 'combat' && snapshot.blinkRejectReason && rejected !== undefined
      && snapshot.tick >= rejected && snapshot.tick - rejected < 75;
    hide(this.blinkFeedback, !showReject);
    if (showReject) setText(this.blinkFeedback, snapshot.blinkRejectReason === 'blocked' ? '前方受阻' : '充能不足');
    const health = snapshot.hp + '/' + snapshot.stats.maxHp + '/' + snapshot.shield;
    if (health !== this.lastHealth) {
      this.lastHealth = health;
      const { hp, shield, stats: { maxHp } } = snapshot;
      setText(this.hpCurrent, String(Math.round(hp)));
      setText(this.hpLimit, '/' + Math.round(maxHp));
      setText(this.shield, String(Math.round(shield)));
      hide(this.guard, Math.round(shield) === 0);
      this.globe.classList.toggle('ds-low-hp', hp <= maxHp * 0.25);
      this.globe.setAttribute('aria-label', '生命 ' + this.hp.textContent + ' 护盾 ' + this.shield.textContent);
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
    if (snapshot.tick - this.lastUpdate >= 6 || snapshot.tick < this.lastUpdate || prev?.phase !== snapshot.phase) {
      this.lastUpdate = snapshot.tick;
      setText(this.stats, time(snapshot.elapsedSeconds) + '　折磨 ' + tiers[snapshot.torment] + '　击杀 ' + snapshot.kills);
      setText(this.legion, '军团 ' + snapshot.minionCount + '/' + snapshot.minionCap);
      setText(this.items, '易失 ' + snapshot.volatileCount + '　永存 ' + snapshot.protectedCount);
      this.xp.update('等级 ' + snapshot.level + ' 经验 ' + Math.round(snapshot.xp) + '/' + Math.round(snapshot.xpNext),
        snapshot.xp / Math.max(1, snapshot.xpNext), '等级 ' + snapshot.level);
    }
    if (world) this.sampleFrame();
    this.renderFrame();
  }

  renderWorld(world: WorldSnapshot): void {
    this.world = world;
    if (!this.root.hidden && this.snapshot) {
      this.sampleFrame();
      this.renderFrame();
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
    setText(this.fps, Math.round(this.sampleFrames * 1000 / elapsed) + ' 帧');
    hide(this.fps, false);
    this.sampleStart = now;
    this.sampleFrames = 0;
  }


  private renderFrame() {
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
      this.parts.forEach((bar, i) => {
        const part = boss.parts[i];
        hide(bar.meter, !part);
        if (part) {
          const name = clean(part.name, '部件');
          const short = this.portrait.matches && boss.parts.length > 1 ? i === 0 ? '左卫' : '右卫' : name;
          bar.update(name, part.hpRatio, short);
        }
      });
      this.poise.update('韧性', boss.poiseRatio, '韧性 ' + Math.round(boss.poiseRatio * 100));
    }
    hide(this.portal, !portal);
    hide(this.extraction.meter, !portal?.active || !(portal.progress > 0));
    if (portal) {
      hide(this.portalArrow, !portal.active || !player);
      if (!this.portalArrow.hidden) this.portalArrow.style.transform = deg(bearing(portal));
      setText(this.portalTime, portal.active ? '关窗 ' + Math.ceil(portal.remainingSeconds) + ' 秒'
        : '下一撤离窗 ' + time(Math.ceil(portal.nextWindowSeconds)));
      if (!this.extraction.meter.hidden) {
        const total = hud.utility.extractionTicks / 60;
        this.extraction.update('撤离读条', portal.progress,
          '撤离 ' + formatExtraction(portal.progress, total) + ' 秒\n圈内可移动，受伤不中断，离圈重置');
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
        slot.setAttribute('aria-label', '法阵 ' + (i + 1) + ' ' + (root ? MODULE_BY_ID[root.id].name : '空位'));
      }
      const timer = root && hud.cooldowns.find(cd => cd.uid === root.uid);
      const pending = timer && timer.end > timer.start ? (timer.end - tick) / (timer.end - timer.start) : 0;
      setStyle(slot, '--ds-recharge', percent(pending));
    }
    const blinkTimer = hud.cooldowns.find(cd => cd.uid === 'blink');
    const pending = blinkTimer && blinkTimer.end > blinkTimer.start
      ? (blinkTimer.end - tick) / (blinkTimer.end - blinkTimer.start)
      : this.blinkStart !== undefined ? 1 - (tick - this.blinkStart) / blink.rechargeTicks : 0;
    setStyle(this.blinkButton, '--ds-recharge', percent(pending));
    if (hud.phase !== 'combat' || r.width <= 0 || r.height <= 0) return;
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
          const enemy = enemyCatalog.find(e => e.assetId === entity.assetId && e.isEliteVariant === entity.isElite);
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
          priority: 2, eta: 0, label: Math.round(distance) + ' 米 ' + Math.ceil(portal.remainingSeconds) + ' 秒' });
      }
      for (const t of world.telegraphs) {
        // Circumscribe whole effects, including tips and danger cores. Perspective is
        // monotone along the edges of each ground-aligned bounding rectangle.
        const length = t.shape === 'line' || t.shape === 'cone' ? t.length : 0;
        const endX = t.x + Math.sin(t.yaw) * length, endZ = t.z + Math.cos(t.yaw) * length;
        const radius = Math.max(t.radius, t.shape === 'cone' ? length : 0);
        const minX = Math.min(t.x, endX) - radius, maxX = Math.max(t.x, endX) + radius;
        const minZ = Math.min(t.z, endZ) - radius, maxZ = Math.max(t.z, endZ) + radius;
        const points = [project(minX, 0, minZ), project(minX, 0, maxZ), project(maxX, 0, minZ), project(maxX, 0, maxZ)];
        const valid = points.filter((p): p is Point => !!p);
        if (valid.length === 0) continue;
        if (valid.length < 4) { blocked.push(r); continue; }
        const left = Math.min(...valid.map(p => p.x)), top = Math.min(...valid.map(p => p.y));
        blocked.push({ x: left - 3, y: top - 3, width: Math.max(...valid.map(p => p.x)) - left + 6,
          height: Math.max(...valid.map(p => p.y)) - top + 6 });
      }
    } else {
      this.blockEntity({ x, z, radius: 0.5, height: 1.85 }, project, blocked);
    }
    if (!this.extraction.meter.hidden) blocked.push(this.extraction.meter.getBoundingClientRect());
    // InputController also drives this element when movement is owned externally.
    if (!this.joystick.hidden) {
      this.clearStickArea();
      blocked.push(this.joystick.getBoundingClientRect());
    }
    for (const overlay of document.querySelectorAll<HTMLElement>('.ds-tutorial:not([hidden]), .ds-toast:not([hidden])')) {
      const box = overlay.getBoundingClientRect();
      if (box.width && box.height) blocked.push(box);
    }
    this.placeHints(hints, blocked);
    this.placeAuraBadges(world?.entities ?? [], project, r, blocked);
    this.floatingText.update({ sessionId: this.session, tick, project, rect: r, obstacles: blocked,
      importantTargets: important, heroUid: player?.uid ?? '', reducedMotion: this.reduced.matches ||
        !!this.settings?.reducedMotion || !!this.root.closest('[data-reduced-motion="true"]') });
  }

  private placeAuraBadges(entities: readonly RenderEntitySnapshot[], project: ProjectPoint, rect: HudRect, blocked: HudRect[]) {
    const auraMeta: Record<'fire' | 'water' | 'ice' | 'lightning' | 'frozen', string> = {
      fire: '火', water: '水', ice: '冰', lightning: '雷', frozen: '冻',
    };
    const px = this.world?.player.x ?? 0, pz = this.world?.player.z ?? 0;
    const candidates: { e: RenderEntitySnapshot; labels: (keyof typeof auraMeta)[]; score: number; x: number; y: number }[] = [];
    for (const e of entities) {
      if (e.faction !== 'enemy' || e.hpRatio <= 0) continue;
      const tags: (keyof typeof auraMeta)[] = [];
      if (e.freezeTint > 0) tags.push('frozen');
      if (e.auras?.length) {
        for (const a of e.auras) {
          if (a === 'ice' && e.freezeTint > 0) continue;
          tags.push(a);
        }
      }
      if (!tags.length) continue;
      const p = project(e.x, e.height + 0.35, e.z);
      if (!p || p.x < rect.x + 12 || p.x > rect.x + rect.width - 12 || p.y < rect.y + 10 || p.y > rect.y + rect.height - 10) continue;
      const dist = Math.hypot(e.x - px, e.z - pz);
      const priority = e.kind === 'boss' ? -100 : e.isElite ? -50 : 0;
      candidates.push({ e, labels: tags, score: priority + dist, x: Math.round(p.x), y: Math.round(p.y) });
    }
    candidates.sort((a, b) => a.score - b.score);
    const limit = Math.min(24, candidates.length);
    const placed: { x: number; y: number }[] = [];
    let count = 0;
    for (const c of candidates) {
      if (count >= limit) break;
      if (placed.some(pt => Math.abs(pt.x - c.x) < 28 && Math.abs(pt.y - c.y) < 22)) continue;
      placed.push({ x: c.x, y: c.y });
      // Register the rune strip (20px pips, 2px gaps, bottom-centred) so floating text never lands on it.
      const stripWidth = c.labels.length * 22 - 2;
      blocked.push({ x: c.x - stripWidth / 2 - 2, y: c.y - 22, width: stripWidth + 4, height: 24 });
      const node = this.auraBadges[count] ??= (() => {
        const div = element(this.labels, 'ds-enemy-auras');
        div.setAttribute('aria-hidden', 'true');
        return div;
      })();
      const sig = c.labels.join(',');
      if (node.dataset.auras !== sig) {
        node.dataset.auras = sig;
        node.replaceChildren(...c.labels.map(key => {
          const badge = document.createElement('span');
          badge.className = 'ds-aura-pip';
          badge.dataset.element = key;
          badge.textContent = auraMeta[key];
          return badge;
        }));
      }
      node.hidden = false;
      node.style.transform = 'translate3d(' + c.x + 'px,' + c.y + 'px,0) translate(-50%,-100%)';
      count++;
    }
    for (let i = count; i < this.auraBadges.length; i++) this.auraBadges[i].hidden = true;
  }

  private blockEntity(e: Pick<RenderEntitySnapshot, 'x' | 'z' | 'height' | 'radius'>, project: ProjectPoint, blocked: HudRect[]) {
    const head = project(e.x, e.height, e.z);
    if (!head) return;
    const left = project(e.x - e.radius, e.height, e.z);
    const radius = Math.max(14, left ? Math.abs(head.x - left.x) : 0);
    const box = { x: head.x - radius, y: head.y - radius - 10, width: radius * 2, height: radius * 2 + 10 };
    if (intersects(box, this.rect)) blocked.push(box);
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
    for (let i = 0; i < n; i++) {
      const hint = queue[i];
      const node = this.hints[i] ??= element(this.labels, 'ds-edge');
      if (node.dataset.kind !== hint.kind) {
        node.dataset.kind = hint.kind;
        node.replaceChildren(angleArrow(), icon(hint.kind), document.createElement('span'));
      }
      node.hidden = false;
      (node.firstElementChild as HTMLElement).style.transform = deg(hint.angle);
      setText(node.lastElementChild as HTMLElement, hint.label);
    }
    for (let i = n; i < this.hints.length; i++) this.hints[i].hidden = true;
    const sizes = this.hints.slice(0, n).map(h => h.getBoundingClientRect());
    const reserved: HudRect[] = [];
    for (let i = 0; i < n; i++) {
      const { width, height } = sizes[i], node = this.hints[i];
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
          node.style.transform = 'translate(' + b.x + 'px,' + b.y + 'px)';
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
        const fallback = Array.from({ length: 12 }, (_, slot) => ({
          x: r.x + 8 + (slot % 3) * (r.width - width - 16) / 2,
          y: slot < 6 ? r.y + 8 + Math.floor(slot / 3) * height
            : r.y + r.height - 8 - (1 + Math.floor((slot - 6) / 3)) * height,
          width, height,
        })).find(box => !reserved.some(other => intersects(other, box))) ?? { x, y, width, height };
        node.style.transform = 'translate(' + fallback.x + 'px,' + fallback.y + 'px)';
        blocked.push(fallback);
        reserved.push(fallback);
      }
      node.hidden = !fits && !critical;
    }
  }

  dispose(): void {
    this.clearInput();
    this.abort.abort();
    this.observer.disconnect();
    this.floatingText.dispose();
    this.root.remove();
  }
}

