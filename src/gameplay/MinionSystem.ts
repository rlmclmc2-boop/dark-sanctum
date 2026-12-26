import { ASTRAL_COLOSSUS, REGULAR_ENEMIES, SUMMONS } from '../data';
import {
  beginFusion, distanceSquaredXZ, fissionSpirits, nextSummonAttack, pruneColossus,
  recordRaidMinions, resolveFusion,
  type BoundSegment, type Compilation, type FusionChannel, type SummonAttacker,
  type SummonBody, type TriggerBinding,
} from '../systems';
import type {
  ArenaLayout, CastIdentity, CombatEntity, CombatStats, RuleOverrides, SummonDef,
  SummonId, Vec2, VolatileRaid,
} from '../types/game';
import type { SpatialIndex } from './SpatialIndex';

export interface MinionContext {
  run: VolatileRaid;
  stats: CombatStats;
  rules: RuleOverrides;
  layout: ArenaLayout;
  spatial: SpatialIndex;
  player: CombatEntity;
  enemies: readonly CombatEntity[];
  retain?: (root: string) => void;
  release?: (root: string) => void;
  admitMicro?: (cast: CastIdentity) => boolean;
  onFusionConsume?: (entity: MinionEntity) => void;
  onFusion?: (entity: MinionEntity) => void;
}

interface Attacker extends SummonAttacker {
  segment: BoundSegment;
  binding?: TriggerBinding;
  aimYaw?: number;
  firingUntil?: number;
}

export interface MinionEntity extends CombatEntity {
  kind: 'minion' | 'colossus';
  template?: SummonId;
  attackers: Attacker[];
  micro: boolean;
  cost: number;
  assetId: string;
  height: number;
  yaw: number;
  animState: 'idle' | 'move' | 'attack';
  attackEventId: number;
}

export interface MinionAttack {
  cast: CastIdentity;
  /** Projectile counts and geometry include the owner's current bonuses. */
  segment: BoundSegment;
  binding?: TriggerBinding;
  origin: Vec2;
  target: CombatEntity;
  multiplier: number;
  attacks: number;
  micro: boolean;
  kind: 'minion' | 'attacker';
}

const models = {
  sum_skelmage: REGULAR_ENEMIES.ghost,
  sum_golem: { assetId: 'part-golem-small', height: 1.65, radius: 0.65 },
  sum_turret: { assetId: 'part-omega-robot', height: 1.55, radius: 0.56 },
  sum_imp: REGULAR_ENEMIES.slime,
  micro: { assetId: REGULAR_ENEMIES.slime.assetId, height: 0.56, radius: 0.24 },
  // Contact must place even the largest boss (1.92 m radius) inside an imp's 3 m blast.
  colossus: { ...ASTRAL_COLOSSUS, radius: 1.05 },
};
const imp = SUMMONS.find(s => s.id === 'sum_imp')!;
const living = (e: CombatEntity) => e.alive && e.hp > 0;
const validTarget = (e: CombatEntity) => living(e) && e.faction === 'enemy' && e.targetable;
const coverage = (segment: BoundSegment, stats: CombatStats) =>
  Math.sqrt(1 + stats.areaBonus) * Math.max(0.2, 1 + segment.radiusBonus);

/** The nearest free point lies on a wall, a radial projection, or an intersection
 * of exclusion boundaries. Test those candidates in a stable order without RNG. */
