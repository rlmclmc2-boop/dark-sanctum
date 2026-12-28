import type {
  ArenaLayout, AuraElement, CombatEntity, DamageType, ProjectileOwner, StatBonuses, SummonId, Vec2, VolatileRaid,
} from '../types/game';
import { fusionStarted, fusionResolved, reactionHit, type ReactionCredit } from './RaidCombat';
import { SUMMONS } from '../data/mageModules';
import { ASTRAL_COLOSSUS as colossusDef } from '../data/enemies';
import { circleContact, distanceSquaredXZ, firstObstacle } from './DungeonGenerator';
import { forkCast, type CastIdentity } from './EventQueue';
import { triggerBatch } from './RuleCompiler';

const summonById = new Map<SummonId, (typeof SUMMONS)[number]>(SUMMONS.map(s => [s.id, s]));
const templateOf = (id: SummonId) => summonById.get(id)!;
const byUid = (a: { uid: string }, b: { uid: string }) => a.uid === b.uid ? 0 : a.uid < b.uid ? -1 : 1;

/** The caller supplies one atomic queue admission for the whole batch. */
export function admitHitTrigger(
  tick: number, ready: number, source: CastIdentity, stats: StatBonuses, rng: () => number,
  admit: (count: number) => boolean,
) {
  if (source.originFlags.isEcho || source.originFlags.derived || source.originFlags.isSpread)
    return { count: 0, ready };
  const batch = triggerBatch('trig_hit', tick, ready, source.depth, stats, rng);
  return batch.count && admit(batch.count) ? batch : { count: 0, ready };
}

type ThreatTarget = CombatEntity & { template?: SummonId };

export function selectThreatTarget(
  enemy: CombatEntity, candidates: readonly ThreatTarget[], tick: number,
  reachable: (unit: CombatEntity) => boolean,
): string | null {
  const currentUid = enemy.targetUid;
  const holdCurrent = currentUid !== null && (tick - enemy.spawnTick) % 15 !== 0;
  let currentFailed = false;
  if (holdCurrent) {
    for (let i = 0; i < candidates.length; i++) {
      const unit = candidates[i];
      if (unit.uid !== currentUid) continue;
      if (unit.alive && unit.targetable && unit.faction === 'ally' && unit.kind !== 'pet' && reachable(unit)) {
        return unit.uid;
      }
      currentFailed = true;
      break;
    }
  }
  const ex = enemy.positionXZ.x, ez = enemy.positionXZ.z;
  let current: ThreatTarget | undefined;
  let currentScore = 0;
  let best: ThreatTarget | undefined;
  let bestScore = -1;
  for (let i = 0; i < candidates.length; i++) {
    const unit = candidates[i];
    if (currentFailed && unit.uid === currentUid) continue;
    if (!unit.alive || !unit.targetable || unit.faction !== 'ally' || unit.kind === 'pet') continue;
    if (!reachable(unit)) continue;
    const dx = ex - unit.positionXZ.x, dz = ez - unit.positionXZ.z;
    const distance = Math.sqrt(dx * dx + dz * dz);
    const template = unit.template && templateOf(unit.template);
    const base = unit.kind === 'player' ? 100 : unit.kind === 'colossus' ? colossusDef.threat : template?.threat ?? 30;
    const age = tick - unit.spawnTick;
    let bonus = 0;
    if (unit.kind === 'colossus') {
      if (age >= colossusDef.tauntIntervalTicks
        && age % colossusDef.tauntIntervalTicks < colossusDef.tauntTicks
        && distance <= colossusDef.tauntRadius) {
        bonus = colossusDef.tauntBonus;
      }
    } else if (template?.taunt) {
      const taunt = template.taunt;
      if (age >= taunt.periodTicks && age % taunt.periodTicks < taunt.durationTicks && distance <= taunt.radius) {
        bonus = taunt.bonus;
      }
    }
    const s = (base + bonus) / (1 + 0.2 * distance);
    if (unit.uid === currentUid) {
      current = unit;
      currentScore = s;
    }
    if (!best || s > bestScore || (s === bestScore && byUid(unit, best) < 0)) {
      best = unit;
      bestScore = s;
    }
  }
  if (!best) return null;
  return current && bestScore <= 1.25 * currentScore ? current.uid : best.uid;
}

