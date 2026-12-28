import {
  CATACLYSMS, activeShred, applyReactionStatus, clearTriune, distanceSquaredXZ, elementalState, expireElements,
  reactionDisplacement, resolveElementHit, resolveEntityHit, singularitySnapshot, tickElectroCharged,
  type BinaryReaction, type Cataclysm, type ReactionCredit, type ReactionResult, type TriggerBinding,
} from '../systems';
import type {
  ArenaLayout, AuraElement, CastIdentity, CombatEntity, CombatStats, DamageType, ElementalState, EnemyTier,
  ProjectileOwner, ReactionPacket, RenderVfxEvent, RuleOverrides, Vec2, VolatileRaid,
} from '../types/game';
import type { SpatialIndex } from './SpatialIndex';

export type EntityHit = NonNullable<ReturnType<typeof resolveEntityHit>>;

export interface CombatPorts {
  run: () => VolatileRaid;
  player: CombatEntity;
  layout: ArenaLayout;
  index: SpatialIndex;
  rules: () => RuleOverrides;
  tier: (unit: CombatEntity) => EnemyTier;
  critRng: () => number;
  onDamage: (unit: CombatEntity, owner: ProjectileOwner, hit: EntityHit, critical: boolean, type: DamageType, source?: Vec2) => void;
  onPoise: (unit: CombatEntity, loss: number, until: number) => void;
  onHeal?: (amount: number) => void;
  onReaction?: (unit: CombatEntity, reaction: BinaryReaction | Cataclysm, amplification: number, damageType: DamageType) => void;
  onTriune?: (unit: CombatEntity, recipe: string) => void;
  onElectroPulse?: (origin: Vec2) => void;
  emitVfx?: (event: RenderVfxEvent) => void;
}

/** A cast's immutable combat values survive equipment changes, new targets and removal of its source. */
export interface Attack {
  cast: CastIdentity;
  /** Presentation identity only. A field can have several pulses and targets. */
  fieldId?: string;
  origin?: Vec2;
  kind: ProjectileOwner['kind'];
  binding?: TriggerBinding;
  stats: CombatStats;
  rules: RuleOverrides;
  raw: number;
  attenuation: number;
  critChance: number;
  mastery: number;
  damageType: DamageType;
  element: AuraElement;
  units: number;
  heavy: boolean;
  ignoreArmor: boolean;
  applicationOnly?: boolean;
  slow?: number;
  slowTicks?: number;
  minionStrike?: { ordinal: number; listened: boolean };
}

export interface CombatSignal {
  attack: Attack;
  kind: 'hit' | 'crit' | 'reaction' | 'kill' | 'jump';
  targetId: string;
  point: Vec2;
  direction: Vec2;
  critical?: boolean;
  wasFrozen?: boolean;
  reaction?: ReactionResult;
}

export interface CombatEngineOptions extends CombatPorts {
  signal: (event: CombatSignal) => void;
  retain: (root: string) => void;
  release: (root: string) => void;
}

export const colorOf = (type: DamageType) => ({
  fire: 0xff6939, ice: 0xb9f3ff, water: 0x50c7ff, lightning: 0xb897ff,
  physical: 0xf4eee4, arcane: 0xc96dff, dark: 0xb485de, poison: 0x96d668,
})[type];

export function effect(kind: string, point: Vec2, radius: number, element: DamageType, end?: Vec2, y = 0.85): RenderVfxEvent {
  return { kind, ...point, y, yaw: 0, radius, endX: end?.x ?? null, endZ: end?.z ?? null,
    element, color: colorOf(element), scale: 1, duration: 0, label: null };
}

export function direction(from: Vec2, to: Vec2, fallback: Vec2 = { x: 0, z: -1 }): Vec2 {
  const dx = to.x - from.x, dz = to.z - from.z;
  const distance = Math.hypot(dx, dz);
  return distance ? { x: dx / distance, z: dz / distance } : fallback;
}

export const isEnemy = (unit: CombatEntity) => unit.alive && unit.targetable && unit.faction === 'enemy';
const isEnvironment = (attack: Attack) => attack.kind === 'environment';