function freePoint(ctx: MinionContext, origin: Vec2, radius: number, bodies: MinionEntity[], omit: readonly string[]) {
  const { layout } = ctx;
  const min = layout.min + radius, max = layout.max - radius;
  const bound = (n: number) => Math.max(min, Math.min(max, n));
  const circles = [...layout.pillars, ...[ctx.player, ...bodies, ...ctx.enemies]
    .filter(e => living(e) && !omit.includes(e.uid))
    .map(e => ({ ...e.positionXZ, radius: e.radius }))]
    .map(d => ({ ...d, radius: d.radius + radius + 1e-7 }));
  let best: Vec2 | undefined;
  let bestDistance = Infinity;
  function consider(x: number, z: number) {
    const point = { x, z };
    const d = distanceSquaredXZ(point, origin);
    if (d >= bestDistance || x < min || z < min || x > max || z > max) return;
    if (circles.some(c => distanceSquaredXZ(c, point) < c.radius ** 2 - 1e-10)) return;
    best = point;
    bestDistance = d;
  }
  consider(bound(origin.x), bound(origin.z));
  if (best) return best;
  for (const [i, a] of circles.entries()) {
    const angle = Math.atan2(origin.z - a.z, origin.x - a.x);
    consider(a.x + a.radius * Math.cos(angle), a.z + a.radius * Math.sin(angle));
    for (const edge of [min, max]) {
      const dx = a.radius ** 2 - (edge - a.z) ** 2;
      const dz = a.radius ** 2 - (edge - a.x) ** 2;
      for (const sign of [-1, 1]) {
        if (dx >= 0) consider(a.x + sign * Math.sqrt(dx), edge);
        if (dz >= 0) consider(edge, a.z + sign * Math.sqrt(dz));
      }
    }
    for (let j = i + 1; j < circles.length; j++) {
      const b = circles[j], d2 = distanceSquaredXZ(a, b);
      if (d2 === 0 || d2 > (a.radius + b.radius) ** 2 || d2 < (a.radius - b.radius) ** 2) continue;
      const dx = b.x - a.x, dz = b.z - a.z;
      const t = (d2 + a.radius ** 2 - b.radius ** 2) / (2 * d2);
      const h = Math.sqrt(Math.max(0, a.radius ** 2 / d2 - t * t));
      for (const sign of [-1, 1]) consider(a.x + t * dx - sign * h * dz, a.z + t * dz + sign * h * dx);
    }
  }
  if (!best) throw new Error('战场没有可供召唤的空地');
  return best;
}

function attackSegment(attacker: Attacker, stats: CombatStats): BoundSegment {
  const segment = attacker.segment;
  const def = segment.spell as SummonDef;
  const scale = coverage(segment, stats);
  const extra = segment.modifiers.filter(m => m.id === 'mod_pierce_chain').length * 2;
  const ranged = !!def.projectileSpeed;
  return {
    ...segment, count: ranged ? 1 + Math.floor((stats.projectileCount - 1) / 2) : 1,
    pierces: ranged ? Math.min(4, stats.pierceCount + extra) : 0,
    chains: ranged ? Math.min(4, stats.chainCount + extra) : 0,
    splits: ranged ? Math.min(2, stats.splitCount) : 0,
    spell: { ...def, range: def.range * scale, radius: def.radius && def.radius * scale,
      projectileRadius: def.projectileRadius && def.projectileRadius * Math.sqrt(1 + stats.areaBonus) },
  };
}

/** One roster per raid. Attacker records retain their own cast roots across body changes. */
export class MinionSystem {
  readonly entities: MinionEntity[] = [];
  private serial = 0;
  private channel: FusionChannel | null = null;
  private nextChannel = 0;

  get used() { return this.entities.reduce((n, e) => n + (living(e) ? e.cost : 0), 0); }
  get colossusCount() { return this.entities.filter(e => e.kind === 'colossus' && living(e)).length; }
  get fusionActive() { return this.channel !== null; }
  get fusionPoints(): Vec2[] {
    if (!this.channel) return [];
    const points = this.entities.filter(e => living(e) && this.channel!.members.includes(e.uid));
    return points.length === 4 ? points.map(e => ({ ...e.positionXZ })) : [];
  }

  private uid() { return 'ally-' + String(++this.serial).padStart(9, '0'); }

  private register(ctx: MinionContext, positionXZ: Vec2, hp: number, maxHp: number,
    attackers: Attacker[], model: keyof typeof models, cost: number) {
    const { radius, assetId, height } = models[model];
    const fused = model === 'colossus';
    const unit: MinionEntity = {
      uid: fused ? this.uid() : attackers[0].uid, kind: fused ? 'colossus' : 'minion',
      faction: 'ally', ownerId: ctx.player.uid, template: fused ? undefined : attackers[0].template,
      positionXZ, radius, hp, maxHp, alive: true, targetable: true, armor: 0, shield: 0,
      resists: { physical: 0, arcane: 0, fire: 0, water: 0, ice: 0, lightning: 0, poison: 0, dark: 0 },
      aura: {}, statuses: [], targetUid: null, spawnTick: ctx.run.tick, micro: model === 'micro',
      attackers, cost, assetId, height, yaw: Math.PI, animState: 'idle', attackEventId: 0,
    };
    this.entities.push(unit);
    ctx.spatial.upsert(unit);
    return unit;
  }

