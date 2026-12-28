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
const GRID_DIM = 56;
const GRID_OFFSET = 28;
const cellIdx = (v: number) => {
  const c = Math.floor(v / CELL) + GRID_OFFSET;
  return c < 0 ? 0 : c >= GRID_DIM ? GRID_DIM - 1 : c;
};
const byId = (a: { uid: string }, b: { uid: string }) => a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0;
const near = (point: Vec2) => (a: CombatEntity, b: CombatEntity) =>
  distanceSquaredXZ(a.positionXZ, point) - distanceSquaredXZ(b.positionXZ, point) || byId(a, b);
const pointAt = (from: Vec2, to: Vec2, t: number): Vec2 =>
  ({ x: from.x + (to.x - from.x) * t, z: from.z + (to.z - from.z) * t });
const selectable = (unit: CombatEntity) => unit.alive && unit.targetable && unit.kind !== 'pet';

function circleContactXZ(
  fromX: number, fromZ: number, toX: number, toZ: number,
  targetX: number, targetZ: number, targetRadius: number, radius: number,
): number {
  const x = fromX - targetX, z = fromZ - targetZ;
  const dx = toX - fromX, dz = toZ - fromZ;
  const a = dx * dx + dz * dz;
  const b = x * dx + z * dz;
  const sumR = radius + targetRadius;
  const c = x * x + z * z - sumR * sumR;
  if (c < -1e-10) return 0;
  if (!a || b >= 0) return Infinity;
  const discriminant = b * b - a * c;
  if (discriminant < 0) return Infinity;
  const t = Math.max(0, (-b - Math.sqrt(discriminant)) / a);
  return t <= 1 ? t : Infinity;
}

/** One index per live arena. Only the simulation owns the entity references. */
export class SpatialIndex {
  private readonly grid: (Entry[] | null)[] = new Array(GRID_DIM * GRID_DIM).fill(null);
  private readonly units = new Map<string, Entry>();
  private readonly steering = new Map<string, { pillar: GroundDisk; sign: number }>();
  private readonly scratchStack: Entry[][] = [];
  private scratchDepth = 0;
  private readonly sepBodies: CombatEntity[] = [];
  private sepX = new Float64Array(128);
  private sepZ = new Float64Array(128);
  private readonly sepIndex = new Map<string, number>();
  private readonly sepNeighbors: CombatEntity[] = [];
  private readonly hardHitBuf = { t: Infinity, pillarIndex: -1, wallAxis: 0 as 0 | 1 | 2 };
  private generation = 0;
  readonly movement = new Map<string, NonNullable<RenderEntitySnapshot['moveReason']>>();

  constructor(readonly layout: ArenaLayout = createArenaLayout()) {
    layout.pillars.forEach((pillar, i) => {
      const entry: Entry = {
        uid: 'pillar/' + i, entity: null, pillar, seen: 0,
        bounds: {
          left: cellIdx(pillar.x - pillar.radius), right: cellIdx(pillar.x + pillar.radius),
          top: cellIdx(pillar.z - pillar.radius), bottom: cellIdx(pillar.z + pillar.radius),
        },
      };
      this.register(entry, entry.bounds.left, entry.bounds.right, entry.bounds.top, entry.bounds.bottom, false, 0, 0, 0, 0);
    });
  }

  private register(
    entry: Entry, left: number, right: number, top: number, bottom: number,
    hasOld: boolean, oldLeft: number, oldRight: number, oldTop: number, oldBottom: number,
  ) {
    for (let x = left; x <= right; x++) {
      const row = x * GRID_DIM;
      for (let z = top; z <= bottom; z++) {
        if (hasOld && x >= oldLeft && x <= oldRight && z >= oldTop && z <= oldBottom) continue;
        const idx = row + z;
        let bucket = this.grid[idx];
        if (!bucket) this.grid[idx] = bucket = [];
        bucket.push(entry);
      }
    }
  }