/** Independent durations are retained when stronger slows expire before weaker ones. */
export function slow(unit: CombatEntity, fraction: number, expiry: number) {
  const current = unit.statuses.find(s => s.kind === 'slow' && s.amount === fraction);
  if (current) current.expiry = Math.max(current.expiry, expiry);
  else unit.statuses.push({ kind: 'slow', amount: fraction, expiry });
}

/** Applies the ordered damage packet in-place to the simulation's UID owner.
 * Signals are observations. SpellVM admits optional casts on its iterative queue. */
export class CombatEngine {
  private readonly states = new Map<string, ElementalState>();
  private readonly charged = new Map<string, Attack>();
  private readonly healing: { tick: number; amount: number }[] = [];

  constructor(private readonly ports: CombatEngineOptions) {}

  private get tick() { return this.ports.run().tick; }
  private tier(unit: CombatEntity) { return unit.kind === 'part' ? 'part' : this.ports.tier(unit); }
  private state(unit: CombatEntity) { return this.states.get(unit.uid) ?? elementalState(); }

  targets(origin: Vec2, radius: number) {
    return this.ports.index.circle(origin, radius, isEnemy);
  }

  private samples(origin: Vec2, radius: number) {
    return this.targets(origin, radius).map(unit => ({
      uid: unit.uid, alive: unit.alive, distanceSquared: distanceSquaredXZ(origin, unit.positionXZ), state: this.state(unit),
    }));
  }

  sample(origin: Vec2, radius: number) {
    return singularitySnapshot(this.samples(origin, radius), radius, this.tick);
  }

  clearHistory() {
    for (const [id, state] of this.states) this.states.set(id, clearTriune(state));
  }

  private endCharge(uid: string) {
    const prior = this.charged.get(uid);
    if (!prior) return;
    this.charged.delete(uid);
    this.ports.release(prior.cast.rootCastId);
  }

  private publish(unit: CombatEntity, state: ElementalState, poiseLoss = 0, origin?: Attack) {
    if (state.charge && origin) {
      this.endCharge(unit.uid);
      this.ports.retain(origin.cast.rootCastId);
      this.charged.set(unit.uid, origin);
    } else if (!state.charge) this.endCharge(unit.uid);
    this.states.set(unit.uid, state);
    unit.aura = state.auras;
    const frozen = unit.statuses.findIndex(s => s.kind === 'frozen');
    if (state.frozen) {
      const status = { kind: 'frozen', amount: 1, expiry: state.frozen.expiry };
      if (frozen < 0) unit.statuses.push(status);
      else unit.statuses[frozen] = status;
    } else if (frozen >= 0) unit.statuses.splice(frozen, 1);
    if (poiseLoss > 0 && unit.alive) this.ports.onPoise(unit, poiseLoss, state.vulnerableUntil);
  }

  beginTick() {
    const now = this.tick;
    for (const [uid, state] of this.states) {
      const unit = this.ports.index.get(uid);
      if (!unit?.alive) {
        this.states.delete(uid);
        this.endCharge(uid);
        continue;
      }
      const a = state.auras;
      if ((state.frozen && state.frozen.expiry <= now)
        || (a.fire && a.fire.expiry <= now)
        || (a.water && a.water.expiry <= now)
        || (a.ice && a.ice.expiry <= now)
        || (a.lightning && a.lightning.expiry <= now)) {
        this.publish(unit, expireElements(state, now));
      }
    }
  }

  pulseCharges() {
    let pulseOrigin: Vec2 | undefined;
    for (const [uid, attack] of this.charged) {
      const state = this.states.get(uid)!;
      const source = this.ports.index.get(uid);
      if (!source?.alive) { this.endCharge(uid); continue; }
      if (state.charge?.nextTick !== this.tick) continue;
      const point = { ...source.positionXZ };
      const pulse = tickElectroCharged(state, this.tick, uid, true, this.samples(point, 5));
      // Retain the old root through the last pulse, including its crit and kill listeners.
      for (const id of pulse.targets) {
        const unit = this.ports.index.get(id);
        if (!unit?.alive || !pulse.packet) continue;
        const end = { ...unit.positionXZ };
        const dir = direction(point, end);
        if (!this.packet(attack, pulse.packet, unit, point, dir)) continue;
        if (!isEnvironment(attack)) pulseOrigin ??= point;
        if (id !== uid && !isEnvironment(attack)) this.ports.signal({
          attack, kind: 'jump', targetId: id, point, direction: dir,
        });
        this.ports.emitVfx?.({ ...effect('electro_charged', point, 5, 'lightning', end),
          fieldId: attack.fieldId, targetUids: [id] });
      }
      this.publish(source, pulse.state);
    }
    if (pulseOrigin) this.ports.onElectroPulse?.(pulseOrigin);
  }