  private birth(ctx: MinionContext, segment: BoundSegment, origin: CastIdentity, position: Vec2,
    multiplier: number, binding?: TriggerBinding, microUid?: string) {
    const def = segment.spell as SummonDef;
    const model = microUid ? 'micro' : def.id;
    const point = freePoint(ctx, position, models[model].radius, this.entities, []);
    const hp = (50 + 10 * ctx.run.level + 0.35 * ctx.stats.maxHp) * def.hpFactor
      * (1 + ctx.stats.minionHp + segment.minionHp);
    const tick = ctx.run.tick;
    const attacker: Attacker = {
      uid: microUid ?? this.uid(), template: def.id, spawnTick: tick, maxHp: hp,
      expires: segment.durationTicks ? tick + segment.durationTicks : null,
      targetUid: null, element: segment.element, origin, multiplier, segment, binding,
      triggerUid: binding?.uid ?? null, attacks: 0, nextAttack: tick,
    };
    ctx.retain?.(origin.rootCastId);
    this.register(ctx, point, hp, hp, [attacker], model, microUid ? 0 : def.cost);
  }

  summon(ctx: MinionContext, segment: BoundSegment, cast: CastIdentity, position: Vec2,
    multiplier = 1, binding?: TriggerBinding): number {
    if (segment.spell.kind !== 'summon' || cast.depth > 4) return 0;
    const available = Math.max(0, ctx.stats.maxMinions - this.used);
    const count = Math.min(segment.count, Math.floor(available / segment.spell.cost));
    for (let i = 0; i < count; i++) this.birth(ctx, segment, cast, position, multiplier, binding);
    return count;
  }

  private body(e: MinionEntity): SummonBody {
    return { ...e.attackers[0], hp: e.hp, positionXZ: e.positionXZ,
      locked: this.channel?.members.includes(e.uid) ?? false, micro: e.micro };
  }

  private remove(ctx: MinionContext, e: MinionEntity, reason: Parameters<typeof fissionSpirits>[1]) {
    const index = this.entities.indexOf(e);
    if (index < 0) return;
    this.entities.splice(index, 1);
    ctx.spatial.remove(e.uid);
    e.alive = e.targetable = false;
    if (reason === 'fused') return; // Ownership and root references transfer to the new body.
    if (e.kind === 'minion' && !e.micro && ctx.rules.leg_fission) {
      const count = this.entities.filter(b => b.micro && living(b)).length;
      for (const child of fissionSpirits(this.body(e), reason, ctx.run.tick, count, true)) {
        if (ctx.admitMicro && !ctx.admitMicro(child.origin)) continue;
        const segment: BoundSegment = {
          ...e.attackers[0].segment, spell: imp, element: child.element, units: child.units,
          modifiers: [], overwritten: [], count: 1, minionHp: 0, mastery: 0, expansions: 0,
          radiusBonus: 0, critBonus: 0, minionSpeed: 0, chargeSpeed: 0, durationTicks: child.expires - ctx.run.tick,
        };
        this.birth(ctx, segment, child.origin, e.positionXZ, child.multiplier, undefined, child.uid);
      }
    }
    for (const a of e.attackers) ctx.release?.(a.origin.rootCastId);
  }

  private prune(ctx: MinionContext, e: MinionEntity, removed: ReadonlySet<string>) {
    const next = pruneColossus({ ...e, cost: ASTRAL_COLOSSUS.capacity, height: ASTRAL_COLOSSUS.height,
      moveSpeed: ASTRAL_COLOSSUS.moveSpeed }, ctx.run.tick, !!ctx.rules.leg_foundry, removed);
    if (!next) return this.remove(ctx, e, 'dismissed');
    if (next.attackers.length === e.attackers.length) return;
    e.attackers = e.attackers.filter(a => {
      if (next.attackers.includes(a)) return true;
      ctx.release?.(a.origin.rootCastId);
      return false;
    });
    e.hp = next.hp;
    e.maxHp = next.maxHp;
    ctx.spatial.upsert(e);
  }

