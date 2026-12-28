import type {
  ArenaId, AuraElement, CastIdentity, DamageType, Element, ElementGauge, ElementalState, EnemyTier, ReactionPacket, RuleOverrides, VolatileRaid,
} from '../types/game';
import { reactionCreated } from './RaidCombat';

export type BinaryReaction = 'vaporize' | 'melt' | 'freeze' | 'shatter' | 'melt_shatter'
  | 'electro_charged' | 'overload' | 'superconduct';
export type Cataclysm = 'thermal_burst' | 'plasma_storm' | 'absolute_zero' | 'prismatic_annihilation';
export const CATACLYSMS: Readonly<Record<Cataclysm, { name: string; elements: readonly Element[] }>> = {
  thermal_burst: { name: '极热冰爆', elements: ['water', 'ice', 'fire'] },
  plasma_storm: { name: '等离子风暴', elements: ['water', 'lightning', 'fire'] },
  absolute_zero: { name: '绝对零域', elements: ['water', 'lightning', 'ice'] },
  prismatic_annihilation: { name: '棱镜湮灭', elements: ['fire', 'lightning', 'ice'] },
};
const spreadOrder: readonly Element[] = ['water', 'lightning', 'ice', 'fire'];

type TargetTier = EnemyTier | 'part';
export interface ElementHit extends CastIdentity {
  tick: number;
  element: AuraElement;
  units: number;
  heavy?: boolean;
  tier?: TargetTier;
  rules?: RuleOverrides;
  environment?: boolean;
  arena?: ArenaId;
  spellPower?: number;
  elementalMastery?: number;
  /** Already combines multishot, echo, split and same-wave coefficients once. */
  attenuation?: number;
  isSpread?: boolean;
}
export interface ReactionResult {
  state: ElementalState;
  reaction: BinaryReaction | Cataclysm | null;
  tags: (BinaryReaction | Cataclysm)[];
  applied: boolean;
  preHitFrozen: boolean;
  preHitShred: number;
  amplification: number;
  packets: ReactionPacket[];
  q: number;
  poiseLoss: number;
  hit: boolean;
}
export function elementalState(): ElementalState {
  return { auras: {}, history: {}, ready: {}, superconductUntil: 0, absoluteZeroUntil: 0, vulnerableUntil: 0 };
}
export function clearTriune(state: ElementalState): ElementalState {
  return { ...state, history: {} };
}

export function masteryFactors(em: number) {
  return { amplification: 1 + 1.25 * em / (200 + em), transformative: 1 + 1.8 * em / (180 + em) };
}
export function activeShred(state: ElementalState, tick: number) {
  return tick < state.absoluteZeroUntil ? 0.5 : tick < state.superconductUntil ? 0.35 : 0;
}
export function elementalDefenses(state: ElementalState, tick: number, armor: number, resistance: number) {
  const shred = activeShred(state, tick);
  return { armor: Math.max(0, armor * (1 - shred)), resistance: Math.max(-0.5, Math.min(0.75, resistance - shred)),
    vulnerability: state.vulnerableUntil > tick ? 0.2 : 0 };
}
export function reactionDisplacement(distance: number, tier: TargetTier) {
  if (tier === 'boss' || tier === 'part') return 0;
  return tier === 'elite' ? distance / 2 : distance;
}
export function packetDamage(packet: ReactionPacket, resistance: number, part = false, criticalMultiplier = 1) {
  return packet.damage * (1 - Math.max(-0.5, Math.min(0.75, resistance)))
    * (part ? packet.partMultiplier ?? 1 : 1) * (packet.canCrit ? criticalMultiplier : 1);
}

function stopInvalidCharge(state: ElementalState) {
  if (!state.auras.water || !state.auras.lightning) delete state.charge;
}

/** Returns a detached working state so published pre-hit values never change. */
export function expireElements(old: ElementalState, tick: number): ElementalState {
  const state: ElementalState = { ...old, auras: {}, history: {}, ready: {} };
  for (const e of spreadOrder) {
    const gauge = old.auras[e];
    if (gauge && gauge.units100 > 0 && gauge.expiry > tick) state.auras[e] = { ...gauge };
    const time = old.history[e];
    if (time !== undefined && tick - time < 180) state.history[e] = time;
  }
  for (const key in old.ready) {
    const due = old.ready[key];
    if (due > tick) state.ready[key] = due;
  }
  if (old.frozen && old.frozen.expiry > tick) state.frozen = { ...old.frozen };
  else delete state.frozen;
  if (old.charge) state.charge = { ...old.charge };
  stopInvalidCharge(state);
  return state;
}

