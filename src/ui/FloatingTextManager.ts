import type { FloatingTextEvent } from '../types/game';

/** All measurements are in viewport CSS pixels, including the safety margin. */
export interface HudRect { x: number; y: number; width: number; height: number }
export type ProjectPoint = (x: number, y: number, z: number) => { x: number; y: number } | null;
export interface FloatingFrame {
  sessionId: string;
  tick: number;
  rect: HudRect;
  project: ProjectPoint;
  obstacles: readonly HudRect[];
  heroUid: string;
  importantTargets?: ReadonlySet<string>;
  reducedMotion: boolean;
}
export interface FloatingBounds extends HudRect {
  id: string;
  tier: FloatingTextEvent['tier'];
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function intersects(a: HudRect, b: HudRect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}
export function inside(a: HudRect, r: HudRect): boolean {
  return a.x >= r.x && a.y >= r.y && a.x + a.width <= r.x + r.width && a.y + a.height <= r.y + r.height;
}

/**
 * Collapses a label to its glyph-advance signature. The HUD renders tabular numerals, so every
 * digit has one width, and CJK ideographs share one full-width advance. Labels with equal
 * signatures in the same style class therefore lay out to identical boxes.
 */
export function glyphShape(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code >= 48 && code <= 57 ? '0' : code >= 0x2e80 ? '\u4e00' : text[i];
  }
  return out;
}

/** A pooled span that stays mounted. Every style write is compared against the last value written. */
type View = {
  node: HTMLSpanElement;
  visible: boolean;
  transform: string;
  opacity: string;
  text: string;
  playerHit: boolean;
  crit: string;
  kill: string;
};

type Hit = {
  event: FloatingTextEvent;
  view: View;
  born: number;
  order: number;
  amount: number;
  mergeKey: string | null;
  width: number;
  height: number;
  slot: number;
  priority: number;
  importantKill: boolean;
  kickResolved: boolean;
  kickX: number;
  placed: boolean;
  lastX: number;
  lastY: number;
};

const life = [78, 54, 48, 42];
const names = { triune: '三相天灾', fusion: '星界巨像融合', break: '击破' };
const margin = 6; // Include ink, shadow blur and >= 2px safety buffer around each label.
const maxVisible = 48;
const POP_MAX_SCALE = 1.28;

function formatAmount(amount: number): string {
  const value = Math.round(amount);
  return value >= 10000 ? value.toLocaleString('en-US') : String(value);
}

function textFor(hit: Hit): string {
  const { kind, isKill, tier } = hit.event;
  if (kind === 'reaction') return hit.event.recipeLabel ?? '';
  if ((kind === 'triune' || kind === 'break') && hit.event.recipeLabel) return hit.event.recipeLabel;
  if (kind === 'triune' || kind === 'fusion' || kind === 'break') return names[kind];
  const value = formatAmount(hit.amount);
  if (kind === 'heal') return '+' + value;
  if (kind === 'shield') return '吸收 ' + value;
  if (!isKill) return '−' + value;
  return hit.importantKill || tier <= 1 ? '−' + value + ' 击杀' : '−' + value + '!';
}

function setTransform(view: View, transform: string) {
  if (view.transform !== transform) { view.transform = transform; view.node.style.transform = transform; }
}
function setVisible(view: View, visible: boolean) {
  if (view.visible !== visible) { view.visible = visible; view.node.style.visibility = visible ? 'visible' : 'hidden'; }
}
function setOpacity(view: View, opacity: string) {
  if (view.opacity !== opacity) { view.opacity = opacity; view.node.style.opacity = opacity; }
}

/** One frame in, one preflight pass, then and only then publish visible labels. */
export class FloatingTextManager {
  private readonly hits: Hit[] = [];
  private readonly merging = new Map<string, Hit>();
  private readonly seen = new Set<string>();
  private readonly queue: { event: FloatingTextEvent; tick?: number }[] = [];
  private readonly bounds: FloatingBounds[] = [];
  private readonly pool: View[] = [];
  /** Unscaled label boxes keyed by style class and glyph signature. */
  private readonly sizeCache = new Map<string, { w: number; h: number }>();
  private sessionId?: string;
  private sequence = 0;