  /** Apply a committed loadout atomically, with no death rewards for dismissals. */
  reconcile(ctx: MinionContext, committed: Compilation) {
    if (!committed.ok) return;
    const sources = new Set(committed.chains.flatMap(c => c.segments.filter(s => s.spell.kind === 'summon').map(s => s.uid)));
    for (const e of [...this.entities]) {
      if (e.micro) continue;
      const lost = e.attackers.filter(a => !sources.has(a.segment.uid));
      if (e.kind === 'colossus') this.prune(ctx, e, new Set(lost.map(a => a.uid)));
      else if (lost.length) this.remove(ctx, e, 'dismissed');
    }
    for (const kind of ['minion', 'colossus']) {
      for (const e of [...this.entities].reverse()) {
        if (this.used <= ctx.stats.maxMinions) break;
        if (!e.micro && e.kind === kind) this.remove(ctx, e, 'dismissed');
      }
    }
    if (this.channel && (!ctx.rules.leg_foundry ||
        this.channel.members.some(uid => !this.entities.some(e => e.uid === uid && living(e))))) {
      this.resolveChannel(ctx);
    }
  }

  beginTick(ctx: MinionContext) {
    const tick = ctx.run.tick;
    for (const e of [...this.entities]) {
      e.statuses = e.statuses.filter(s => s.expiry > tick);
      e.animState = 'idle';
      if (e.kind === 'colossus') this.prune(ctx, e, new Set());
      else {
        const expiry = e.attackers[0].expires;
        if (expiry !== null && expiry <= tick) this.remove(ctx, e, 'expired');
        else if (!living(e)) this.remove(ctx, e, 'killed');
      }
    }
  }

  resonate(tick: number) {
    for (const e of this.entities) if (living(e)) for (const a of e.attackers) {
      if (a.template !== 'sum_imp' && a.nextAttack > tick)
        a.nextAttack = tick + Math.ceil((a.nextAttack - tick) * 65 / 100);
    }
  }

  attack(ctx: MinionContext, emit: (attack: MinionAttack) => void, speedBonus = 0) {
    const tick = ctx.run.tick;
    for (const e of [...this.entities]) {
      if (!living(e)) continue;
      const fused = e.kind === 'colossus';
      const first = e.attackers[0].segment;
      const def = first.spell as SummonDef;
      const reach = def.range * coverage(first, ctx.stats);
      const nearest = this.closest(ctx, e, !fused && def.projectileSpeed ? reach : 0);
      e.targetUid = nearest?.uid ?? null;
      if (!nearest) {
        for (const a of e.attackers) a.targetUid = null;
        continue;
      }
      const pos = nearest.positionXZ;
      e.yaw = Math.atan2(pos.x - e.positionXZ.x, pos.z - e.positionXZ.z);
      const distance = Math.sqrt(distanceSquaredXZ(pos, e.positionXZ));
      // Unit disks are soft. A large boss can touch the body while its centre
      // is still outside a golem's slam, including a golem inside a colossus.
      let stop = e.radius + nearest.radius;
      for (const a of e.attackers) if (a.template === 'sum_golem')
        stop = Math.min(stop, a.segment.spell.range * coverage(a.segment, ctx.stats) - 1e-7);
      const speed = fused ? ASTRAL_COLOSSUS.moveSpeed : def.moveSpeed * (1 + first.chargeSpeed);
      if (speed && distance > stop && (fused || distance > reach ||
          (def.projectileSpeed && !ctx.spatial.visible(e.positionXZ, pos)))) {
        const slow = e.statuses.reduce((n, s) => s.kind === 'root' ? 1 : s.kind === 'slow' ? Math.max(n, s.amount) : n, 0);
        ctx.spatial.moveToward(e, pos, Math.min(distance - stop, speed * (1 - slow) / 60));
        e.animState = 'move';
      }
      for (const a of [...e.attackers]) {
        if (!living(e) || (a.expires !== null && tick >= a.expires)) continue;
        const prior = fused && a.targetUid ? ctx.spatial.get(a.targetUid) : undefined;
        let target = prior && validTarget(prior) ? prior : nearest;
        a.targetUid = target.uid;
        if (tick < a.nextAttack) continue;
        const segment = attackSegment(a, ctx.stats);
        const { spell } = segment;
        const inRange = (target: CombatEntity) => (spell.id === 'sum_imp'
          ? distanceSquaredXZ(target.positionXZ, e.positionXZ) <= (e.radius + target.radius) ** 2 + 1e-9
          : distanceSquaredXZ(target.positionXZ, e.positionXZ) <= spell.range ** 2)
          && (!spell.projectileSpeed || ctx.spatial.visible(e.positionXZ, target.positionXZ));
        if (!validTarget(target) || !inRange(target)) {
          // A larger enemy can make contact before the nearest centre.
          const replacement = spell.id === 'sum_imp' ? this.closest(ctx, e, 0, inRange)
            : fused ? this.closest(ctx, e, spell.projectileSpeed ? spell.range : 0) : undefined;
          if (replacement) target = replacement;
        }
        a.targetUid = validTarget(target) ? target.uid : null;
        if (!a.targetUid || !inRange(target)) continue;
        const shot = nextSummonAttack(a, tick, segment.minionSpeed + speedBonus, true);
        if (!shot) continue;
        e.animState = 'attack';
        e.attackEventId++;
        a.aimYaw = Math.atan2(target.positionXZ.x - e.positionXZ.x, target.positionXZ.z - e.positionXZ.z);
        a.firingUntil = tick + 8;
        const attacks = a.attacks + 1;
        if (shot.attacker) Object.assign(a, shot.attacker);
        emit({ cast: shot.cast, segment, binding: a.binding, origin: { ...e.positionXZ }, target,
          multiplier: a.multiplier, attacks, micro: e.micro, kind: fused ? 'attacker' : 'minion' });
        if (!shot.attacker) {
          if (fused) this.prune(ctx, e, new Set([a.uid]));
          else this.remove(ctx, e, 'detonated');
        }
      }
    }
  }

