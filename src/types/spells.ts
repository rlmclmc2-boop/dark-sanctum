import type { AuraElement, DamageType } from './game';

export type CoreId = 'core_ember' | 'core_meteor' | 'core_tidebolt' | 'core_rain' | 'core_icelance'
  | 'core_frostnova' | 'core_chainlightning' | 'core_thunderpillar' | 'core_orbitblades' | 'core_gravity';
export type SummonId = 'sum_skelmage' | 'sum_golem' | 'sum_turret' | 'sum_imp';
export type TriggerId = 'trig_hit' | 'trig_crit' | 'trig_reaction' | 'trig_kill' | 'trig_minion' | 'trig_cwdt';
export type ModifierId = 'mod_pyro' | 'mod_hydro' | 'mod_cryo' | 'mod_electro'
  | 'mod_multishot' | 'mod_pierce_chain' | 'mod_expand' | 'mod_focus';
export type ModuleId = CoreId | SummonId | TriggerId | ModifierId;
export interface ModuleInstance { uid: string; id: ModuleId }
export interface SpellLink { capacity: number; slots: ModuleInstance[] }
export type Element = NonNullable<AuraElement>;

interface CastDef {
  name: string;
  damageType: DamageType;
  units: 0 | 1 | 2;
  cooldown: number;
  range: number;
  flatDamage: number;
  spellRatio: number;
  heavy: boolean;
  radius?: number;
  projectileSpeed?: number;
  projectileRadius?: number;
}
export interface CoreDef extends CastDef {
  kind: 'core';
  id: CoreId;
  shape: 'projectile' | 'circle' | 'rain' | 'nova' | 'arc' | 'orbit' | 'gravity';
  delayTicks?: number;
  pierceCount?: number;
  chainCount?: number;
  critBonus?: number;
  slow?: number;
  slowTicks?: number;
  durationTicks?: number;
  pulseTicks?: number;
  pulses?: number;
  batchLimit?: number;
  orbitRadius?: number;
  bladeCount?: number;
  rotationsPerSecond?: number;
  contactLockTicks?: number;
  pullSpeed?: number;
  preferWater?: boolean;
  targeting?: 'densest' | 'nearest';
}
export interface SummonDef extends CastDef {
  kind: 'summon';
  id: SummonId;
  cost: number;
  lifespanTicks: number | null;
  hpFactor: number;
  moveSpeed: number;
  attackTicks: number | null;
  threat: number;
  taunt?: { periodTicks: number; radius: number; bonus: number; durationTicks: number };
  detonateOnContact?: boolean;
}
export interface TriggerDef {
  kind: 'trigger';
  id: TriggerId;
  name: string;
  chance: number;
  icd: number;
  multiplier: number;
  origin: 'hit' | 'crit' | 'reaction' | 'death' | 'firstTarget' | 'player';
  everyAttacks?: number;
  orCritical?: boolean;
  lossFraction?: number;
  lossCap?: number;
}
export interface ModifierDef {
  kind: 'modifier';
  id: ModifierId;
  name: string;
  convert?: Element;
  params: Readonly<Record<string, number>>;
}
export type SpellModuleDef = CoreDef | SummonDef | TriggerDef | ModifierDef;
export type DuoId = 'duo_thermal' | 'duo_stormlegion' | 'duo_resonance' | 'duo_shrapnel'
  | 'duo_aftershock' | 'duo_permafrost';
export interface DuoBoonDef {
  id: DuoId;
  name: string;
  requires: readonly [Element, Element] | readonly ['summon', 'trigger'] | readonly ['sum_imp', 'projectileOrMultishot'];
  event: 'melt' | 'chargedJump' | 'ownerCrit' | 'impDetonation' | 'overload' | 'frozenKill';
  effect:
    | { kind: 'fan'; element: 'ice'; axis: 'incoming'; compoundMelt: true }
    | { kind: 'armySpeed'; excludeSource: true; refreshAll: true; retimeCurrentAttack: false }
    | { kind: 'armyCooldown'; includeOwnerReactionCrit: true; includeDetonations: false; shared: true }
    | { kind: 'barrage'; axis: 'worldX'; element: 'summon'; fallback: 'fire'; inheritMinionDamage: true;
        inheritPierceAndChain: true; allowMicro: false; allowTimeout: false }
    | { kind: 'aftershock'; element: 'fire'; snapshot: 'beforeMitigation'; canCrit: false;
        canHitTrigger: false; canReact: false; sameRadius: true }
    | { kind: 'pool'; element: 'water'; preHitFrozen: true; ownerLock: true; earliestOnly: true; oncePerKill: true };
  params: Readonly<Record<string, number>>;
}

export interface ElementGauge { units100: number; expiry: number }
export interface CastFlags {
  readonly isEcho?: true;
  readonly isLoop?: true;
  readonly isSplit?: true;
  readonly isSecondary?: true;
  readonly isSpread?: true;
  readonly derived?: true;
  readonly duoMask?: number;
}
export interface CastIdentity {
  readonly rootCastId: string;
  readonly castId: string;
  readonly sourceId: string;
  readonly ownerId: string;
  readonly casterId: string;
  readonly chainId: string;
  readonly segmentId: string;
  readonly depth: number;
  readonly originFlags: CastFlags;
}
export interface ReactionPacket extends CastIdentity {
  readonly damageType: DamageType;
  readonly damage: number;
  readonly radius: number;
  readonly maxTargets?: number;
  readonly partMultiplier?: number;
  readonly knockback?: number;
  readonly canCrit: boolean;
  readonly environment: boolean;
}
export interface ElementalState {
  auras: Partial<Record<Element, ElementGauge>>;
  frozen?: ElementGauge;
  history: Partial<Record<Element, number>>;
  /** First allowed tick per caster, scoped to this target. */
  ready: Record<string, number>;
  charge?: { nextTick: number; remaining: number; readonly packet: ReactionPacket };
  superconductUntil: number;
  absoluteZeroUntil: number;
  vulnerableUntil: number;
}