  private unregister(
    entry: Entry, oldLeft: number, oldRight: number, oldTop: number, oldBottom: number,
    hasNext: boolean, nextLeft: number, nextRight: number, nextTop: number, nextBottom: number,
  ) {
    for (let x = oldLeft; x <= oldRight; x++) {
      const row = x * GRID_DIM;
      for (let z = oldTop; z <= oldBottom; z++) {
        if (hasNext && x >= nextLeft && x <= nextRight && z >= nextTop && z <= nextBottom) continue;
        const bucket = this.grid[row + z];
        if (!bucket) continue;
        const i = bucket.indexOf(entry);
        if (i >= 0) {
          const last = bucket.length - 1;
          if (i !== last) bucket[i] = bucket[last];
          bucket.pop();
        }
      }
    }
  }

  upsert(entity: CombatEntity): void {
    const { positionXZ, radius, uid } = entity;
    const left = cellIdx(positionXZ.x - radius);
    const right = cellIdx(positionXZ.x + radius);
    const top = cellIdx(positionXZ.z - radius);
    const bottom = cellIdx(positionXZ.z + radius);
    const entry = this.units.get(uid);
    if (entry && entry.entity) {
      entry.entity = entity;
      const old = entry.bounds;
      if (old.left === left && old.right === right && old.top === top && old.bottom === bottom) return;
      const ol = old.left, or = old.right, ot = old.top, ob = old.bottom;
      this.unregister(entry, ol, or, ot, ob, true, left, right, top, bottom);
      old.left = left;
      old.right = right;
      old.top = top;
      old.bottom = bottom;
      this.register(entry, left, right, top, bottom, true, ol, or, ot, ob);
    } else {
      const added: Entry = { uid, entity, bounds: { left, right, top, bottom }, pillar: null, seen: 0 };
      this.units.set(uid, added);
      this.register(added, left, right, top, bottom, false, 0, 0, 0, 0);
    }
  }

  remove(uid: string): void {
    const entry = this.units.get(uid);
    if (entry) {
      const b = entry.bounds;
      this.unregister(entry, b.left, b.right, b.top, b.bottom, false, 0, 0, 0, 0);
    }
    this.units.delete(uid);
    this.steering.delete(uid);
  }

  get(uid: string): CombatEntity | undefined { return this.units.get(uid)?.entity ?? undefined; }

  all(): CombatEntity[] {
    const result: CombatEntity[] = [];
    for (const entry of this.units.values()) if (entry.entity && selectable(entry.entity)) result.push(entry.entity);
    return result.sort(byId);
  }

  allies(out: CombatEntity[]): CombatEntity[] {
    out.length = 0;
    for (const entry of this.units.values()) {
      const e = entry.entity;
      if (e && selectable(e) && e.faction === 'ally') out.push(e);
    }
    if (out.length > 1) out.sort(byId);
    return out;
  }

