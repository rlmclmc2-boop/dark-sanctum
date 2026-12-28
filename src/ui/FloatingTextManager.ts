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

type Hit = {
  event: FloatingTextEvent;
  node: HTMLSpanElement;
  born: number;
  order: number;
  amount: number;
  mergeKey: string | null;
  width: number;
  height: number;
  slot: number;
  priority: number;
};
const life = [78, 54, 48, 42];
const names = { triune: '三相天灾', fusion: '星界巨像融合', break: '首领击破' };
const margin = 6; // Include ink, shadow blur and the gap around each label.
const maxVisible = 48;

function textFor(hit: Hit): string {
  const { kind, isKill } = hit.event;
  if (kind === 'reaction') return hit.event.recipeLabel ?? '';
  if (kind === 'triune' && hit.event.recipeLabel) return hit.event.recipeLabel;
  if (kind === 'triune' || kind === 'fusion' || kind === 'break') return names[kind];
  const value = Math.round(hit.amount);
  if (kind === 'heal') return '+' + value;
  if (kind === 'shield') return '吸收 ' + value;
  return '−' + value + (isKill ? ' 击杀' : '');
}

/** One frame in, one preflight pass, then and only then publish visible labels. */
export class FloatingTextManager {
  private readonly hits: Hit[] = [];
  private readonly merging = new Map<string, Hit>();
  private readonly seen = new Set<string>();
  private readonly queue: { event: FloatingTextEvent; tick?: number }[] = [];
  private readonly bounds: FloatingBounds[] = [];
  private readonly pool: HTMLSpanElement[] = [];
  private sessionId?: string;
  private sequence = 0;

  constructor(private readonly host: HTMLElement, private readonly announce?: (message: string) => void) {}

  emit(event: FloatingTextEvent, tick?: number): void {
    if (this.seen.has(event.id)) return;
    this.seen.add(event.id);
    if (this.seen.size > 2048) this.seen.delete(this.seen.values().next().value!);
    this.queue.push({ event, tick });
  }

  getActiveBounds(): FloatingBounds[] {
    return this.bounds.map(b => ({ ...b }));
  }

  private add(event: FloatingTextEvent, tick: number): void {
    const { kind, isCrit, isKill, targetUid, damageType } = event;
    const tier = kind === 'break' || kind === 'triune' || kind === 'fusion' ? 0
      : kind === 'reaction' ? 1
      : kind === 'shield' || kind === 'heal' ? 2 : isCrit || event.tier === 1 ? 1 : 3;
    const amount = kind === 'shield' && event.absorbed > 0 ? event.absorbed : event.amount;
    if (tier > 0 && kind !== 'reaction' && !(amount > 0)) return;
    if (kind === 'reaction' && !event.recipeLabel) return;
    // Multiplication keeps fractional tick thresholds exact. Never extend a window on merge.
    const key = kind !== 'reaction' && !isKill && (tier === 3 || tier === 2) ? JSON.stringify([targetUid, kind, damageType]) : null;
    const previous = key && this.merging.get(key);
    if (previous && (tick - previous.born) * 100 < (kind === 'heal' ? 28 : 24) * 60) {
      previous.amount += amount;
      previous.width = 0;
      previous.event = { ...event, tier, id: previous.event.id };
      return;
    }
    const node = this.pool.pop() ?? document.createElement('span');
    node.className = 'ds-float-text';
    node.dataset.tier = String(tier);
    node.dataset.kind = kind;
    node.dataset.element = damageType ?? 'physical';
    node.style.visibility = 'hidden';
    const hit: Hit = { event: { ...event, tier }, node, born: tick, amount, mergeKey: key, width: 0,
      height: 0, slot: 0, order: this.sequence++, priority: 0 };
    this.hits.push(hit);
    if (key) this.merging.set(key, hit);
  }

  private drop(hit: Hit): void {
    if (hit.mergeKey && this.merging.get(hit.mergeKey) === hit) this.merging.delete(hit.mergeKey);
    hit.node.remove();
    if (this.pool.length < maxVisible) this.pool.push(hit.node);
  }

  update(frame: FloatingFrame): void {
    if (this.sessionId !== undefined && frame.sessionId !== this.sessionId) this.clear();
    this.sessionId = frame.sessionId;
    this.bounds.length = 0;
    for (const item of this.queue) {
      const { event } = item;
      const tick = item.tick ?? frame.tick;
      if (event.kind === 'damage' && event.absorbed > 0) {
        this.add({ ...event, id: event.id + ':shield', kind: 'shield', tier: 2, amount: event.absorbed,
          isKill: false, isCrit: false }, tick);
      }
      this.add(event, tick);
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
    // Batch all text writes before measuring real CJK glyphs, pseudo-elements and line boxes.
    for (const hit of this.hits) {
      if (hit.width) continue;
      hit.node.classList.toggle('ds-player-hit', hit.event.kind === 'damage' && hit.event.targetUid === frame.heroUid);
      hit.node.textContent = textFor(hit);
      if (!hit.node.parentNode) this.host.append(hit.node);
    }
    for (const hit of this.hits) {
      if (hit.width) continue;
      const box = hit.node.getBoundingClientRect();
      hit.width = Math.ceil(box.width);
      hit.height = Math.ceil(box.height);
    }
    let announcement = '';
    let retained = 0;
    for (const hit of this.hits) {
      const { tier, id, x, y, z } = hit.event;
      const anchor = frame.project(x, y, z);
      const rise = frame.reducedMotion ? 0 : tier === 1 ? 18 : 12;
      const box = anchor && this.place(hit, anchor, rise, frame);
      if (!box) {
        if (tier === 0) {
          if (!announcement) announcement = textFor(hit);
          hit.node.style.visibility = 'hidden';
          this.hits[retained++] = hit;
        } else this.drop(hit);
        continue;
      }
      this.hits[retained++] = hit;
      this.bounds.push({ ...box, id, tier, left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height });
      const age = Math.max(0, frame.tick - hit.born);
      const offset = Math.round(rise * Math.pow(1 - Math.min(1, age / 12), 3));
      hit.node.style.transform = 'translate3d(' + (box.x + margin) + 'px,' + (box.y + margin + offset) + 'px,0)';
      hit.node.style.visibility = 'visible';
    }
    this.hits.length = retained;
    this.announce?.(announcement);
  }

  private place(hit: Hit, p: { x: number; y: number }, rise: number, frame: FloatingFrame): HudRect | null {
    const width = hit.width + margin * 2, height = hit.height + margin * 2 + rise;
    const center = Math.round(p.x - width / 2), above = Math.round(p.y - height - 10);
    const left = Math.round(p.x - width - 22), right = Math.round(p.x + 22);
    const side = Math.round(p.y - height / 2);
    const slots = [
      [center, above], [left, side], [right, side], [left, above], [right, above],
      [center, above - height], [left, above - height], [right, above - height],
      [center - width, above], [center + width, above], [center, above - 2 * height],
    ];
    for (let pass = -1; pass < slots.length; pass++) {
      if (pass === hit.slot) continue;
      const index = pass < 0 ? hit.slot : pass;
      const [x, y] = slots[index];
      const box = { x, y, width, height };
      if (!inside(box, frame.rect) || frame.obstacles.some(b => intersects(box, b))
        || this.bounds.some(b => intersects(box, b))) continue;
      hit.slot = index;
      return box;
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
    this.pool.length = 0;
  }
}
