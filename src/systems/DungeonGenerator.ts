import type { ArenaId, ArenaLayout, EnemyTier, Vec2 } from '../types/game';
import { CLASS_DEFS } from '../data/classes';
import { ARENAS, BOSS_ORDER, WAVE_RULES } from '../data/enemies';

export type GroundDisk = Vec2 & { radius: number };
export function distanceSquaredXZ(a: Vec2, b: Vec2): number {
  return (a.x - b.x) ** 2 + (a.z - b.z) ** 2;
}

export function createArenaLayout(id: ArenaId = 'crypt'): ArenaLayout {
  const d = 28 / Math.SQRT2;
  return {
    id, min: -50, max: 50, spawn: { x: 0, z: 0 }, chests: [], extraction: null,
    enemyRing: [...WAVE_RULES.enemyRing], bossRing: [...WAVE_RULES.bossRing],
    pillars: [[12, 0], [0, 12], [-12, 0], [0, -12], [d, d], [-d, d], [-d, -d], [d, -d]]
      .map(([x, z]) => ({ x, z, radius: 1.4 })),
  };
}

/** V2 has no room graph. Random samples belong to the raid's map stream. */
export class DungeonGenerator {
  generate(id: ArenaId): ArenaLayout { return createArenaLayout(id); }
}

export function isLegalDisk(layout: ArenaLayout, disk: GroundDisk, occupied: readonly GroundDisk[] = []): boolean {
  const { x, z, radius } = disk;
  const clears = (other: GroundDisk) => distanceSquaredXZ(disk, other) >= (radius + other.radius) ** 2;
  return radius >= 0 && Math.min(x, z) - radius >= layout.min && Math.max(x, z) + radius <= layout.max
    && layout.pillars.every(clears) && occupied.every(clears);
}

/** Earliest swept-circle contact as a fraction of the segment. Infinity means no contact. */
export function circleContact(from: Vec2, to: Vec2, target: GroundDisk, radius = 0): number {
  const x = from.x - target.x, z = from.z - target.z;
  const dx = to.x - from.x, dz = to.z - from.z;
  const a = dx * dx + dz * dz;
  const b = x * dx + z * dz;
  const c = x * x + z * z - (radius + target.radius) ** 2;
  if (c < -1e-10) return 0;
  if (!a || b >= 0) return Infinity;
  const discriminant = b * b - a * c;
  if (discriminant < 0) return Infinity;
  const t = Math.max(0, (-b - Math.sqrt(discriminant)) / a);
  return t <= 1 ? t : Infinity;
}

export function firstObstacle(layout: ArenaLayout, from: Vec2, to: Vec2, radius = 0): number {
  let t = Infinity;
  for (const key of ['x', 'z'] as const) {
    const delta = to[key] - from[key];
    if (!delta) continue;
    const edge = delta < 0 ? layout.min + radius : layout.max - radius;
    const at = (edge - from[key]) / delta;
    if (at >= 0 && at <= 1) t = Math.min(t, at);
  }
  for (const pillar of layout.pillars) t = Math.min(t, circleContact(from, to, pillar, radius));
  return t;
}

export function blinkDestination(layout: ArenaLayout, from: Vec2, radius: number, move: Vec2, last?: Vec2) {
  const { distance, minDistance } = CLASS_DEFS['hero-4'].blink;
  const dir = move.x || move.z ? move : last && (last.x || last.z) ? last : { x: 0, z: -1 };
  const scale = distance / Math.hypot(dir.x, dir.z);
  const target = { x: from.x + dir.x * scale, z: from.z + dir.z * scale };
  const fraction = Math.min(1, firstObstacle(layout, from, target, radius));
  if (distance * fraction < minDistance - 1e-10) return null;
  return { x: from.x + dir.x * scale * fraction, z: from.z + dir.z * scale * fraction };
}

