import type { ArenaLayout, CombatEntity, RenderEntitySnapshot, Vec2 } from '../types/game';
import {
  circleContact, createArenaLayout, distanceSquaredXZ, firstObstacle, type GroundDisk,
} from '../systems/DungeonGenerator';

type Filter = (unit: CombatEntity) => boolean;
type Bounds = { left: number; right: number; top: number; bottom: number };
type Entry = {
  uid: string; bounds: Bounds; seen: number;
} & ({ entity: CombatEntity; pillar: null } | { entity: null; pillar: GroundDisk });
export interface SweepHit {
  uid: string;
  t: number;
  point: Vec2;
  hard: boolean;
  entity: CombatEntity | null;
}
const CELL = 2;
const cell = (v: number) => Math.floor(v / CELL);
const bounds = (a: Vec2, b: Vec2, padding: number): Bounds => ({
  left: cell(Math.min(a.x, b.x) - padding), right: cell(Math.max(a.x, b.x) + padding),
  top: cell(Math.min(a.z, b.z) - padding), bottom: cell(Math.max(a.z, b.z) + padding),
});
const byId = (a: { uid: string }, b: { uid: string }) => a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0;
const near = (point: Vec2) => (a: CombatEntity, b: CombatEntity) =>
  distanceSquaredXZ(a.positionXZ, point) - distanceSquaredXZ(b.positionXZ, point) || byId(a, b);
const pointAt = (from: Vec2, to: Vec2, t: number): Vec2 =>
  ({ x: from.x + (to.x - from.x) * t, z: from.z + (to.z - from.z) * t });
const selectable = (unit: CombatEntity) => unit.alive && unit.targetable && unit.kind !== 'pet';

/** One index per live arena. Only the simulation owns the entity references. */
export class SpatialIndex {
  private readonly cells = new Map<number, Set<Entry>>();
  private readonly units = new Map<string, Entry>();
  private readonly steering = new Map<string, { pillar: GroundDisk; sign: number }>();
  private generation = 0;
  readonly movement = new Map<string, NonNullable<RenderEntitySnapshot['moveReason']>>();

  constructor(readonly layout: ArenaLayout = createArenaLayout()) {
    layout.pillars.forEach((pillar, i) => {
      const entry: Entry = {
        uid: 'pillar/' + i, entity: null, pillar, seen: 0, bounds: bounds(pillar, pillar, pillar.radius),
      };
      this.register(entry);
    });
  }

  // Coordinates stay within the 100 m arena. A numeric cell key avoids allocating strings per query.
  private visit(box: Bounds, fn: (key: number) => void, except?: Bounds) {
    for (let x = box.left; x <= box.right; x++) {
      for (let z = box.top; z <= box.bottom; z++) {
        if (except && x >= except.left && x <= except.right && z >= except.top && z <= except.bottom) continue;
        fn(x * 65536 + z);
      }
    }
  }

  private register(entry: Entry, old?: Bounds) {
    this.visit(entry.bounds, key => {
      let bucket = this.cells.get(key);
      if (!bucket) this.cells.set(key, bucket = new Set());
      bucket.add(entry);
    }, old);
  }

  private unregister(entry: Entry, next?: Bounds) {
    this.visit(entry.bounds, key => {
      const bucket = this.cells.get(key);
      if (bucket?.delete(entry) && bucket.size === 0) this.cells.delete(key);
    }, next);
  }

  upsert(entity: CombatEntity): void {
    const { positionXZ, radius, uid } = entity;
    const next = bounds(positionXZ, positionXZ, radius);
    const entry = this.units.get(uid);
    if (entry && entry.entity) {
      entry.entity = entity;
      const old = entry.bounds;
      if (old.left === next.left && old.right === next.right && old.top === next.top && old.bottom === next.bottom) return;
      this.unregister(entry, next);
      entry.bounds = next;
      this.register(entry, old);
    } else {
      const added: Entry = { uid, entity, bounds: next, pillar: null, seen: 0 };
      this.units.set(uid, added);
      this.register(added);
    }
  }

  remove(uid: string): void {
    const entry = this.units.get(uid);
    if (entry) this.unregister(entry);
    this.units.delete(uid);
    this.steering.delete(uid);
  }

  get(uid: string): CombatEntity | undefined { return this.units.get(uid)?.entity ?? undefined; }

  all(): CombatEntity[] {
    const result: CombatEntity[] = [];
    for (const entry of this.units.values()) if (entry.entity && selectable(entry.entity)) result.push(entry.entity);
    return result.sort(byId);
  }