function refresh(old: ElementGauge | undefined, units100: number, expiry: number): ElementGauge {
  return { units100: Math.max(old?.units100 ?? 0, units100), expiry: Math.max(old?.expiry ?? 0, expiry) };
}
function attach(state: ElementalState, element: Element, amount: number, tick: number) {
  if (amount > 0) state.auras[element] = refresh(state.auras[element], amount, tick + (amount > 100 ? 540 : 360));
}

function freeze(state: ElementalState, tick: number, tier: TargetTier, units100: number, absolute: boolean) {
  if (tier === 'boss' || tier === 'part') {
    state.vulnerableUntil = Math.max(state.vulnerableUntil, tick + Math.ceil(180 * units100 / 100));
    return 25 * units100 / 100;
  }
  const duration = tier === 'elite' ? (absolute ? 90 : 72) : (absolute ? 150 : 120);
  state.frozen = refresh(state.frozen, units100, tick + Math.ceil(duration * units100 / 100));
  return 0;
}

/** Called for each additional victim of a reaction area, after that victim's damage. */
export function applyReactionStatus(old: ElementalState, tick: number, tier: TargetTier,
  reaction: ReactionResult['reaction'], q = 1) {
  const state = expireElements(old, tick);
  let poiseLoss = 0;
  if (reaction === 'freeze' || reaction === 'absolute_zero') {
    poiseLoss = freeze(state, tick, tier, Math.round(100 * q), reaction === 'absolute_zero');
  }
  if (reaction === 'absolute_zero') state.absoluteZeroUntil = Math.max(state.absoluteZeroUntil, tick + 360);
  if (reaction === 'superconduct') {
    state.superconductUntil = Math.max(state.superconductUntil, tick + Math.ceil(360 * Math.round(100 * q) / 100));
  }
  return { state, poiseLoss };
}