type Placement = 'enemy' | 'boss' | 'extraction' | 'chest';
export function sampleArenaPosition(
  layout: ArenaLayout, origin: Vec2, kind: Placement, rng: () => number,
  occupied: readonly GroundDisk[] = [], bodyRadius = 0,
): GroundDisk | null {
  const [min, max] = kind === 'boss' ? layout.bossRing : kind === 'enemy' ? layout.enemyRing
    : kind === 'chest' ? WAVE_RULES.chestRing : [6, 10];
  const radius = kind === 'extraction' ? 3.2 : bodyRadius;
  const avoid = layout.extraction && kind !== 'extraction' ? [...occupied, layout.extraction] : occupied;
  function candidate(angle: number, distance: number) {
    const disk = { x: origin.x + distance * Math.cos(angle), z: origin.z + distance * Math.sin(angle), radius };
    if (!isLegalDisk(layout, disk, avoid)) return null;
    if (kind === 'extraction' && firstObstacle(layout, origin, disk) !== Infinity) return null;
    return disk;
  }
  let nearest: GroundDisk | null = null;
  for (let i = 0; i < 32; i++) {
    const disk = candidate(2 * Math.PI * rng(), min + rng() * (max - min));
    if (!disk) continue;
    if (kind === 'enemy' || kind === 'boss') return disk;
    if (!nearest || distanceSquaredXZ(origin, disk) < distanceSquaredXZ(origin, nearest)) nearest = disk;
  }
  if (nearest) return nearest;
  for (let d = min; d <= max; d += 0.25) {
    for (let i = 0; i < 72; i++) {
      const disk = candidate(i * Math.PI / 36, d);
      if (disk) return disk;
    }
  }
  return null; // The caller only advances the boss serial on successful placement.
}

export function dueBoss(id: ArenaId, tick: number, spawned: number, occupied: boolean, lastDeath = -1) {
  const serial = spawned + 1;
  if (occupied || tick <= lastDeath || tick < serial * ARENAS[id].bossIntervalTicks) return null;
  return { serial, bossId: BOSS_ORDER[spawned % BOSS_ORDER.length], firstCycle: serial <= BOSS_ORDER.length };
}

export function extractionWindow(id: ArenaId, tick: number) {
  const first = ARENAS[id].bossIntervalTicks;
  if (tick < first) return null;
  const start = first + Math.floor((tick - first) / 7200) * 7200;
  return tick < start + 2400 ? { start, end: start + 2400 } : null;
}

export function advanceExtraction(
  arena: ArenaId, tick: number, heldTicks: number, inside: boolean, requiredTicks: number, dead = false,
) {
  const window = extractionWindow(arena, tick);
  const progress = window && inside && !dead ? Math.min(tick - window.start, heldTicks) + 1 : 0;
  return { heldTicks: progress, complete: progress > 0 && progress >= requiredTicks };
}

export interface EnemyOccupant {
  uid: string;
  tier: EnemyTier | 'part';
  positionXZ: Vec2;
}

/** Input contains live occupants only. Displaced units despawn without a kill or loot. */
export function planSpawns(
  arena: ArenaId, tick: number, player: Vec2, live: readonly EnemyOccupant[],
  spawnedBosses: number, normalDue: boolean, lastBossDeath = -1,
) {
  const boss = dueBoss(arena, tick, spawnedBosses, live.some(e => e.tier === 'boss'), lastBossDeath);
  const mobs = live.filter(e => e.tier !== 'part' && e.tier !== 'boss');
  const eliteDue = tick > 0 && tick % ARENAS[arena].eliteIntervalTicks === 0;
  const requested = eliteDue ? (tick >= WAVE_RULES.largerEliteWaveTick
    ? WAVE_RULES.largerEliteWaveSize : WAVE_RULES.eliteWaveSize) : 0;
  const free = Math.max(0, WAVE_RULES.enemyLimit - WAVE_RULES.bossReserve - mobs.length);
  const displaced = requested <= free ? [] : mobs
    .filter(e => e.tier === 'normal' || e.tier === 'enhanced')
    .sort((a, b) => distanceSquaredXZ(player, b.positionXZ) - distanceSquaredXZ(player, a.positionXZ)
      || (a.uid < b.uid ? -1 : a.uid === b.uid ? 0 : 1))
    .slice(0, requested - free).map(e => e.uid);
  const elites = Math.min(requested, free + displaced.length);
  return { boss, displaced, elites, normal: normalDue && free > elites,
    chest: tick > 0 && tick % WAVE_RULES.chestIntervalTicks === 0 };
}