  private collect(box: Bounds) {
    const found: Entry[] = [];
    const generation = ++this.generation;
    // Finish deduplication before calling any user predicate, which may run another query.
    this.visit(box, key => {
      const bucket = this.cells.get(key);
      if (!bucket) return;
      for (const entry of bucket) {
        if (entry.seen === generation) continue;
        entry.seen = generation;
        if (!entry.entity || selectable(entry.entity)) found.push(entry);
      }
    });
    return found;
  }

  /** Areas use ground centres. Physical radii enter only continuous contact tests. */
  circle(origin: Vec2, radius: number, filter?: Filter): CombatEntity[] {
    const result: CombatEntity[] = [];
    for (const { entity } of this.collect(bounds(origin, origin, radius))) {
      if (entity && distanceSquaredXZ(origin, entity.positionXZ) <= radius * radius && (!filter || filter(entity))) {
        result.push(entity);
      }
    }
    return result.sort(near(origin));
  }

  sector(origin: Vec2, direction: Vec2, radius: number, angleDeg: number, filter?: Filter): CombatEntity[] {
    const threshold = Math.cos(angleDeg * Math.PI / 360) * Math.hypot(direction.x, direction.z);
    return this.circle(origin, radius, unit => {
      const x = unit.positionXZ.x - origin.x, z = unit.positionXZ.z - origin.z;
      return x * direction.x + z * direction.z >= threshold * Math.hypot(x, z) - 1e-10 && (!filter || filter(unit));
    });
  }

  line(from: Vec2, to: Vec2, width: number, filter?: Filter): CombatEntity[] {
    const dx = to.x - from.x, dz = to.z - from.z, length = Math.hypot(dx, dz);
    if (!length) return this.circle(from, width / 2, filter);
    const result: CombatEntity[] = [];
    for (const { entity } of this.collect(bounds(from, to, width / 2))) {
      if (!entity) continue;
      const x = entity.positionXZ.x - from.x, z = entity.positionXZ.z - from.z;
      const along = dx * x + dz * z;
      if (along >= 0 && along <= length * length + 1e-10 && Math.abs(x * dz - z * dx) <= width * length / 2
          && (!filter || filter(entity))) result.push(entity);
    }
    return result.sort(near(from));
  }

  /** Contacts beyond the first wall/pillar are unreachable even for piercing shots. */
  sweep(from: Vec2, to: Vec2, radius = 0, filter?: Filter): SweepHit[] {
    const hits: SweepHit[] = [];
    let stop = Infinity;
    let hardId = 'wall';
    for (const axis of ['x', 'z'] as const) {
      const delta = to[axis] - from[axis];
      if (!delta) continue;
      const edge = delta < 0 ? this.layout.min + radius : this.layout.max - radius;
      const t = (edge - from[axis]) / delta;
      if (t >= 0 && t <= 1 && t < stop) { stop = t; hardId = 'wall/' + axis; }
    }
    for (const { uid, entity, pillar } of this.collect(bounds(from, to, radius))) {
      if (entity && filter && !filter(entity)) continue;
      const disk = pillar ?? { ...entity.positionXZ, radius: entity.radius };
      const t = circleContact(from, to, disk, radius);
      if (t === Infinity) continue;
      if (pillar) {
        if (t < stop || (t === stop && uid < hardId)) { stop = t; hardId = uid; }
      } else hits.push({ uid, t, hard: false, point: pointAt(from, to, t), entity });
    }
    if (stop !== Infinity) hits.push({ uid: hardId, t: stop, hard: true, point: pointAt(from, to, stop), entity: null });
    return hits.filter(hit => hit.t <= stop).sort((a, b) => a.t - b.t || Number(b.hard) - Number(a.hard) || byId(a, b));
  }

  visible(from: Vec2, to: Vec2, radius = 0): boolean {
    return firstObstacle(this.layout, from, to, radius) === Infinity;
  }

  clip(from: Vec2, to: Vec2, radius = 0): Vec2 {
    return pointAt(from, to, Math.min(1, firstObstacle(this.layout, from, to, radius)));
  }

  slide(from: Vec2, to: Vec2, radius: number): Vec2 {
    let point = from;
    let remaining = { x: to.x - from.x, z: to.z - from.z };
    for (let iteration = 0; iteration < 2; iteration++) {
      const end = { x: point.x + remaining.x, z: point.z + remaining.z };
      const [hit] = this.sweep(point, end, radius, () => false);
      if (!hit) return end;
      const pillar = hit.uid.startsWith('pillar/') ? this.layout.pillars[Number(hit.uid.slice(7))] : undefined;
      const dx = pillar ? hit.point.x - pillar.x : hit.uid === 'wall/x' ? -Math.sign(remaining.x) : 0;
      const dz = pillar ? hit.point.z - pillar.z : hit.uid === 'wall/z' ? -Math.sign(remaining.z) : 0;
      const length = Math.hypot(dx, dz);
      if (!length) return point;
      const nx = dx / length, nz = dz / length;
      const inward = Math.min(0, remaining.x * nx + remaining.z * nz);
      remaining = { x: (remaining.x - inward * nx) * (1 - hit.t),
        z: (remaining.z - inward * nz) * (1 - hit.t) };
      if (Math.hypot(remaining.x, remaining.z) < 1e-10) return hit.point;
      // Keep a tangential retry clear of roundoff at the contact boundary.
      const clearance = 1e-9;
      point = { x: hit.point.x + nx * clearance, z: hit.point.z + nz * clearance };
    }
    return this.clip(point, { x: point.x + remaining.x, z: point.z + remaining.z }, radius);
  }