export function resolveElementHit(old: ElementalState, input: ElementHit,
  raid?: { run: VolatileRaid; targetId: string }): ReactionResult {
  const { tick, casterId, element, environment = false, tier = 'normal', heavy = false } = input;
  const { rootCastId, castId, sourceId, ownerId, chainId, segmentId, depth, originFlags } = input;
  if (!Number.isInteger(depth) || depth < 0 || depth > 4 || !originFlags ||
      ![rootCastId, castId, ownerId, casterId, sourceId].every(id => typeof id === 'string' && id.length > 0))
    throw new RangeError('无效的施法来源');
  const spread = input.isSpread || originFlags.isSpread;
  if (!Number.isSafeInteger(tick) || tick < 0 || !Number.isFinite(input.units) || input.units < 0 ||
      input.units > 2 || (element !== null && !spreadOrder.includes(element))) throw new RangeError('元素输入无效');
  const state = expireElements(old, tick);
  const triune = !environment && !!input.rules?.leg_triune;
  if (!environment && !triune) state.history = {};
  const sp = environment ? 20 : input.spellPower ?? 20;
  const factors = masteryFactors(environment ? 0 : input.elementalMastery ?? 0);
  const mapFactor = !environment && input.arena === 'marsh' ? 1.15 : 1;
  const transform = factors.transformative * mapFactor * (environment ? 1 : input.attenuation ?? 1);
  const units = element && !Object.hasOwn(state.ready, casterId) ? Math.round(input.units * 100) : 0;
  const active = units > 0 ? element : null;
  if (active) state.ready = { ...state.ready, [casterId]: tick + 24 };
  const result: ReactionResult = {
    state, reaction: null, tags: [], applied: !!active, preHitFrozen: !!state.frozen,
    preHitShred: activeShred(state, tick), amplification: 1, packets: [], q: 0, poiseLoss: 0, hit: !spread,
  };
  function packet(damageType: DamageType, radius: number, raw: number,
    effects: Pick<ReactionPacket, 'maxTargets' | 'partMultiplier' | 'knockback'> = {}): ReactionPacket {
    return Object.freeze({ rootCastId, castId, sourceId, ownerId, casterId, chainId, segmentId, depth,
      originFlags: Object.freeze(spread ? { ...originFlags, isSpread: true as const } : { ...originFlags }),
      damageType, radius, damage: raw * transform, canCrit: !environment && !!input.rules?.leg_fracture,
      environment, ...effects });
  }
  function finish(recipe: ReactionResult['reaction'], consumed = 0, multiplier?: number) {
    result.q = consumed / 100;
    result.reaction = recipe;
    result.tags = recipe === 'melt_shatter' ? ['melt', 'shatter'] : recipe ? [recipe] : [];
    if (multiplier !== undefined) {
      result.amplification = 1 + result.q * (multiplier * factors.amplification - 1) * mapFactor;
    }
    stopInvalidCharge(state);
    if (raid) reactionCreated(raid.run,raid.targetId,input,result);
    return result;
  }
  function remainder(amount: number, allowRefresh = false) {
    if (active && (!Object.keys(state.auras).length || (allowRefresh && state.auras[active]))) {
      attach(state, active, amount, tick);
    }
  }

  if (triune && active) {
    const history = state.history;
    if (history[active] === undefined && Object.keys(history).length === 2) {
      const kind = (Object.keys(CATACLYSMS) as Cataclysm[]).find(id =>
        CATACLYSMS[id].elements.every(e => e === active || history[e] !== undefined))!;
      state.auras = {};
      state.history = {};
      delete state.frozen;
      delete state.charge;
      switch (kind) {
        case 'thermal_burst':
          result.packets.push(packet('fire', 4.5, 35 + 2.8 * sp));
          return finish(kind, 100, 2.5);
        case 'plasma_storm':
          result.packets.push(packet('lightning', 4.5, 30 + 2.4 * sp),
            packet('lightning', 6, 1.2 * sp, { maxTargets: 3 }));
          break;
        case 'absolute_zero':
          result.packets.push(packet('ice', 4.5, 26 + 2 * sp));
          result.poiseLoss = freeze(state, tick, tier, 100, true);
          state.absoluteZeroUntil = Math.max(state.absoluteZeroUntil, tick + 360);
          break;
        case 'prismatic_annihilation':
          result.packets.push(packet('arcane', 3.2, 45 + 3.6 * sp, { partMultiplier: 2 }));
          break;
      }
      return finish(kind, 100);
    }
    history[active] = tick;
  }

  const frozen = state.frozen;
  if (frozen && (heavy || active === 'fire')) {
    const melt = active === 'fire';
    const amount = melt ? Math.min(frozen.units100, units) : frozen.units100;
    if (heavy || amount === frozen.units100) delete state.frozen;
    else frozen.units100 -= amount;
    remainder(melt ? units - amount : units, !melt);
    if (heavy) result.packets.push(packet('physical', 3, (20 + 1.8 * sp) * amount / 100));
    if (melt) return finish(heavy ? 'melt_shatter' : 'melt', amount, 2);
    return finish('shatter', amount);
  }
  if (!active) return finish(null);

  const base = spreadOrder.find(e => state.auras[e]);
  if (!base || state.auras[active]) {
    attach(state, active, units, tick);
    return finish(null);
  }
  const pair = (a: Element, b: Element) => (base === a && active === b) || (base === b && active === a);
  if (pair('water', 'lightning')) {
    attach(state, active, units, tick);
    state.charge = { nextTick: tick + 24, remaining: 6,
      packet: packet('lightning', 5, 12 + 0.75 * sp, { maxTargets: 5 }) };
    return finish('electro_charged', 100);
  }
  // Water is first in spreadOrder, so a double aura never consumes lightning here.
  const gauge = state.auras[base]!;
  const amount = Math.min(100, gauge.units100, units);
  gauge.units100 -= amount;
  if (!gauge.units100) delete state.auras[base];
  remainder(units - amount);
  if (pair('fire', 'water')) return finish('vaporize', amount, active === 'fire' ? 1.5 : 2);
  if (pair('fire', 'ice')) return finish('melt', amount, active === 'fire' ? 2 : 1.5);
  if (pair('water', 'ice')) {
    result.poiseLoss = freeze(state, tick, tier, amount, false);
    return finish('freeze', amount);
  }
  if (pair('fire', 'lightning')) {
    result.packets.push(packet('fire', 3.5, (22 + 1.9 * sp) * amount / 100, { knockback: 2.5 * amount / 100 }));
    return finish('overload', amount);
  }
  state.superconductUntil = Math.max(state.superconductUntil, tick + Math.ceil(360 * amount / 100));
  result.packets.push(packet('ice', 3.5, (14 + sp) * amount / 100));
  return finish('superconduct', amount);
}