  constructor(private readonly host: HTMLElement, private readonly announce?: (message: string) => void) {}

  emit(event: FloatingTextEvent, tick?: number): void {
    if (this.seen.has(event.id)) return;
    this.seen.add(event.id);
    if (this.seen.size > 2048) this.seen.delete(this.seen.values().next().value!);
    this.queue.push({ event, tick });
  }

  /** True while emitted events still wait for their first projection pass. */
  get hasQueued(): boolean { return this.queue.length > 0; }

  /** Forget cached label sizes after zoom, DPR or font changes. */
  resetMeasurements(): void {
    this.sizeCache.clear();
    for (const hit of this.hits) hit.width = 0;
  }

  getActiveBounds(): FloatingBounds[] {
    return this.bounds.map(b => ({ ...b }));
  }

  private acquire(): View {
    const pooled = this.pool.pop();
    if (pooled) return pooled;
    const node = document.createElement('span');
    node.className = 'ds-float-text';
    node.style.visibility = 'hidden';
    this.host.append(node);
    return { node, visible: false, transform: '', opacity: '', text: '', playerHit: false, crit: '', kill: '' };
  }

  private add(event: FloatingTextEvent, tick: number, importantTarget: boolean): void {
    const { kind, isCrit, isKill, targetUid, damageType } = event;
    const importantKill = kind === 'damage' && isKill && importantTarget;
    const tier: FloatingTextEvent['tier'] = kind === 'break' || kind === 'triune' || kind === 'fusion' ? 0
      : kind === 'reaction' ? 1
      : kind === 'shield' || kind === 'heal' ? 2
      : isCrit || importantKill || event.tier === 1 ? 1 : 3;
    const amount = kind === 'shield' && event.absorbed > 0 ? event.absorbed : event.amount;
    if (tier > 0 && kind !== 'reaction' && !(Math.round(amount) > 0)) return;
    if (kind === 'reaction' && !event.recipeLabel) return;
    // Multiplication keeps fractional tick thresholds exact. Never extend a window on merge.
    const key = kind !== 'reaction' && !isKill && (tier === 3 || tier === 2)
      ? targetUid + '|' + kind + '|' + (damageType ?? '') : null;
    const previous = key && this.merging.get(key);
    if (previous && (tick - previous.born) * 100 < (kind === 'heal' ? 28 : 24) * 60) {
      previous.amount += amount;
      previous.width = 0;
      previous.event = { ...event, tier, id: previous.event.id };
      return;
    }
    const view = this.acquire();
    const node = view.node;
    const element = damageType ?? 'physical';
    const tierText = String(tier);
    if (node.dataset.tier !== tierText) node.dataset.tier = tierText;
    if (node.dataset.kind !== kind) node.dataset.kind = kind;
    if (node.dataset.element !== element) node.dataset.element = element;
    setVisible(view, false);
    setOpacity(view, '1');
    const hit: Hit = {
      event: { ...event, tier }, view, born: tick, amount, mergeKey: key, width: 0, height: 0,
      slot: 0, order: this.sequence++, priority: 0, importantKill, kickResolved: false, kickX: 0,
      placed: false, lastX: 0, lastY: 0,
    };
    this.hits.push(hit);
    if (key) this.merging.set(key, hit);
  }

  /** Park the span hidden in place. It stays mounted, so recycling never touches the DOM tree. */
  private drop(hit: Hit): void {
    if (hit.mergeKey && this.merging.get(hit.mergeKey) === hit) this.merging.delete(hit.mergeKey);
    setVisible(hit.view, false);
    if (this.pool.length < maxVisible) this.pool.push(hit.view);
    else hit.view.node.remove();
  }