function canHit(owner: ProjectileOwner, unit: CombatEntity): boolean {
  return unit.alive && unit.targetable && unit.kind !== 'pet' && unit.faction !== 'neutral'
    && (owner.kind === 'environment' || unit.faction !== owner.faction);
}

export interface HitModifiers {
  armorShred?: number;
  resistShred?: number;
  vulnerability?: number;
  ignoreArmor?: boolean;
  area?: boolean;
}

/** raw is the complete pre-mitigation packet. Publication can use loss and
 * overkill separately, so absorbed or excess damage never grants lifesteal. */
export function resolveEntityHit(
  owner: ProjectileOwner, unit: CombatEntity, raw: number, type: DamageType, modifiers: HitModifiers = {},
  credit?: ReactionCredit,
) {
  if (!canHit(owner, unit)) return null;
  if (!Number.isFinite(raw) || raw < 0) throw new RangeError('无效的伤害值');
  const armor = modifiers.ignoreArmor ? 0 : Math.max(0, unit.armor * (1 - (modifiers.armorShred ?? 0)));
  const resist = Math.min(0.75, Math.max(-0.5, unit.resists[type] - (modifiers.resistShred ?? 0)));
  const reduced = owner.kind === 'boss' && modifiers.area && (unit.kind === 'minion' || unit.kind === 'colossus');
  const damage = raw * 100 / (100 + armor) * (1 - resist) * (1 + (modifiers.vulnerability ?? 0)) * (reduced ? 0.5 : 1);
  const absorbed = Math.min(unit.shield, damage);
  const loss = Math.min(unit.hp, damage - absorbed);
  const hp = unit.hp - loss;
  const target = { ...unit, hp, shield: unit.shield - absorbed, alive: hp > 0, targetable: hp > 0 };
  if (credit) reactionHit(credit,owner,unit,type,damage);
  return { target, damage, absorbed, loss, overkill: damage - absorbed - loss, killed: hp === 0 };
}

export interface CombatProjectile {
  uid: string;
  serial: number;
  owner: ProjectileOwner;
  cast: CastIdentity;
  /** Pre-mitigation damage, including any child multiplier, locked at emission. */
  impact: Readonly<{ rawDamage: number; damageType: DamageType; explosionRadius?: number }>;
  positionXZ: Vec2;
  direction: Vec2;
  radius: number;
  speed: number;
  remaining: number;
  pierceCount: number;
  chainCount: number;
  splitCount: number;
  stormfork: boolean;
  visited: string[];
  ended: boolean;
}

function priority(shot: CombatProjectile) {
  if (shot.owner.faction === 'enemy') return 3;
  if (shot.cast.originFlags.isSecondary) return 0;
  return shot.cast.originFlags.isEcho ? 1 : 2;
}

/** Administrative eviction never calls the gameplay termination rule. */
export function admitProjectile(live: readonly CombatProjectile[], shot: CombatProjectile, tick: number) {
  if (live.length > 240 || live.some(s => s.uid === shot.uid)) throw new RangeError('弹体池状态无效');
  const next = [...live, shot];
  if (next.length <= 240) return { live: next, eviction: null };
  const victim = next.reduce((worst, candidate) =>
    priority(candidate) < priority(worst) || (priority(candidate) === priority(worst) && candidate.serial > worst.serial)
      ? candidate : worst);
  return { live: next.filter(s => s !== victim), eviction: { uid: victim.uid, tick, rootCastId: victim.cast.rootCastId,
    type: victim.owner.kind, priority: priority(victim), count: 1, reason: 'capacity' as const } };
}