export interface ElementTarget {
  uid: string;
  distanceSquared: number;
  alive: boolean;
  state: ElementalState;
  tier?: TargetTier;
}
function nearest(targets: readonly ElementTarget[], radius: number) {
  const seen = new Set<string>();
  return targets.filter(t => t.alive && t.distanceSquared <= radius ** 2)
    .sort((a, b) => a.distanceSquared - b.distanceSquared || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))
    .filter(t => !seen.has(t.uid) && seen.add(t.uid));
}
export function reactionTargets(packet: ReactionPacket, targets: readonly ElementTarget[]) {
  return nearest(targets, packet.radius).slice(0, packet.maxTargets).map(t => t.uid);
}
export function tickElectroCharged(old: ElementalState, tick: number, sourceUid: string,
  alive: boolean, candidates: readonly ElementTarget[] = []) {
  const state = expireElements(old, tick);
  const charge = state.charge;
  const idle = { state, targets: [] as string[], packet: null };
  if (!alive) delete state.charge;
  if (!alive || !charge || tick !== charge.nextTick) return idle;
  const { water, lightning } = state.auras;
  if (!water || !lightning || water.units100 < 20 || lightning.units100 < 20) {
    if (water && water.units100 < 20) delete state.auras.water;
    if (lightning && lightning.units100 < 20) delete state.auras.lightning;
    delete state.charge;
    return idle;
  }
  const others = nearest(candidates, 5).filter(t => t.uid !== sourceUid && (t.state.auras.water?.expiry ?? 0) > tick);
  const targets = [sourceUid, ...others.slice(0, 4).map(t => t.uid)];
  water.units100 -= 20;
  lightning.units100 -= 20;
  if (!water.units100) delete state.auras.water;
  if (!lightning.units100) delete state.auras.lightning;
  if (--charge.remaining === 0 && state.auras.water && state.auras.lightning) delete state.auras.lightning;
  charge.nextTick += 24;
  stopInvalidCharge(state);
  return { state, targets, packet: charge.packet };
}

export function singularitySnapshot(targets: readonly ElementTarget[], radius: number, tick: number) {
  const sample = nearest(targets, radius)[0];
  if (!sample) return null;
  const { auras } = expireElements(sample.state, tick);
  const inputs = spreadOrder.flatMap(element => {
    const gauge = auras[element];
    return gauge ? [{ element, units: gauge.units100 / 100 }] : [];
  });
  return { sampleUid: sample.uid, inputs };
}

/** Targets are post-explosion survivors. Reuse the original caster and its attachment lock. */
export function spreadSingularity(snapshot: ReturnType<typeof singularitySnapshot>, survivors: readonly ElementTarget[],
  radius: number, origin: ElementHit) {
  if (!snapshot || origin.isSpread || origin.originFlags.isSpread) return [];
  return nearest(survivors, radius).filter(target => target.uid !== snapshot.sampleUid).map(target => {
    let state = target.state;
    const results = snapshot.inputs.map(input => {
      const result = resolveElementHit(state, { ...origin, ...input, tier: target.tier, heavy: false, isSpread: true });
      state = result.state;
      return result;
    });
    return { uid: target.uid, state, results };
  });
}

export const ElementalSystem = { elementalState, clearTriune, expireElements, resolveElementHit, tickElectroCharged,
  applyReactionStatus, singularitySnapshot, spreadSingularity, elementalDefenses, packetDamage, reactionTargets,
  reactionDisplacement };