  private collectInto(left: number, right: number, top: number, bottom: number): Entry[] {
    let found = this.scratchStack[this.scratchDepth];
    if (!found) this.scratchStack[this.scratchDepth] = found = [];
    this.scratchDepth++;
    found.length = 0;
    const generation = ++this.generation;
    // Finish deduplication before calling any user predicate, which may run another query.
    for (let x = left; x <= right; x++) {
      const row = x * GRID_DIM;
      for (let z = top; z <= bottom; z++) {
        const bucket = this.grid[row + z];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const entry = bucket[i];
          if (entry.seen === generation) continue;
          entry.seen = generation;
          if (!entry.entity || selectable(entry.entity)) found.push(entry);
        }
      }
    }
    return found;
  }

  /** Areas use ground centres. Physical radii enter only continuous contact tests. */
  circle(origin: Vec2, radius: number, filter?: Filter): CombatEntity[] {
    const result: CombatEntity[] = [];
    const r2 = radius * radius;
    const ox = origin.x, oz = origin.z;
    const found = this.collectInto(cellIdx(ox - radius), cellIdx(ox + radius), cellIdx(oz - radius), cellIdx(oz + radius));
    try {
      for (let i = 0; i < found.length; i++) {
        const entity = found[i].entity;
        if (!entity) continue;
        const dx = ox - entity.positionXZ.x, dz = oz - entity.positionXZ.z;
        if (dx * dx + dz * dz <= r2 && (!filter || filter(entity))) result.push(entity);
      }
    } finally {
      this.scratchDepth--;
    }
    return result.sort(near(origin));
  }

  countInCircle(origin: Vec2, radius: number, filter?: Filter): number {
    let count = 0;
    const r2 = radius * radius;
    const ox = origin.x, oz = origin.z;
    const found = this.collectInto(cellIdx(ox - radius), cellIdx(ox + radius), cellIdx(oz - radius), cellIdx(oz + radius));
    try {
      for (let i = 0; i < found.length; i++) {
        const entity = found[i].entity;
        if (!entity) continue;
        const dx = ox - entity.positionXZ.x, dz = oz - entity.positionXZ.z;
        if (dx * dx + dz * dz <= r2 && (!filter || filter(entity))) count++;
      }
    } finally {
      this.scratchDepth--;
    }
    return count;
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
    const half = width / 2;
    const left = cellIdx(Math.min(from.x, to.x) - half);
    const right = cellIdx(Math.max(from.x, to.x) + half);
    const top = cellIdx(Math.min(from.z, to.z) - half);
    const bottom = cellIdx(Math.max(from.z, to.z) + half);
    const found = this.collectInto(left, right, top, bottom);
    try {
      for (let i = 0; i < found.length; i++) {
        const entity = found[i].entity;
        if (!entity) continue;
        const x = entity.positionXZ.x - from.x, z = entity.positionXZ.z - from.z;
        const along = dx * x + dz * z;
        if (along >= 0 && along <= length * length + 1e-10 && Math.abs(x * dz - z * dx) <= width * length / 2
            && (!filter || filter(entity))) result.push(entity);
      }
    } finally {
      this.scratchDepth--;
    }
    return result.sort(near(from));
  }

  /** Contacts beyond the first wall/pillar are unreachable even for piercing shots. */
  sweep(from: Vec2, to: Vec2, radius = 0, filter?: Filter): SweepHit[] {
    const hits: SweepHit[] = [];
    let stop = Infinity;
    let hardId = 'wall';
    const fx = from.x, fz = from.z, tx = to.x, tz = to.z;
    const dx = tx - fx;
    if (dx) {
      const edge = dx < 0 ? this.layout.min + radius : this.layout.max - radius;
      const t = (edge - fx) / dx;
      if (t >= 0 && t <= 1 && t < stop) { stop = t; hardId = 'wall/x'; }
    }
    const dz = tz - fz;
    if (dz) {
      const edge = dz < 0 ? this.layout.min + radius : this.layout.max - radius;
      const t = (edge - fz) / dz;
      if (t >= 0 && t <= 1 && t < stop) { stop = t; hardId = 'wall/z'; }
    }
    const left = cellIdx(Math.min(fx, tx) - radius);
    const right = cellIdx(Math.max(fx, tx) + radius);
    const top = cellIdx(Math.min(fz, tz) - radius);
    const bottom = cellIdx(Math.max(fz, tz) + radius);
    const found = this.collectInto(left, right, top, bottom);
    try {
      for (let i = 0; i < found.length; i++) {
        const { uid, entity, pillar } = found[i];
        if (entity && filter && !filter(entity)) continue;
        const t = pillar
          ? circleContactXZ(fx, fz, tx, tz, pillar.x, pillar.z, pillar.radius, radius)
          : circleContactXZ(fx, fz, tx, tz, entity.positionXZ.x, entity.positionXZ.z, entity.radius, radius);
        if (t === Infinity) continue;
        if (pillar) {
          if (t < stop || (t === stop && uid < hardId)) { stop = t; hardId = uid; }
        } else hits.push({ uid, t, hard: false, point: pointAt(from, to, t), entity });
      }
    } finally {
      this.scratchDepth--;
    }
    if (stop !== Infinity) hits.push({ uid: hardId, t: stop, hard: true, point: pointAt(from, to, stop), entity: null });
    return hits.filter(hit => hit.t <= stop).sort((a, b) => a.t - b.t || Number(b.hard) - Number(a.hard) || byId(a, b));
  }

  /** Zero-allocation fast path returning only the earliest sweep contact, matching sweep()[0]. */
  sweepFirst(from: Vec2, to: Vec2, radius = 0, filter?: Filter): SweepHit | null {
    let stop = Infinity;
    let hardId = 'wall';
    const fx = from.x, fz = from.z, tx = to.x, tz = to.z;
    const dx = tx - fx;
    if (dx) {
      const edge = dx < 0 ? this.layout.min + radius : this.layout.max - radius;
      const t = (edge - fx) / dx;
      if (t >= 0 && t <= 1 && t < stop) { stop = t; hardId = 'wall/x'; }
    }
    const dz = tz - fz;
    if (dz) {
      const edge = dz < 0 ? this.layout.min + radius : this.layout.max - radius;
      const t = (edge - fz) / dz;
      if (t >= 0 && t <= 1 && t < stop) { stop = t; hardId = 'wall/z'; }
    }
    let bestEntityT = Infinity;
    let bestEntityUid = '';
    let bestEntity: CombatEntity | null = null;
    const left = cellIdx(Math.min(fx, tx) - radius);
    const right = cellIdx(Math.max(fx, tx) + radius);
    const top = cellIdx(Math.min(fz, tz) - radius);
    const bottom = cellIdx(Math.max(fz, tz) + radius);
    const found = this.collectInto(left, right, top, bottom);
    try {
      for (let i = 0; i < found.length; i++) {
        const entry = found[i];
        const pillar = entry.pillar;
        if (pillar) {
          const t = circleContactXZ(fx, fz, tx, tz, pillar.x, pillar.z, pillar.radius, radius);
          if (t !== Infinity && (t < stop || (t === stop && entry.uid < hardId))) {
            stop = t;
            hardId = entry.uid;
          }
        } else {
          const entity = entry.entity;
          if (filter && !filter(entity)) continue;
          const t = circleContactXZ(fx, fz, tx, tz, entity.positionXZ.x, entity.positionXZ.z, entity.radius, radius);
          if (t !== Infinity && (t < bestEntityT || (t === bestEntityT && entry.uid < bestEntityUid))) {
            bestEntityT = t;
            bestEntityUid = entry.uid;
            bestEntity = entity;
          }
        }
      }
    } finally {
      this.scratchDepth--;
    }
    if (bestEntity && bestEntityT < stop) {
      return { uid: bestEntityUid, t: bestEntityT, hard: false, point: pointAt(from, to, bestEntityT), entity: bestEntity };
    }
    if (stop !== Infinity) {
      return { uid: hardId, t: stop, hard: true, point: pointAt(from, to, stop), entity: null };
    }
    return null;
  }

  private firstHardHit(fromX: number, fromZ: number, toX: number, toZ: number, radius: number): boolean {
    let stop = Infinity;
    let pillarIndex = -1;
    let wallAxis: 0 | 1 | 2 = 0;
    const dx = toX - fromX;
    if (dx) {
      const edge = dx < 0 ? this.layout.min + radius : this.layout.max - radius;
      const t = (edge - fromX) / dx;
      if (t >= 0 && t <= 1 && t < stop) { stop = t; wallAxis = 1; }
    }
    const dz = toZ - fromZ;
    if (dz) {
      const edge = dz < 0 ? this.layout.min + radius : this.layout.max - radius;
      const t = (edge - fromZ) / dz;
      if (t >= 0 && t <= 1 && t < stop) { stop = t; wallAxis = 2; }
    }
    const pillars = this.layout.pillars;
    for (let i = 0; i < pillars.length; i++) {
      const p = pillars[i];
      const t = circleContactXZ(fromX, fromZ, toX, toZ, p.x, p.z, p.radius, radius);
      if (t === Infinity) continue;
      if (t < stop || (t === stop && (pillarIndex < 0 || ('pillar/' + i) < ('pillar/' + pillarIndex)))) {
        stop = t;
        pillarIndex = i;
        wallAxis = 0;
      }
    }
    if (stop === Infinity) return false;
    this.hardHitBuf.t = stop;
    this.hardHitBuf.pillarIndex = pillarIndex;
    this.hardHitBuf.wallAxis = wallAxis;
    return true;
  }

  visible(from: Vec2, to: Vec2, radius = 0): boolean {
    return firstObstacle(this.layout, from, to, radius) === Infinity;
  }

  clip(from: Vec2, to: Vec2, radius = 0): Vec2 {
    return pointAt(from, to, Math.min(1, firstObstacle(this.layout, from, to, radius)));
  }

  slide(from: Vec2, to: Vec2, radius: number): Vec2 {
    let px = from.x, pz = from.z;
    let rx = to.x - from.x, rz = to.z - from.z;
    const pillars = this.layout.pillars;
    for (let iteration = 0; iteration < 2; iteration++) {
      const endX = px + rx, endZ = pz + rz;
      if (!this.firstHardHit(px, pz, endX, endZ, radius)) return { x: endX, z: endZ };
      const { t, pillarIndex, wallAxis } = this.hardHitBuf;
      const hitX = px + rx * t, hitZ = pz + rz * t;
      let dx: number, dz: number;
      if (pillarIndex >= 0) {
        const pillar = pillars[pillarIndex];
        dx = hitX - pillar.x;
        dz = hitZ - pillar.z;
      } else {
        dx = wallAxis === 1 ? -Math.sign(rx) : 0;
        dz = wallAxis === 2 ? -Math.sign(rz) : 0;
      }
      const length = Math.hypot(dx, dz);
      if (!length) return iteration === 0 ? from : { x: px, z: pz };
      const nx = dx / length, nz = dz / length;
      const inward = Math.min(0, rx * nx + rz * nz);
      rx = (rx - inward * nx) * (1 - t);
      rz = (rz - inward * nz) * (1 - t);
      if (Math.hypot(rx, rz) < 1e-10) return { x: hitX, z: hitZ };
      // Keep a tangential retry clear of roundoff at the contact boundary.
      const clearance = 1e-9;
      px = hitX + nx * clearance;
      pz = hitZ + nz * clearance;
    }
    const endX = px + rx, endZ = pz + rz;
    const clipT = this.firstHardHit(px, pz, endX, endZ, radius) ? Math.min(1, this.hardHitBuf.t) : 1;
    return { x: px + rx * clipT, z: pz + rz * clipT };
  }

  separateEnemies(): void {
    const bodies = this.sepBodies;
    bodies.length = 0;
    for (const entry of this.units.values()) {
      const e = entry.entity;
      if (e && e.kind === 'enemy' && selectable(e)) bodies.push(e);
    }
    const n = bodies.length;
    if (n < 2) {
      bodies.length = 0;
      return;
    }
    bodies.sort(byId);
    if (this.sepX.length < n) {
      const cap = Math.max(n, this.sepX.length * 2);
      this.sepX = new Float64Array(cap);
      this.sepZ = new Float64Array(cap);
    }
    const sepX = this.sepX, sepZ = this.sepZ, sepIndex = this.sepIndex;
    sepIndex.clear();
    for (let i = 0; i < n; i++) {
      sepX[i] = 0;
      sepZ[i] = 0;
      sepIndex.set(bodies[i].uid, i);
    }
    const neighbors = this.sepNeighbors;
    for (let i = 0; i < n; i++) {
      const u = bodies[i];
      const ux = u.positionXZ.x, uz = u.positionXZ.z, ur = u.radius;
      const found = this.collectInto(cellIdx(ux - ur), cellIdx(ux + ur), cellIdx(uz - ur), cellIdx(uz + ur));
      neighbors.length = 0;
      for (let k = 0; k < found.length; k++) {
        const other = found[k].entity;
        if (other && other.kind === 'enemy' && u.uid < other.uid) neighbors.push(other);
      }
      this.scratchDepth--;
      if (neighbors.length > 1) neighbors.sort(byId);
      for (let k = 0; k < neighbors.length; k++) {
        const other = neighbors[k];
        const x = ux - other.positionXZ.x, z = uz - other.positionXZ.z;
        const distance = Math.hypot(x, z);
        const overlap = 0.85 * (ur + other.radius) - distance;
        if (overlap <= 0) continue;
        const push = Math.min(0.02, overlap / 2);
        const dx = (distance ? x / distance : -1) * push, dz = (distance ? z / distance : 0) * push;
        sepX[i] += dx;
        sepZ[i] += dz;
        const j = sepIndex.get(other.uid)!;
        sepX[j] -= dx;
        sepZ[j] -= dz;
      }
    }
    neighbors.length = 0;
    for (let i = 0; i < n; i++) {
      const u = bodies[i];
      if (this.movement.get(u.uid) === 'dash') continue;
      const x = sepX[i], z = sepZ[i];
      const length = Math.hypot(x, z);
      if (!length) continue;
      const scale = Math.min(1, 0.02 / length);
      const from = u.positionXZ;
      u.positionXZ = this.slide(from, { x: from.x + x * scale, z: from.z + z * scale }, u.radius);
      this.upsert(u);
    }
    bodies.length = 0;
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