function visibleTargets(layout: ArenaLayout, shot: CombatProjectile, units: readonly CombatEntity[]) {
  const seen = new Set(shot.visited);
  const distance = (u: CombatEntity) => distanceSquaredXZ(shot.positionXZ, u.positionXZ);
  return units.filter(unit => {
    if (seen.has(unit.uid) || !canHit(shot.owner, unit) || distance(unit) > 5.5 ** 2
        || firstObstacle(layout, shot.positionXZ, unit.positionXZ) !== Infinity) return false;
    seen.add(unit.uid);
    return true;
  }).sort((a, b) => distance(a) - distance(b) || byUid(a, b));
}

function direction(from: Vec2, to: Vec2, fallback: Vec2) {
  const dx = to.x - from.x, dz = to.z - from.z;
  const length = Math.hypot(dx, dz);
  return length ? { x: dx / length, z: dz / length } : fallback;
}

export function terminateProjectile(
  layout: ArenaLayout, shot: CombatProjectile, units: readonly CombatEntity[],
) {
  const children: { targetUid: string; multiplier: number; shot: CombatProjectile }[] = [];
  if (shot.ended) return { shot, terminated: false, children };
  const stopped = { ...shot, ended: true };
  const flags = shot.cast.originFlags;
  const count = Math.min(2, shot.splitCount);
  const child = forkCast(shot.cast, shot.cast.castId, { isSecondary: true, isSplit: true });
  if (child && !flags.isSecondary && !flags.derived && (count || shot.stormfork)) {
    const targets = visibleTargets(layout, shot, units).slice(0, count + (shot.stormfork ? 2 : 0));
    targets.forEach((target, index) => {
      const uid = shot.uid + '/' + index;
      const multiplier = index < count ? 0.4 : 0.6;
      children.push({ targetUid: target.uid, multiplier, shot: {
        ...shot, uid, owner: { ...shot.owner, sourceId: uid }, cast: { ...child, sourceId: uid },
        impact: { ...shot.impact, rawDamage: shot.impact.rawDamage * multiplier },
        direction: direction(shot.positionXZ, target.positionXZ, shot.direction),
        remaining: 5.5, pierceCount: 0, chainCount: 0, splitCount: 0, stormfork: false,
        visited: [...shot.visited],
      } });
    });
  }
  return { shot: stopped, terminated: true, children };
}

type ProjectileHit = NonNullable<ReturnType<typeof resolveEntityHit>>;

function resolveImpact(shot: CombatProjectile, contact: CombatEntity, units: readonly CombatEntity[]) {
  const { explosionRadius = 0, rawDamage, damageType } = shot.impact;
  const distance = (u: CombatEntity) => distanceSquaredXZ(shot.positionXZ, u.positionXZ);
  const victims = explosionRadius > 0
    ? units.filter(u => u.uid === contact.uid || distance(u) <= explosionRadius ** 2)
        .sort((a, b) => distance(a) - distance(b) || byUid(a, b))
    : [contact];
  const hits: ProjectileHit[] = [];
  const updated = new Map<string, CombatEntity>();
  for (const victim of victims) {
    if (updated.has(victim.uid)) continue;
    const hit = resolveEntityHit(shot.owner, victim, rawDamage, damageType, { area: explosionRadius > 0 });
    if (hit) {
      hits.push(hit);
      updated.set(victim.uid, hit.target);
    }
  }
  return { hits, units: units.map(unit => updated.get(unit.uid) ?? unit) };
}

/** Sweep one tick and resolve each contact once, before any further targeting.
 * Publish the resulting units and hit receipts together. The caller assigns
 * a fresh monotonic serial to each spawned child on admission. */
