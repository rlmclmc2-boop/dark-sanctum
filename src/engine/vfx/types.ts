import type { Vector3 } from 'three';
import type { DamageType, RenderVfxEvent, WorldSnapshot } from '../../types/game';
import type { SpellLights } from '../SceneManager';
import type { Batch, MaskLayers, ParticleField, Trails } from '../VfxManager';
import type { VolumetricPool } from './VolumetricPool';

export {
  lootProfile, RAIN_EDGE, WINTER_EDGE, STATIC_FIRE, STATIC_ICE, STATIC_WATER,
  STATIC_ARC, STATIC_RUNE, STATIC_BLAST, STATIC_PRISM,
} from '../VfxProfiles';

export const MASKS = [
  'vfx_blossom_canopy', 'vfx_breath_cone', 'vfx_dome_shield', 'vfx_pillar_vortex',
  'vfx_shock_crown', 'vfx_slash_crescent', 'vfx_thrust_lance',
] as const;
export type Mask = typeof MASKS[number];
export const [CANOPY, BREATH, DOME, VORTEX, CROWN, SLASH, LANCE] = MASKS;
export const FIRE = 0, ICE = 1, WATER = 2, ARC = 3, SMOKE = 5, STAR = 6, GLOW = 7;
export const CYAN = 0x50c7ff, GOLD = 0xf6d783, BRONZE = 0xc69c58, FROST = 0x87e7ff, VIOLET = 0xb897ff;
export const TAU = 2 * Math.PI;
export const clamp = (n: number) => Math.min(1, Math.max(0, n));
export const fract = (n: number) => n - Math.floor(n);
// Decouple radial velocity from golden-angle spacing so particles do not form a single spiral.
export const scatter = (i: number) => fract(Math.sin(i * 78.233 + 15.481) * 43758.5453);
export const palette: Record<DamageType, [number, number, number]> = {
  fire: [0xff6939, 0xfff0b8, FIRE], water: [CYAN, 0xd8f6ff, WATER], ice: [0xb9f3ff, 0xffffff, ICE],
  lightning: [VIOLET, 0xf4ebff, ARC], physical: [0xf4eee4, 0xffffff, GLOW],
  arcane: [0xc96dff, GOLD, STAR], poison: [0x97d864, 0xd5ffab, GLOW], dark: [0xa566cf, VIOLET, GLOW],
};

export const SIGIL = 4, RIPPLE = 5, HEX = 6, FRACTURE = 7, BLAST = 8, GRID = 9, PETALS = 11, PLAIN = 12, SCORCH = 17;

// SpellVM projects count as a decimal label, radius in metres, yaw from +X toward +Z,
// and the individual contact radius as scale. Older snapshots only sent contact radius.
const decimalCount = /^\d+$/;
export function orbitParameters(e: RenderVfxEvent, time: number, elapsed: number,
  out: { count: number; radius: number; phase: number; blade: number }) {
  const label = e.label?.trim() ?? '';
  const numeric = decimalCount.test(label);
  const encoded = numeric ? label : /\b(?:blades|count)\s*[:=]\s*(\d+)\b/i.exec(label)?.[1];
  const legacyCount = !encoded && Number.isInteger(e.radius) && e.radius >= 2 && e.radius <= 5;
  const count = Math.min(5, Math.max(2, encoded ? Number(encoded) : legacyCount ? e.radius : 2));
  const metadata = !numeric && label.length > 0;
  const distance = metadata ? Number(/\b(?:orbitRadius|radius)\s*[:=]\s*([\d.]+)/i.exec(label)?.[1]) : NaN;
  const angle = metadata ? Number(/\bphase\s*[:=]\s*([+-]?[\d.]+)/i.exec(label)?.[1]) : NaN;
  const hasOrbitRadius = !legacyCount && e.radius > 0 && (encoded || e.radius >= 2);
  const radius = Number.isFinite(distance) && distance > 0 ? distance : hasOrbitRadius ? e.radius : 2.8;
  const start = Number.isFinite(angle) ? angle : encoded || e.yaw ? e.yaw : undefined;
  const phase = start === undefined ? time * TAU * 1.4 : start + elapsed * TAU * 1.4;
  const blade = encoded ? e.scale : e.radius < 2 ? e.radius : .45;
  out.count = count;
  out.radius = radius;
  out.phase = phase;
  out.blade = blade > 0 ? blade : .45;
  return out;
}

export const defaultElement = new Map<string, DamageType>([
  ['core_ember','fire'], ['core_meteor','fire'], ['core_icelance','ice'], ['core_frostnova','ice'],
  ['core_orbitblades','ice'], ['core_tidebolt','water'], ['core_rain','water'], ['core_chainlightning','lightning'],
  ['core_thunderpillar','lightning'], ['sum_imp','fire'], ['sum_skelmage','lightning'], ['sum_turret','lightning'],
  ['sum_golem','physical'], ['core_gravity','arcane'], ['breath','fire'], ['magma_erupt','fire'],
  ['affix_frozen','ice'], ['affix_molten','fire'], ['affix_molten_death','fire'], ['affix_arcane','arcane'],
  ['affix_shielded','water'], ['affix_berserk','fire'], ['affix_vampiric','dark'],
]);