  update(frame: FloatingFrame): void {
    if (this.sessionId !== undefined && frame.sessionId !== this.sessionId) this.clear();
    this.sessionId = frame.sessionId;
    this.bounds.length = 0;
    for (const item of this.queue) {
      const { event } = item;
      const tick = item.tick ?? frame.tick;
      const importantTarget = !!frame.importantTargets?.has(event.targetUid);
      if (event.kind === 'damage' && event.absorbed > 0) {
        this.add({ ...event, id: event.id + ':shield', kind: 'shield', tier: 2, amount: event.absorbed,
          isKill: false, isCrit: false }, tick, false);
      }
      this.add(event, tick, importantTarget);
    }
    this.queue.length = 0;
    for (let i = this.hits.length - 1; i >= 0; i--) {
      const hit = this.hits[i];
      if (frame.tick - hit.born >= life[hit.event.tier]) {
        this.drop(hit);
        this.hits.splice(i, 1);
        continue;
      }
      hit.priority = hit.event.targetUid === frame.heroUid ? 0 : frame.importantTargets?.has(hit.event.targetUid) ? 1 : 2;
    }
    this.hits.sort((a, b) => a.event.tier - b.event.tier || a.priority - b.priority || a.order - b.order);
    while (this.hits.length > maxVisible) this.drop(this.hits.pop()!);
    // Write pass: content for new or merged labels, sizes from the glyph-shape cache. Only true misses
    // are measured afterwards, in one batch, with the scale transform cleared so boxes stay unscaled.
    let misses: { hit: Hit; key: string }[] | undefined;
    for (const hit of this.hits) {
      if (hit.width) continue;
      const view = hit.view, node = view.node, { event } = hit;
      const playerHit = event.kind === 'damage' && event.targetUid === frame.heroUid;
      if (view.playerHit !== playerHit) { view.playerHit = playerHit; node.classList.toggle('ds-player-hit', playerHit); }
      const crit = String(Boolean(event.isCrit)), kill = String(Boolean(event.isKill));
      if (view.crit !== crit) { view.crit = crit; node.dataset.crit = crit; }
      if (view.kill !== kill) { view.kill = kill; node.dataset.kill = kill; }
      const text = textFor(hit);
      if (view.text !== text) { view.text = text; node.textContent = text; }
      const key = event.tier + '|' + event.kind + '|' + (node.dataset.element ?? '') + '|' + playerHit + '|' + glyphShape(text);
      const size = this.sizeCache.get(key);
      if (size) {
        hit.width = size.w;
        hit.height = size.h;
      } else {
        setTransform(view, '');
        (misses ??= []).push({ hit, key });
      }
    }
    if (misses) {
      for (const { hit, key } of misses) {
        const box = hit.view.node.getBoundingClientRect();
        hit.width = Math.ceil(box.width);
        hit.height = Math.ceil(box.height);
        if (hit.width && hit.height) this.sizeCache.set(key, { w: hit.width, h: hit.height });
      }
    }
    const announcements = new Set<string>();
    let retained = 0;
    for (const hit of this.hits) {
      const { tier, id, x, y, z, sourceX, sourceZ } = hit.event;
      const view = hit.view;
      const anchor = frame.project(x, y, z);
      const rise = frame.reducedMotion ? 0 : tier === 1 ? 18 : 12;
      const maxScale = !frame.reducedMotion && tier <= 1 ? POP_MAX_SCALE : 1;
      if (anchor && !hit.kickResolved) {
        hit.kickResolved = true;
        if (tier > 0) {
          let dirX = hit.order % 2 === 0 ? 1 : -1;
          if (sourceX !== undefined && sourceZ !== undefined) {
            const src = frame.project(sourceX, y, sourceZ);
            if (src && Math.abs(anchor.x - src.x) > 1) dirX = Math.sign(anchor.x - src.x);
          }
          hit.kickX = (tier === 1 ? 10 : 5) * dirX;
        }
      }
      const kickX = frame.reducedMotion ? 0 : hit.kickX;
      const box = anchor && this.place(hit, anchor, rise, kickX, maxScale, frame);
      if (!box) {
        if (tier === 0) {
          announcements.add(textFor(hit));
          setVisible(view, false);
          this.hits[retained++] = hit;
        } else this.drop(hit);
        continue;
      }
      this.hits[retained++] = hit;
      this.bounds.push({ ...box, id, tier, left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height });

      const total = life[tier];
      const age = Math.max(0, frame.tick - hit.born);
      const t = Math.min(1, age / total);
      const easeOut = 1 - Math.pow(1 - t, 3);
      const offsetY = frame.reducedMotion ? 0 : rise * (1 - easeOut);
      const kickProgress = frame.reducedMotion ? 0 : 1 - Math.pow(1 - Math.min(1, age / 14), 3);
      const scale = maxScale > 1 ? 1 + (maxScale - 1) * Math.pow(1 - Math.min(1, age / 7), 2) : 1;
      const maxW = Math.ceil(hit.width * maxScale);
      const maxH = Math.ceil(hit.height * maxScale);
      const baseX = box.x + margin + (kickX < 0 ? -kickX : 0);
      const padX = (maxW - hit.width * scale) * 0.5;
      const padY = (maxH - hit.height * scale) * 0.5;
      const tx = Math.round((baseX + kickX * kickProgress + padX) * 10) / 10;
      const ty = Math.round((box.y + margin + offsetY + padY) * 10) / 10;

      // transform-origin: 0 0 lives in hud.css, so the hot loop only writes what changed.
      setTransform(view, scale > 1.001
        ? 'translate3d(' + tx + 'px,' + ty + 'px,0) scale(' + scale.toFixed(3) + ')'
        : 'translate3d(' + tx + 'px,' + ty + 'px,0)');
      const fadeStart = total * 0.7;
      const opacity = !frame.reducedMotion && age > fadeStart
        ? Math.max(0, 1 - (age - fadeStart) / (total - fadeStart))
        : 1;
      setOpacity(view, opacity < 0.999 ? opacity.toFixed(3) : '1');
      setVisible(view, true);
    }
    this.hits.length = retained;
    this.announce?.([...announcements].join('　'));
  }