export function advanceProjectile(layout: ArenaLayout, input: CombatProjectile, initialUnits: readonly CombatEntity[]) {
  const contacts: { uid: string; point: Vec2; hits: ProjectileHit[] }[] = [];
  let units = initialUnits;
  let shot = input;
  let travel = Math.min(input.remaining, input.speed / 60);
  const stop = () => ({ ...terminateProjectile(layout, shot, units), contacts, units });
  while (!shot.ended && travel > 0) {
    const from = shot.positionXZ;
    const to = { x: from.x + shot.direction.x * travel, z: from.z + shot.direction.z * travel };
    let t = firstObstacle(layout, from, to, shot.radius);
    let target: CombatEntity | undefined;
    for (const unit of units) {
      if (!canHit(shot.owner, unit) || shot.visited.includes(unit.uid)) continue;
      const contact = circleContact(from, to, { ...unit.positionXZ, radius: unit.radius }, shot.radius);
      if (contact < t || (contact === t && target && byUid(unit, target) < 0)) {
        target = unit;
        t = contact;
      }
    }
    const distance = Math.min(t, 1) * travel;
    const point = { x: from.x + shot.direction.x * distance, z: from.z + shot.direction.z * distance };
    shot = { ...shot, positionXZ: point, remaining: Math.max(0, shot.remaining - distance) };
    travel -= distance;
    if (!target) {
      if (t !== Infinity || !shot.remaining) return stop();
      break;
    }
    const impact = resolveImpact(shot, target, units);
    units = impact.units;
    contacts.push({ uid: target.uid, point, hits: impact.hits });
    shot.visited = [...shot.visited, target.uid];
    if (shot.remaining <= 0) return stop();
    if (shot.pierceCount > 0) shot.pierceCount--;
    else if (shot.chainCount > 0) {
      const next = visibleTargets(layout, shot, units)[0];
      if (!next) return stop();
      shot.chainCount--;
      shot.direction = direction(point, next.positionXZ, shot.direction);
    } else return stop();
  }
  if (shot.remaining <= 0 && !shot.ended) return stop();
  return { shot, contacts, units, terminated: false, children: [] };
}

export interface SummonAttacker {
  uid: string;
  template: SummonId;
  spawnTick: number;
  expires: number | null;
  origin: CastIdentity;
  targetUid: string | null;
  element: AuraElement;
  attacks: number;
  nextAttack: number;
  triggerUid: string | null;
  multiplier: number;
  maxHp: number;
}
export interface SummonBody extends SummonAttacker {
  hp: number;
  positionXZ: Vec2;
  micro: boolean;
  locked: boolean;
}

export function nextSummonAttack(attacker: SummonAttacker, tick: number, speedBonus: number, contact: boolean) {
  if (tick < attacker.nextAttack || attacker.expires !== null && tick >= attacker.expires) return null;
  const template = templateOf(attacker.template);
  if (template.detonateOnContact && !contact) return null;
  const attacks = attacker.attacks + 1;
  const interval = Math.ceil((template.attackTicks ?? 0) / (1 + Math.max(0, Math.min(1, speedBonus))));
  const cast = { ...attacker.origin, castId: attacker.uid + ':' + attacks, casterId: attacker.uid, sourceId: attacker.uid };
  return { cast, attacker: template.detonateOnContact ? null : { ...attacker, attacks, nextAttack: tick + interval } };
}

export interface FusionChannel { members: string[]; finishTick: number }
export interface AstralColossus {
  hp: number;
  maxHp: number;
  spawnTick: number;
  positionXZ: Vec2;
  attackers: SummonAttacker[];
  cost: 2;
  moveSpeed: 3.8;
  height: 3.6;
}
const canFuse = (unit: SummonBody, tick: number) =>
  !unit.micro && unit.hp > 0 && (unit.expires === null || tick < unit.expires);