export type Project = (x: number, y: number, z: number) => { visible: boolean };
type BatchWriter = Pick<Batch, 'push' | 'count' | 'capacity'>;
type Position = Readonly<{ x: number; y: number; z: number }>;

/** Construct once per scene. Skills can submit draws but cannot reset pools or advance time. */
export interface SkillVfxContext {
  readonly particles: Pick<ParticleField, 'spawnAt'>;
  readonly trails: Pick<Trails, 'add'>;
  readonly layers: Pick<MaskLayers, 'add'>;
  readonly lights: Pick<SpellLights, 'offer'>;
  readonly rain: BatchWriter & Pick<Batch, 'attributes'>;
  readonly lootMarks: BatchWriter;
  readonly gate: BatchWriter;
  readonly threads: BatchWriter;
  readonly heatWaves: Float32Array;
  readonly volumetric: Pick<VolumetricPool, 'fireball' | 'crystal' | 'shockDome' | 'accretionRing'
    | 'boulder' | 'gem' | 'waterWave' | 'boltTube'>;
  readonly t: number;
  readonly lastTime: number;
  readonly frameDt: number;
  readonly worldTick: number;
  readonly reduced: boolean;
  readonly firing: boolean;
  readonly mobile: boolean;
  readonly density: number;
  readonly gain: number;
  readonly rainBudget: number;
  readonly ringsLeft: number;
  readonly ringCount: number;
  readonly exit: Vector3;
  readonly arena: WorldSnapshot['arena'];
  readonly project: Project;
  readonly seed: number;
  nextSeed(): number;

  point(x: number, y: number, z: number, size: number, tex: number, color: number, alpha?: number): void;
  streak(x: number, y: number, z: number, vx: number, vy: number, vz: number,
    width: number, length: number, tex: number, color: number, alpha?: number, anchor?: number): void;
  arc(x: number, y: number, z: number, ex: number, ey: number, ez: number,
    color: number, opacity?: number, width?: number, seed?: number): void;
  ring(x: number, z: number, radius: number, color: number, mode?: number, opacity?: number,
    yaw?: number, progress?: number, height?: number): void;
  beam(x: number, z: number, h: number, w: number, color: number, opacity: number, tier?: number, angle?: number): void;
  helix(x: number, z: number, r: number, h: number, color: number, core: number,
    count: number, turns: number, opacity: number): void;
  spray(e: RenderVfxEvent, radius: number, count: number, texture: number, color: number,
    size?: number, secondary?: number, petals?: number, height?: number): void;
  electricOrigin(e: RenderVfxEvent, world: WorldSnapshot): Position;
  electricSparks(x: number, y: number, z: number, color: number, count: number): void;
  reactionArcs(e: RenderVfxEvent, world: WorldSnapshot, fade: number, color: number, fork?: boolean): void;
  reactionArc(e: RenderVfxEvent, world: WorldSnapshot, fade: number, color: number,
    fork: boolean, ex: number, ez: number, i: number): void;
}

/** One transient set of derived parameters per manager, consumed synchronously by a single skill. */
export class EffectFrame {
  event!: RenderVfxEvent;
  kind = '';
  age = 0;
  life = 0;
  persistent = false;
  airY = 0;
  flash = 0;
  element?: DamageType;
  core = 0;
  tex = 0;
  color = 0;
  p = 0;
  fade = 0;
  pulse = 0;
  r = 0;
  ex = 0;
  ez = 0;

  set(e: RenderVfxEvent, kind: string, age: number, life: number, persistent: boolean) {
    this.event = e;
    this.kind = kind;
    this.age = age;
    this.life = life;
    this.persistent = persistent;
    this.airY = Math.max(.65, e.y);
    this.flash = (1 - clamp(age / .14)) ** 2;
    this.element = e.element ?? defaultElement.get(kind);
    const colors = palette[this.element ?? 'arcane'];
    this.core = colors[1];
    this.tex = colors[2];
    this.color = this.element ? colors[0] : e.color || colors[0];
    this.p = clamp(age / life);
    this.fade = persistent ? 1 : 1 - this.p;
    this.pulse = 1 - (1 - this.p) ** 3;
    this.r = e.radius || Math.max(.25, e.scale);
    this.ex = e.endX ?? e.x + Math.sin(e.yaw) * this.r;
    this.ez = e.endZ ?? e.z + Math.cos(e.yaw) * this.r;
    return this;
  }
}

/** A repeat is already an impact. Never play the original wind-up a second time. */
export function renderRepeatImpact(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: { x, z, yaw }, kind, r, color, fade, pulse, p, core, flash } = frame;
  const collapse = kind === 'core_gravity_collapse';
  ctx.ring(x, z, r, color, collapse ? SIGIL : BLAST, .73 * fade);
  ctx.layers.add(CROWN, x, .05, z, yaw, r * (.58 + .42 * pulse), color, .56 * fade, 1.16, p, 1.52);
  ctx.point(x, .44, z, .84, STAR, core, .85 * flash);
}