  private closest(ctx: MinionContext, e: MinionEntity, ranged: number,
    eligible?: (target: CombatEntity) => boolean): CombatEntity | undefined {
    let best: CombatEntity | undefined, distance = Infinity, clear = false;
    for (const candidate of ctx.enemies) {
      if (!validTarget(candidate) || (eligible && !eligible(candidate))) continue;
      const d = distanceSquaredXZ(e.positionXZ, candidate.positionXZ);
      if (clear && d > distance) continue;
      const visible = ranged > 0 && d <= ranged ** 2 && ctx.spatial.visible(e.positionXZ, candidate.positionXZ);
      if (visible !== clear ? visible : d < distance || (d === distance && best && candidate.uid < best.uid)) {
        best = candidate;
        distance = d;
        clear = visible;
      }
    }
    return best;
  }

  private ordinary() {
    return this.entities.filter(e => living(e) && !e.micro && e.kind === 'minion').map(e => this.body(e));
  }

  private resolveChannel(ctx: MinionContext) {
    const channel = this.channel!;
    const result = resolveFusion(channel, this.ordinary(), ctx.run.tick, !!ctx.rules.leg_foundry,
      p => freePoint(ctx, p, models.colossus.radius, this.entities, channel.members), ctx.run);
    this.channel = result.channel;
    if (result.state === 'channeling') return;
    this.nextChannel = ctx.run.tick + 1;
    if (result.state !== 'fused') return;
    const selected = channel.members.map(uid => this.entities.find(e => e.uid === uid)!);
    const attackers = selected.map(e => e.attackers[0]);
    for (const e of selected) {
      ctx.onFusionConsume?.(e);
      this.remove(ctx, e, 'fused');
    }
    const { positionXZ, hp, maxHp, cost } = result.colossus;
    const body = this.register(ctx, positionXZ, hp, maxHp, attackers, 'colossus', cost);
    ctx.onFusion?.(body);
  }

  /** Called only after impact resolution. A dead or detonated member cannot be replaced. */
  finishTick(ctx: MinionContext) {
    for (const e of [...this.entities]) if (!living(e)) this.remove(ctx, e, 'killed');
    if (!living(ctx.player)) return;
    if (this.entities.length > ctx.run.progress.peakMinions) recordRaidMinions(ctx.run, this.entities);
    if (this.channel) this.resolveChannel(ctx);
    else if (ctx.rules.leg_foundry && ctx.run.tick >= this.nextChannel && this.entities.length >= 4)
      this.channel = beginFusion(this.ordinary(), ctx.run.tick, true, this.colossusCount, null, ctx.run);
  }
}