export function beginFusion(
  units: readonly SummonBody[], tick: number, equipped: boolean, colossi: number, channel: FusionChannel | null,
  run?: VolatileRaid,
): FusionChannel | null {
  if (channel || !equipped || colossi >= 2) return null;
  const sorted = units.filter(u => !u.locked && canFuse(u, tick))
    .sort((a, b) => a.spawnTick - b.spawnTick || byUid(a, b));
  if (sorted.length < 4) return null;
  // The earliest three always admit a fourth if any valid quartet exists.
  const first = sorted.slice(0, 3);
  const fourth = sorted.slice(3).find(u => first.some(f => f.template !== u.template));
  if (!fourth) return null;
  const started = { members: [...first, fourth].map(u => u.uid), finishTick: tick + 60 };
  if (run) fusionStarted(run,tick,started);
  return started;
}

/** Recheck the exact locked UIDs after expiry, attacks and deaths. No substitutions. */
export function resolveFusion(
  channel: FusionChannel, units: readonly SummonBody[], tick: number, equipped: boolean,
  project: (center: Vec2) => Vec2, run?: VolatileRaid,
) {
  const selected = units.filter(u => channel.members.includes(u.uid));
  const cancelled = !equipped || selected.length !== 4 || selected.some(u => !canFuse(u, tick));
  if (cancelled) {
    if (run) fusionResolved(run,tick,channel,selected,'cancelled');
    return { state: 'cancelled' as const, channel: null, colossus: null };
  }
  if (tick < channel.finishTick) {
    if (run) fusionResolved(run,tick,channel,selected,'channeling');
    return { state: 'channeling' as const, channel, colossus: null };
  }
  const ordered = channel.members.map(id => selected.find(u => u.uid === id)!);
  const center = ordered.reduce((p, u) => ({ x: p.x + u.positionXZ.x / 4, z: p.z + u.positionXZ.z / 4 }), { x: 0, z: 0 });
  const colossus: AstralColossus = {
    hp: 1.25 * ordered.reduce((n, u) => n + u.hp, 0),
    maxHp: 1.25 * ordered.reduce((n, u) => n + u.maxHp, 0),
    spawnTick: tick, positionXZ: project(center), cost: colossusDef.capacity,
    moveSpeed: colossusDef.moveSpeed, height: colossusDef.height,
    attackers: ordered.map(({ hp: _hp, positionXZ: _pos, micro: _micro, locked: _locked, ...attacker }) => attacker),
  };
  if (run) fusionResolved(run,tick,channel,selected,'fused');
  return { state: 'fused' as const, channel: null, colossus, fused: channel.members };
}

export function pruneColossus(
  body: AstralColossus, tick: number, equipped: boolean, removed: ReadonlySet<string> = new Set(),
): AstralColossus | null {
  if (body.hp <= 0 || !equipped) return null;
  const attackers = body.attackers.filter(a => !removed.has(a.uid) && (a.expires === null || a.expires > tick));
  if (!attackers.length) return null;
  if (attackers.length === body.attackers.length) return body;
  const maxHp = 1.25 * attackers.reduce((n, a) => n + a.maxHp, 0);
  return { ...body, attackers, maxHp, hp: body.hp * maxHp / body.maxHp };
}

/** Called on the single logical removal of an ordinary summon. */
export function fissionSpirits(
  source: SummonBody, reason: 'killed' | 'detonated' | 'expired' | 'dismissed' | 'fused',
  tick: number, microCount: number, equipped: boolean,
) {
  const cast = forkCast(source.origin, source.uid + ':fission', { isSplit: true });
  if (!cast || !equipped || source.micro || (reason !== 'killed' && reason !== 'detonated')) return [];
  return Array.from({ length: Math.max(0, Math.min(2, 6 - microCount)) }, (_, index) => {
    const uid = source.uid + ':micro:' + index;
    return { uid, template: 'sum_imp' as const, spawnTick: tick, expires: tick + 360,
      origin: { ...cast, casterId: uid, sourceId: uid }, element: source.element ?? 'fire',
      units: 2, multiplier: source.multiplier * 0.55, micro: true, cost: 0, triggerUid: null };
  });
}