  displace(unit: CombatEntity, dir: Vec2, distance: number, reason: 'knockback' | 'teleport' = 'knockback') {
    const step = reactionDisplacement(distance, this.tier(unit));
    if (!step || !unit.alive) return;
    const p = unit.positionXZ;
    const end = { x: p.x + step * dir.x, z: p.z + step * dir.z };
    unit.positionXZ = this.ports.index.clip(p, end, unit.radius);
    this.ports.index.upsert(unit);
    if (distanceSquaredXZ(p, unit.positionXZ) > 0) this.ports.index.movement.set(unit.uid, reason);
  }

  private drain(attack: Attack, unit: CombatEntity, loss: number) {
    const { player } = this.ports;
    const { isEcho, isSecondary, derived } = attack.cast.originFlags;
    if (attack.kind !== 'player' || unit.kind === 'part' || isEcho || isSecondary || derived
      || !player.alive || !attack.stats.lifesteal || !loss || player.hp >= player.maxHp) return;
    const tick = this.tick;
    while (this.healing.length && this.healing[0].tick <= tick - 60) this.healing.shift();
    const remaining = player.maxHp * 0.1 - this.healing.reduce((total, value) => total + value.amount, 0);
    const amount = Math.min(loss * attack.stats.lifesteal, player.maxHp - player.hp, remaining);
    if (amount <= 0) return;
    player.hp += amount;
    const last = this.healing.at(-1);
    if (last?.tick === tick) last.amount += amount;
    else this.healing.push({ tick, amount });
    this.ports.onHeal?.(amount);
  }

  private damage(attack: Attack, unit: CombatEntity, raw: number, type: DamageType, critical: boolean,
    transform: boolean, credit?: ReactionCredit, source = attack.origin) {
    const { kind, cast: { sourceId, casterId, ownerId }, stats } = attack;
    const owner: ProjectileOwner = { sourceId, casterId, ownerId, faction: isEnvironment(attack) ? 'neutral' : 'ally', kind };
    const state = this.state(unit);
    const tick = this.tick;
    const shred = activeShred(state, tick);
    let vulnerability = state.vulnerableUntil > tick ? 0.2 : 0;
    for (const status of unit.statuses) {
      if (status.kind === 'vulnerable' && status.expiry > tick) vulnerability = Math.max(vulnerability, status.amount);
    }
    const hit = resolveEntityHit(owner, unit, raw * (critical ? stats.critDamage : 1), type,
      { ignoreArmor: transform || attack.ignoreArmor, armorShred: shred, resistShred: shred, vulnerability }, credit);
    if (!hit) return null;
    Object.assign(unit, hit.target);
    if (!transform) this.drain(attack, unit, hit.loss);
    this.ports.onDamage(unit, owner, hit, critical, type, source ?? this.ports.index.get(casterId)?.positionXZ);
    return hit;
  }

  /** Reaction packets never re-enter elemental application or normal hit listeners. */
  private packet(attack: Attack, packet: ReactionPacket, unit: CombatEntity, center: Vec2, dir: Vec2, result?: ReactionResult) {
    const frozen = (this.state(unit).frozen?.expiry ?? 0) > this.tick;
    const critical = packet.canCrit && this.ports.critRng() < attack.stats.critChance;
    const raw = packet.damage * (unit.kind === 'part' ? packet.partMultiplier ?? 1 : 1);
    const point = { ...unit.positionXZ };
    const hit = this.damage(attack, unit, raw, packet.damageType, critical, true,
      result && !packet.environment ? { run: this.ports.run(), reaction: result, packet } : undefined, center);
    if (!hit) return;
    if (!packet.environment) {
      const signal = { attack, targetId: unit.uid, point, direction: dir };
      if (critical) this.ports.signal({ ...signal, kind: 'crit' });
      if (hit.killed) this.ports.signal({ ...signal, kind: 'kill', wasFrozen: frozen });
    }
    if (packet.knockback) this.displace(unit, direction(center, point, dir), packet.knockback);
    return hit;
  }