  private place(hit: Hit, p: { x: number; y: number }, rise: number, kickX: number, maxScale: number, frame: FloatingFrame): HudRect | null {
    const maxW = Math.ceil(hit.width * maxScale);
    const maxH = Math.ceil(hit.height * maxScale);
    const width = maxW + Math.abs(kickX) + margin * 2;
    const height = maxH + rise + margin * 2;
    const center = Math.round(p.x - width / 2), above = Math.round(p.y - height - 10);
    const left = Math.round(p.x - width - 22), right = Math.round(p.x + 22);
    const side = Math.round(p.y - height / 2);
    const slots: [number, number][] = [
      [center, above], [left, side], [right, side], [left, above], [right, above],
      [center, above - height], [left, above - height], [right, above - height],
      [center - width, above], [center + width, above], [center, above - 2 * height],
    ];
    const valid = (x: number, y: number): HudRect | null => {
      const box = { x, y, width, height };
      if (!inside(box, frame.rect) || frame.obstacles.some(b => intersects(box, b))
        || this.bounds.some(b => intersects(box, b))) return null;
      return box;
    };
    const current = slots[hit.slot];
    if (current) {
      const box = valid(current[0], current[1]);
      if (box) {
        hit.placed = true;
        hit.lastX = box.x;
        hit.lastY = box.y;
        return box;
      }
    }
    let bestIndex = -1;
    let bestBox: HudRect | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < slots.length; i++) {
      if (i === hit.slot) continue;
      const box = valid(slots[i][0], slots[i][1]);
      if (!box) continue;
      if (!hit.placed) {
        hit.slot = i;
        hit.placed = true;
        hit.lastX = box.x;
        hit.lastY = box.y;
        return box;
      }
      const dist = Math.hypot(box.x - hit.lastX, box.y - hit.lastY);
      if (dist < bestDist) {
        bestDist = dist;
        bestIndex = i;
        bestBox = box;
      }
    }
    if (bestBox) {
      hit.slot = bestIndex;
      hit.placed = true;
      hit.lastX = bestBox.x;
      hit.lastY = bestBox.y;
      return bestBox;
    }
    return null;
  }

  clear(): void {
    for (const hit of this.hits) this.drop(hit);
    this.hits.length = this.bounds.length = this.queue.length = this.sequence = 0;
    this.seen.clear();
    this.merging.clear();
    this.sessionId = undefined;
    this.announce?.('');
  }

  dispose(): void {
    this.clear();
    for (const view of this.pool) view.node.remove();
    this.pool.length = 0;
    this.sizeCache.clear();
  }
}