  separateEnemies(): void {
    const bodies = this.all().filter(u => u.kind === 'enemy');
    const offsets = new Map(bodies.map(u => [u.uid, { x: 0, z: 0 }]));
    for (const u of bodies) {
      const offset = offsets.get(u.uid)!;
      const neighbors = this.collect(bounds(u.positionXZ, u.positionXZ, u.radius)).sort(byId);
      for (const { entity: other } of neighbors) {
        if (other?.kind !== 'enemy' || byId(u, other) >= 0) continue;
        const x = u.positionXZ.x - other.positionXZ.x, z = u.positionXZ.z - other.positionXZ.z;
        const distance = Math.hypot(x, z);
        const overlap = 0.85 * (u.radius + other.radius) - distance;
        if (overlap <= 0) continue;
        const push = Math.min(0.02, overlap / 2);
        const dx = (distance ? x / distance : -1) * push, dz = (distance ? z / distance : 0) * push;
        offset.x += dx;
        offset.z += dz;
        const opposite = offsets.get(other.uid)!;
        opposite.x -= dx;
        opposite.z -= dz;
      }
    }
    for (const u of bodies) {
      if (this.movement.get(u.uid) === 'dash') continue;
      const { x, z } = offsets.get(u.uid)!;
      const length = Math.hypot(x, z);
      if (!length) continue;
      const scale = Math.min(1, 0.02 / length);
      const from = u.positionXZ;
      u.positionXZ = this.slide(from, { x: from.x + x * scale, z: from.z + z * scale }, u.radius);
      this.upsert(u);
    }
  }

  project(point: Vec2, radius = 0): Vec2 {
    const limit = (n: number) => Math.max(this.layout.min + radius, Math.min(this.layout.max - radius, n));
    let x = limit(point.x), z = limit(point.z);
    for (const p of this.layout.pillars) {
      const dx = x - p.x, dz = z - p.z, d = Math.hypot(dx, dz), r = p.radius + radius;
      if (d >= r) continue;
      x = p.x + (d ? dx / d : 1) * (r + 1e-8);
      z = p.z + (d ? dz / d : 0) * (r + 1e-8);
    }
    return { x, z };
  }

  /** Steer along a tangent to the first blocking disk, retaining the chosen
   * side until sight clears so a moving target cannot induce left/right jitter. */
  moveToward(entity: CombatEntity, target: Vec2, step: number): void {
    const from = entity.positionXZ;
    entity.positionXZ = this.steer(entity.uid, from, target, step, entity.radius);
    if (distanceSquaredXZ(from, entity.positionXZ) > 1e-12) this.movement.set(entity.uid, 'walk');
    this.upsert(entity);
  }

  steer(uid: string, from: Vec2, target: Vec2, step: number, radius: number): Vec2 {
    const distance = Math.sqrt(distanceSquaredXZ(from, target));
    if (!distance || step <= 0) return from;
    let first = Infinity, blocker: GroundDisk | null = null;
    for (const pillar of this.layout.pillars) {
      const t = circleContact(from, target, pillar, radius);
      if (t < first) { first = t; blocker = pillar; }
    }
    let next: Vec2;
    if (blocker) {
      const x = blocker.x - from.x, z = blocker.z - from.z;
      const old = this.steering.get(uid);
      const cross = x * (target.z - from.z) - z * (target.x - from.x);
      const sign = old?.pillar === blocker ? old.sign : cross < 0 ? -1 : 1;
      this.steering.set(uid, { pillar: blocker, sign });
      const angle = Math.atan2(z, x) + sign * Math.asin(Math.min(1, (radius + blocker.radius + 0.01) / Math.hypot(x, z)));
      next = { x: from.x + step * Math.cos(angle), z: from.z + step * Math.sin(angle) };
    } else {
      this.steering.delete(uid);
      next = pointAt(from, target, Math.min(1, step / distance));
    }
    return this.clip(from, next, radius);
  }
}