  aftershock(attack: Attack, packet: ReactionPacket, center: Vec2) {
    for (const unit of this.targets(center, packet.radius)) {
      this.packet(attack, packet, unit, center, direction(center, unit.positionXZ));
    }
    this.ports.emitVfx?.(effect('duo_aftershock', center, packet.radius, 'fire', undefined, 0));
  }

  hit(attack: Attack, unit: CombatEntity, dir: Vec2, wave?: Set<string>, contact?: Vec2) {
    if (!isEnemy(unit)) return;
    const { cast, element, units, heavy, stats, mastery, rules } = attack;
    const environment = isEnvironment(attack);
    const targetPoint = { ...unit.positionXZ };
    const point = contact ? { ...contact } : targetPoint;
    const attenuation = attack.attenuation * (wave?.has(unit.uid) ? 0.25 : 1);
    wave?.add(unit.uid);
    const run = this.ports.run();
    const tier = this.tier(unit);
    const tick = run.tick;
    const spread = !!attack.applicationOnly;
    const result = resolveElementHit(this.state(unit), {
      ...cast, element, units, heavy, tick, tier, environment, arena: this.ports.layout.id,
      spellPower: stats.spellPower, elementalMastery: mastery, attenuation, isSpread: spread,
      rules: { ...rules, leg_triune: !!rules.leg_triune && !!this.ports.rules().leg_triune },
    }, environment ? undefined : { run, targetId: unit.uid });
    const signal = { attack, targetId: unit.uid, point, direction: dir };
    if (!spread && !environment) {
      const critical = this.ports.critRng() < attack.critChance;
      const direct = this.damage(attack, unit, attack.raw * attenuation * result.amplification, attack.damageType, critical,
        false, result.hit && result.amplification > 1 ? { run, reaction: result } : undefined);
      if (direct) {
        const hitPoint = attack.binding?.def.id === 'trig_minion' ? targetPoint : point;
        this.ports.signal({ ...signal, point: hitPoint, kind: 'hit', critical });
        if (critical) this.ports.signal({ ...signal, kind: 'crit' });
        if (direct.killed) this.ports.signal({ ...signal, point: targetPoint, kind: 'kill', wasFrozen: result.preHitFrozen });
      }
    }
    if (result.reaction) {
      if (!environment) this.ports.signal({ ...signal, kind: 'reaction', reaction: result });
      const recipe = result.reaction;
      const isTriune = recipe === 'thermal_burst' || recipe === 'plasma_storm' || recipe === 'absolute_zero'
        || recipe === 'prismatic_annihilation';
      if (isTriune) this.ports.onTriune?.(unit, CATACLYSMS[recipe].name);
      else if (!environment) {
        this.ports.onReaction?.(unit, recipe, result.amplification, attack.damageType);
        if (result.amplification > 1) {
          this.ports.emitVfx?.({ ...effect('reaction_hit', point, 1.1, attack.damageType, targetPoint, 0.85),
            fieldId: attack.fieldId });
        }
      }
      const targetUids = new Set(recipe === 'plasma_storm' ? [] : [unit.uid]);
      for (const packet of result.packets) {
        const victims = this.targets(point, packet.radius).slice(0, packet.maxTargets);
        for (const victim of victims) {
          const hit = this.packet(attack, packet, victim, point, dir, result);
          if (hit && (recipe !== 'plasma_storm' || packet.maxTargets === 3)) targetUids.add(victim.uid);
          if (victim !== unit && victim.alive && (recipe === 'absolute_zero' || recipe === 'superconduct')) {
            const status = applyReactionStatus(this.state(victim), tick, this.tier(victim), recipe, result.q);
            this.publish(victim, status.state, status.poiseLoss);
          }
        }
      }
      for (const tag of result.tags) this.ports.emitVfx?.({
        ...effect(tag, point, result.packets[0]?.radius ?? 1, attack.damageType, targetPoint),
        fieldId: attack.fieldId, targetUids: [...targetUids],
      });
    }
    this.publish(unit, result.state, result.poiseLoss, result.reaction === 'electro_charged' ? attack : undefined);
    if (unit.alive && attack.slow && attack.slowTicks) slow(unit, attack.slow, tick + attack.slowTicks);
  }
}

