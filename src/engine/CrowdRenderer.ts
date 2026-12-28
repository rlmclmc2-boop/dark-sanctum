import * as THREE from 'three';
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { FloatingTextEvent, RenderEntitySnapshot as Entity, RenderVfxEvent, V2Asset, WorldSnapshot } from '../types/game';
import type { AssetLoader } from './AssetLoader';
import { reserveUpload, upload } from './VfxProfiles';
import { releaseContextBindings, type GroundCullBounds } from './SceneManager';

type Model = Awaited<ReturnType<AssetLoader['acquireModel']>>;
type Sprite = Awaited<ReturnType<AssetLoader['acquireTexture']>>;
const NO_AFFIXES: readonly string[] = [];
const CORPSES = 48;
const ENEMIES = 80 + CORPSES;
const GOLEM = 'enemy-10_golem_large';
const TURRET = 'part-omega-robot';
const GUARD = 'part-golem-small';
const GHOST = 'enemy-2_ghost';
const IMP = 'enemy-0_slime';
const TAU = 2 * Math.PI;
// The nineteen static GLBs face +X. The mage, pets and simulation yaw zero face +Z.
const STATIC_FORWARD = -Math.PI / 2;
const WHITE = new THREE.Color(0xffffff);
const scratchColor = new THREE.Color();
const transform = new THREE.Matrix4();
const scale = new THREE.Vector3();
const point = new THREE.Vector3();
const angles = new THREE.Euler(0, 0, 0, 'YXZ');
const { clamp, lerp } = THREE.MathUtils;
const wrap = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));
const saturate = (value: number) => clamp(value, 0, 1);
const smooth = (value: number) => value * value * (3 - 2 * value);

const RAD = Math.PI / 180;
export const LOCOMOTION_DAMPING = { velocity: 16, start: 22, stop: 28, hips: 12, chest: 18, head: 14, pet: 14, tail: 9 } as const;
export const MAGE_STRIDE = 2.16;
export const ENEMY_SHEAR = { foot: 0.08, torso: 0.06, twist: 0.12, lean: 0.08 } as const;
const fract = (value: number) => value - Math.floor(value);

export function advanceWalkPhase(phase: number, distance: number, stride: number, reason: Entity['moveReason']) {
  return reason === 'walk' ? fract(phase + distance / stride) : phase;
}

export function damp(value: number, target: number, lambda: number, dt: number) {
  return lerp(value, target, -Math.expm1(-lambda * dt));
}

export function stepYaw(value: number, target: number, maxDegreesPerSecond: number, dt: number, lambda = Infinity) {
  const limit = maxDegreesPerSecond * RAD * dt;
  const delta = wrap(target - value);
  return wrap(value + clamp(lambda === Infinity ? delta : damp(0, delta, lambda, dt), -limit, limit));
}

export function quinticSwing(u: number) {
  return u * u * u * (10 + u * (-15 + 6 * u));
}

export function solveTwoBone(distance: number, upper: number, lower: number, out = { reach: 0, along: 0, bend: 0 }) {
  const reach = clamp(distance, Math.abs(upper - lower) + 1e-6, (upper + lower) * 0.98);
  const along = (upper * upper - lower * lower + reach * reach) / (2 * reach);
  out.reach = reach;
  out.along = along;
  out.bend = Math.sqrt(Math.max(0, upper * upper - along * along));
  return out;
}

export function trotOffset(lateralSign: number, hind: boolean) {
  return (lateralSign > 0) !== hind ? 0 : Math.PI;
}

const swingLift = (u: number) => 16 * u * u * (1 - u) * (1 - u);
const mageStride = (speed: number) => clamp(speed / 2.5, 0.40, MAGE_STRIDE);
const mageStance = (speed: number) => speed >= 5.4 ? 0.18 : Math.min(0.58, 0.389 / mageStride(speed));

interface ActorEffects {
  playerFoot?(x: number, z: number): void;
  actorFx(kind: 'step' | 'soul' | 'tear' | 'staff' | 'rift' | 'star',
    x: number, y: number, z: number, color: number, dx?: number, dz?: number): void;
  staffOrb?(x: number, y: number, z: number, cast: number, color?: number): void;
}

const enum Gait { Mage, Pet, Leap, Sprint, Spirit, March, Trot, Satellite, Turret }

function gaitCodeOf(gait: Gait, skin: boolean): number {
  if (skin) return -1;
  switch (gait) {
    case Gait.Trot: return 0;
    case Gait.Sprint: return 1;
    case Gait.Leap: return 2;
    case Gait.Spirit: case Gait.Satellite: return 3;
    case Gait.March: return 4;
    case Gait.Turret: return 5;
    default: return -1;
  }
}

function gaitOf(e: Entity) {
  if (e.kind === 'player') return Gait.Mage;
  if (e.kind === 'pet') return Gait.Pet;
  if (e.kind === 'part') return Gait.Satellite;
  if (e.kind === 'boss' || e.kind === 'colossus') return Gait.March;
  // The frost, molten and void elite variants share their base mesh.
  switch (e.assetId) {
    case IMP: return Gait.Leap;
    case 'enemy-1_boar': case 'enemy-wind-hound': return Gait.Sprint;
    case GHOST: return e.kind === 'minion' ? Gait.Trot : Gait.Spirit;
    case TURRET: return Gait.Turret;
    case 'enemy-feather-flock': return Gait.Spirit;
    case GUARD: case 'enemy-4_troll': case 'enemy-stone-beetles': return Gait.March;
    default: return Gait.Trot;
  }
}

class Pose {
  x = 0; y = 0; z = 0;
  pitch = 0; roll = 0; yaw = 0;
  sx = 1; sy = 1;
}

class Motion {
  readonly pose = new Pose();
  readonly gait: Gait;
  readonly strideLength: number;
  private readonly spawnYaw: number;
  speedXZ = 0;
  turnRate = 0;
  runCycle = 0;
  castPulse = 0;
  castYaw = 0;
  chestAim = 0;
  headAim = 0;
  dt = 0;
  poseHeld = false;
  resetFeet = false;
  footX = 0;
  footZ = 0;
  travelX = 0;
  travelZ = 1;
  recoilPitch = 0;
  recoilRoll = 0;
  get walkStride() { return this.gait === Gait.Mage ? mageStride(this.velocity) : this.strideLength; }
  hitstop = 0;
  private segmentReason: Entity['moveReason'];
  private castStart = 0;
  private attackHold = 0;
  hitRecoil = 0;
  spawnProgress = 0;
  clock = 0;
  run = 0;
  tailWave = 0;
  cast = 0;
  death = 0;
  absorbing = false;
  burn = 0;
  staffFlash = false;
  footStrike = 0;
  landingFx = false;
  wispFx = false;
  windupGlow = 0;
  actionPulse = 0;
  readonly gaitCode: number;
  private prevX = 0;
  private prevZ = 0;
  private prevYaw = 0;
  private currX = 0;
  private currZ = 0;
  private currYaw = 0;
  private pushX = 0;
  private pushZ = 0;
  private velocity = 0;
  private yaw: number;
  private lastCycle = 0;
  private wispClock = 0;

  constructor(public e: Entity, private tick: number) {
    // An actor can already be frozen on its first snapshot, before animate() runs.
    this.pose.x = e.x;
    this.pose.z = e.z;
    this.pose.yaw = e.yaw;
    this.spawnYaw = e.yaw;
    this.yaw = this.castYaw = this.prevYaw = this.currYaw = e.yaw;
    this.footX = this.prevX = this.currX = e.x;
    this.footZ = this.prevZ = this.currZ = e.z;
    this.gait = gaitOf(e);
    this.gaitCode = e.kind === 'boss' && e.assetId === 'enemy-7_hydra' ? 6
      : e.kind === 'boss' && e.assetId === 'enemy-9_twin_dragon' ? 7
      : gaitCodeOf(this.gait, e.kind === 'player' || e.kind === 'pet');
    this.strideLength = [MAGE_STRIDE, 0.78, e.kind === 'minion' ? 2.4 : 1.32, 1.95, 2,
      Math.min(3.2, heightOf(e) * 0.90), 1.30, 2, 1][this.gait];
    this.spawnProgress = e.kind === 'player' || e.kind === 'pet' || e.freezeTint > .5 ? 1 : 0;
    // Decorrelate idle poses without consuming simulation RNG.
    for (let i = 0; i < e.uid.length; i++) this.clock = (this.clock * 31 + e.uid.charCodeAt(i)) % 997;
    this.runCycle = this.clock / 997 * TAU;
    this.clock *= 0.021;
    this.wispClock = this.clock;
    this.burn = e.faction === 'ally' || e.assetId === 'enemy-wind-hound' ? 2 : e.assetId === GHOST ? 1 : 0;
  }

  recoil(dx: number, dz: number, element?: FloatingTextEvent['damageType']) {
    const length = Math.hypot(dx, dz);
    this.pushX = length > 0.001 ? dx / length : -Math.sin(this.yaw);
    this.pushZ = length > 0.001 ? dz / length : -Math.cos(this.yaw);
    this.hitRecoil = 0.18;
    if (element) this.burn = element === 'ice' || element === 'water' ? 1 :
      element === 'lightning' || element === 'dark' || element === 'arcane' ? 2 : 0;
  }

  advance(e: Entity, tick: number, dt: number, reduced: boolean, casting?: number, blink = false, interpolation = 1) {
    const prev = this.e;
    const interp = clamp(interpolation, 0, 1);
    const elapsed = tick - this.tick;
    const delta = Math.hypot(e.x - this.currX, e.z - this.currZ);
    const jumped = blink || (elapsed > 0 && (delta > 2.5 || e.moveReason === 'teleport'
      || e.moveReason === 'spawn' || e.moveReason === 'blink'));
    if (elapsed > 0 || jumped) {
      // Older snapshots describe ordinary travel through their move animation.
      this.segmentReason = jumped ? 'teleport' : e.moveReason ?? (e.animState === 'move' ? 'walk' : undefined);
      this.velocity = this.segmentReason === 'walk' ? Math.min(16, delta * 60 / Math.max(1, elapsed)) : 0;
      this.prevX = jumped ? e.x : this.currX;
      this.prevZ = jumped ? e.z : this.currZ;
      this.prevYaw = jumped ? e.yaw : this.currYaw;
      this.currX = e.x;
      this.currZ = e.z;
      this.currYaw = e.yaw;
      this.tick = tick;
    }
    const baseX = lerp(this.prevX, this.currX, interp);
    const baseZ = lerp(this.prevZ, this.currZ, interp);
    const distance = Math.hypot(baseX - this.footX, baseZ - this.footZ);
    this.resetFeet = jumped || (this.segmentReason !== 'walk' && distance > 0);
    const dx = baseX - this.footX, dz = baseZ - this.footZ;
    this.footX = baseX;
    this.footZ = baseZ;
    if (distance > 1e-5 && this.segmentReason === 'walk' && !this.resetFeet) {
      this.travelX = dx / distance;
      this.travelZ = dz / distance;
    }

    const frozen = e.freezeTint > 0.5;
    this.hitstop = reduced ? 0 : Math.max(0, this.hitstop - dt);
    this.poseHeld = frozen || this.hitstop > 0;
    const beganAttack = e.animState === 'attack' && prev.animState !== 'attack';
    if (this.gait === Gait.Mage && (casting !== undefined || beganAttack)) {
      this.castYaw = casting ?? e.aimYaw ?? e.yaw;
      this.castStart = this.cast;
      this.castPulse = 0.280;
    }
    if (!this.poseHeld) this.attackHold = Math.max(0, this.attackHold - dt);
    if (this.gait !== Gait.Mage &&
      (beganAttack || (e.attackEventId !== undefined && e.attackEventId !== prev.attackEventId))) {
      this.attackHold = 10 / 60;
    }
    this.e = e;
    if (this.poseHeld) {
      this.pose.x += dx;
      this.pose.z += dz;
      this.footStrike = 0;
      this.staffFlash = this.landingFx = this.wispFx = false;
      return;
    }

    const targetYaw = wrap(this.prevYaw + wrap(this.currYaw - this.prevYaw) * interp);
    const oldYaw = this.yaw;
    const maxTurn = Math.abs(wrap(targetYaw - oldYaw)) > Math.PI / 3 ? 540 : 420;
    this.yaw = stepYaw(oldYaw, targetYaw, maxTurn, dt,
      this.gait === Gait.Pet ? LOCOMOTION_DAMPING.pet : LOCOMOTION_DAMPING.hips);
    this.turnRate = damp(this.turnRate, dt > 0 ? wrap(this.yaw - oldYaw) / dt : 0, LOCOMOTION_DAMPING.velocity, dt);
    const aim = e.aimYaw ?? e.yaw;
    this.chestAim = stepYaw(this.chestAim, clamp(wrap(aim - this.yaw), -28 * RAD, 28 * RAD), maxTurn, dt, LOCOMOTION_DAMPING.chest);
    this.headAim = stepYaw(this.headAim, clamp(wrap(aim - this.yaw), -18 * RAD, 18 * RAD), maxTurn, dt, LOCOMOTION_DAMPING.head);
    this.speedXZ = damp(this.speedXZ, this.velocity, LOCOMOTION_DAMPING.velocity, dt);
    // Idle sway and material pulses are optional. Strides and casts below use
    // distance and simulation time independently, including in reduced motion.
    if (!reduced) this.clock += dt;
    const weight = saturate(this.speedXZ / (this.gait === Gait.Mage ? 5.4 : 1.05));
    this.run = damp(this.run, weight, this.velocity > 0 ? LOCOMOTION_DAMPING.start : LOCOMOTION_DAMPING.stop, dt);
    this.dt = dt;
    const strikePhase = this.gait === Gait.March ? Math.PI / 2 : 0;
    const oldStep = Math.floor((this.runCycle + strikePhase) / Math.PI);
    const oldCycle = this.runCycle / TAU;
    if (!this.resetFeet && dt > 0)
      this.runCycle = TAU * advanceWalkPhase(oldCycle, distance, this.walkStride, this.segmentReason);
    this.lastCycle = this.runCycle / TAU;
    const step = Math.floor((this.runCycle + strikePhase) / Math.PI);
    this.footStrike = step === oldStep || this.run < 0.15 ? 0 : step % 2 ? -1 : 1;
    this.landingFx = !reduced && !frozen && this.gait === Gait.Leap && this.run > 0.2
      && oldCycle < 0.88 && (this.lastCycle >= 0.88 || this.lastCycle < oldCycle);
    const oldWisp = Math.floor(this.wispClock * 6);
    this.wispClock += reduced || frozen ? 0 : dt;
    this.wispFx = !reduced && !frozen && this.gait === Gait.Spirit && this.run > 0.15 && Math.floor(this.wispClock * 6) !== oldWisp;
    this.staffFlash = !reduced && e.kind === 'player' && this.castPulse >= 0.165 && this.castPulse - dt < 0.165;
    this.castPulse = Math.max(0, this.castPulse - dt);
    this.hitRecoil = reduced ? 0 : Math.max(0, this.hitRecoil - dt);
    if (!reduced && e.hitFlash > prev.hitFlash && this.hitRecoil < 0.12) this.recoil(0, 0);
    this.spawnProgress = reduced ? 1 : Math.min(1, this.spawnProgress + dt / 0.30);
    this.e = e;
    this.animate(reduced, baseX, baseZ, dt);
  }

  /** Keep interpolated world coordinates and yaw in sync while culled off-screen without running gait trig. */
  advanceOffscreen(e: Entity, tick: number, dt: number, interpolation = 1) {
    const interp = clamp(interpolation, 0, 1);
    const elapsed = tick - this.tick;
    const delta = Math.hypot(e.x - this.currX, e.z - this.currZ);
    const jumped = elapsed > 0 && (delta > 2.5 || e.moveReason === 'teleport'
      || e.moveReason === 'spawn' || e.moveReason === 'blink');
    if (elapsed > 0 || jumped) {
      this.segmentReason = jumped ? 'teleport' : e.moveReason ?? (e.animState === 'move' ? 'walk' : undefined);
      this.velocity = this.segmentReason === 'walk' ? Math.min(16, delta * 60 / Math.max(1, elapsed)) : 0;
      this.prevX = jumped ? e.x : this.currX;
      this.prevZ = jumped ? e.z : this.currZ;
      this.prevYaw = jumped ? e.yaw : this.currYaw;
      this.currX = e.x;
      this.currZ = e.z;
      this.currYaw = e.yaw;
      this.tick = tick;
    }
    const baseX = lerp(this.prevX, this.currX, interp);
    const baseZ = lerp(this.prevZ, this.currZ, interp);
    this.footX = baseX;
    this.footZ = baseZ;
    this.yaw = wrap(this.prevYaw + wrap(this.currYaw - this.prevYaw) * interp);
    this.clock += dt;
    this.spawnProgress = Math.min(1, this.spawnProgress + dt / 0.30);
    this.pose.x = baseX;
    this.pose.y = 0;
    this.pose.z = baseZ;
    this.pose.yaw = this.yaw;
    this.pose.pitch = this.pose.roll = 0;
    this.pose.sx = this.pose.sy = 1;
    this.footStrike = 0;
    this.staffFlash = this.landingFx = this.wispFx = false;
    this.e = e;
  }

  private animate(reduced: boolean, baseX: number, baseZ: number, dt: number) {
    const { e, pose: p, run, runCycle: phase, clock } = this;
    const h = heightOf(e);
    const sinYaw = Math.sin(this.yaw), cosYaw = Math.cos(this.yaw);
    const bank = clamp(this.turnRate * 0.012, -4 * RAD, 4 * RAD);
    const windup = e.animState === 'windup' ? smooth(saturate(e.animPhase)) : 0;
    const age = 0.280 - this.castPulse;
    this.cast = age < 0.055
      ? lerp(this.castStart, -0.22, quinticSwing(age / 0.055))
      : age < 0.115 ? lerp(-0.22, 1, quinticSwing((age - 0.055) / 0.060))
      : age < 0.150 ? 1 : 1 - quinticSwing(saturate((age - 0.150) / 0.130));
    const target = windup > 0 ? -windup : this.attackHold > 0 ? 1 : 0;
    this.windupGlow = windup;
    // Slew at a fixed rate so a full windup-to-strike reversal spans 100 ms.
    if (e.kind === 'minion' && e.attackEventId !== undefined && this.attackHold > 0 && this.actionPulse >= 0) {
      this.actionPulse = 1;
    } else {
      this.actionPulse += clamp(target - this.actionPulse, -20 * dt, 20 * dt);
    }
    const thrust = this.actionPulse;
    const stride = Math.sin(phase), arc = Math.abs(stride);
    const rightX = Math.cos(this.yaw), rightZ = -Math.sin(this.yaw);
    this.tailWave = 0;
    p.x = baseX; p.y = 0; p.z = baseZ;
    p.yaw = this.yaw;
    p.pitch = p.roll = 0;
    p.sx = p.sy = 1;
    if (this.gait === Gait.Turret) {
      p.yaw = this.spawnYaw;
      this.tailWave = wrap(this.yaw + this.chestAim - p.yaw);
    }
    let lunge = 0;
    let sway = 0;
    switch (this.gait) {
      case Gait.Mage: {
        const stance = Math.min(0.499, mageStance(this.speedXZ));
        const cycle = phase / TAU;
        const flight = fract(cycle * 2);
        const u = saturate((flight - 2 * stance) / (1 - 2 * stance));
        const idleBreath = 0.5 + 0.5 * Math.sin(TAU * 0.42 * clock);
        p.y = lerp(0.055, 0.095, run) * run * swingLift(u) + 0.014 * idleBreath * (1 - run);
        p.pitch = clamp(
          0.16 * run + 0.032 * Math.cos(phase * 2) * run + 0.095 * Math.max(0, this.cast) - 0.045 * Math.max(0, -this.cast),
          -0.10, 0.28,
        );
        p.roll = clamp(-bank * 1.45 * run + 0.075 * stride * run, -0.14, 0.14);
        break;
      }
      case Gait.Pet:
        p.y = 0.058 * stride * stride * run + 0.012 * (0.5 + 0.5 * Math.sin(clock * 2.8)) * (1 - run);
        p.pitch = 0.14 * Math.cos(phase) * run + 0.065 * run;
        p.roll = clamp(0.08 * stride * run - bank * 1.2 * run, -0.14, 0.14);
        break;
      case Gait.Leap: {
        const cycle = phase / TAU;
        const leap = swingLift(saturate((cycle - 0.34) / 0.54));
        const coil = swingLift(saturate(cycle / 0.34)) + swingLift(saturate((cycle - 0.88) / 0.12));
        p.y = Math.min(0.52, h * 0.52) * leap * run + 0.016 * Math.abs(Math.sin(clock * 3.2)) * (1 - run);
        p.sy = clamp(1 + (0.24 * leap - 0.24 * coil) * run + 0.12 * thrust, 0.74, 1.24);
        p.sx = 1 / Math.sqrt(p.sy);
        p.pitch = 0.14 * run * (leap - 0.35) + 0.16 * thrust;
        lunge = 0.09 * thrust;
        break;
      }
      case Gait.Sprint:
      case Gait.Trot: {
        const fast = this.gait === Gait.Sprint;
        p.pitch = clamp((fast ? 0.14 : 0.10) * run + (fast ? 0.12 : 0.09) * Math.cos(phase) * run + 0.13 * thrust, -0.20, 0.24);
        p.roll = clamp((fast ? 0.12 : 0.10) * stride * run - bank * 1.3, -0.15, 0.15);
        p.y = (fast ? 0.22 : 0.18) * arc * arc * run;
        sway = 0.042 * stride * h * run;
        lunge = 0.10 * thrust;
        break;
      }
      case Gait.Turret: break;
      case Gait.Spirit:
        p.y = 0.45 + 0.32 * Math.sin(clock * 3.6);
        p.roll = -bank * 1.8 + 0.18 * Math.sin(clock * 3.2);
        p.pitch = 0.38 * run - 0.44 * windup + 0.46 * thrust;
        sway = 0.26 * Math.sin(clock * 3.8) * run;
        lunge = -0.14 * windup + 0.36 * thrust;
        this.tailWave = 1;
        break;
      case Gait.March: {
        p.roll = 0.12 * stride * run;
        p.pitch = 0.06 * run + 0.11 * thrust;
        p.y = 0.11 * run * (1 - arc * arc);
        sway = 0.06 * stride * h * run;
        lunge = 0.11 * thrust;
        if (e.kind === 'boss') switch (e.assetId) {
          case GOLEM: p.y = 0.11 * run * Math.pow(arc, 4); break;
          case 'enemy-7_hydra': p.roll = 0.062 * Math.sin(clock * 2.4); break;
          case 'enemy-8_omega': p.y = 0.045 + 0.024 * Math.sin(clock * 5); p.roll *= 0.35; break;
          case 'enemy-9_twin_dragon': p.pitch += 0.06 * Math.sin(clock * 3.3); p.y = 0.04 * (1 + Math.sin(clock * 3.3)); break;
        }
        break;
      }
      case Gait.Satellite:
        p.x += 0.20 * Math.sin(clock * 2.7);
        p.z += 0.20 * Math.cos(clock * 2.7);
        p.y = 0.30 + 0.24 * Math.sin(clock * 4.2);
        p.roll = 0.22 * Math.sin(clock * 3);
        p.pitch = -0.32 * windup + 0.42 * thrust;
        break;
    }
    const u = this.hitRecoil / 0.18;
    const kick = reduced ? 0 : swingLift(u);
    this.recoilPitch = (this.pushX * sinYaw + this.pushZ * cosYaw) * kick * 0.025;
    this.recoilRoll = -(this.pushX * cosYaw - this.pushZ * sinYaw) * kick * 0.025;
    if (this.gait !== Gait.Mage && this.gait !== Gait.Pet && this.gait !== Gait.Turret) {
      p.pitch += this.recoilPitch;
      p.roll += this.recoilRoll;
      const cap = this.gait === Gait.March ? 0.13 : 0.16;
      p.roll = clamp(p.roll, -cap, cap);
      if (this.gait === Gait.Sprint || this.gait === Gait.Trot) p.pitch = clamp(p.pitch, -0.22, 0.24);
      const x = sinYaw * lunge + rightX * sway + this.pushX * kick * 0.065;
      const z = cosYaw * lunge + rightZ * sway + this.pushZ * kick * 0.065;
      const ratio = Math.max(1, Math.hypot(x, z) / 0.18);
      p.x += x / ratio;
      p.z += z / ratio;
    }
    const rise = 1 - smooth(this.spawnProgress);
    p.y -= rise * (p.y + 0.88 * h);
    p.sy *= 1 + 0.12 * Math.sin(this.spawnProgress * Math.PI);
  }
}

// Sample upper-hemisphere linear support directions once per prototype to build a <=36-vertex
// lower convex support hull, reducing per-frame contactOffset() CPU work by ~90x with <0.5mm error.
const HULL_DIRS: readonly [number, number, number][] = (() => {
  const dirs: [number, number, number][] = [[0, 1, 0]];
  for (const deg of [80, 65, 48, 32, 18, 5]) {
    const elev = deg * RAD;
    const dy = Math.sin(elev);
    const r = Math.cos(elev);
    for (let k = 0; k < 8; k++) {
      const az = k * Math.PI / 4;
      dirs.push([r * Math.cos(az), dy, r * Math.sin(az)]);
    }
  }
  return dirs;
})();

function buildSupportHull(vertices: ArrayLike<number>, maxVertices = 36): Float32Array {
  const count = Math.floor(vertices.length / 3);
  if (count <= maxVertices) {
    return vertices instanceof Float32Array ? vertices : Float32Array.from(vertices);
  }
  const picked = new Set<number>();
  for (let d = 0; d < HULL_DIRS.length && picked.size < maxVertices; d++) {
    const [dx, dy, dz] = HULL_DIRS[d];
    let best = 0;
    let bestDot = Infinity;
    for (let i = 0; i < vertices.length; i += 3) {
      const dot = vertices[i] * dx + vertices[i + 1] * dy + vertices[i + 2] * dz;
      if (dot < bestDot) {
        bestDot = dot;
        best = i;
      }
    }
    picked.add(best);
  }
  const out = new Float32Array(picked.size * 3);
  let w = 0;
  for (const offset of picked) {
    out[w++] = vertices[offset];
    out[w++] = vertices[offset + 1];
    out[w++] = vertices[offset + 2];
  }
  return out;
}

// Ground the rotated model before adding the explicit airborne height. Normalized
// support hull vertices are shared, preserving the real contact point on uneven models.
function contactOffset(vertices: ArrayLike<number>, p: Pose, h: number) {
  if (p.pitch === 0 && p.roll === 0) return 0;
  const c = Math.cos(p.pitch);
  const a = c * Math.sin(p.roll) * p.sx;
  const b = c * Math.cos(p.roll) * p.sy;
  const d = -Math.sin(p.pitch) * p.sx;
  let bottom = Infinity;
  for (let i = 0; i < vertices.length; i += 3) {
    bottom = Math.min(bottom, vertices[i] * a + vertices[i + 1] * b + vertices[i + 2] * d);
  }
  return -bottom * h;
}

function heightOf(e: Entity): number {
  if (e.kind === 'player') return 1.85;
  if (e.kind === 'pet') return 0.9;
  if (e.kind === 'colossus') return 3.6;
  if (e.kind === 'boss' && e.assetId === GOLEM) return 4.25;
  return e.height;
}

function inBounds(x: number, z: number, pad: number, bounds?: Readonly<GroundCullBounds>): boolean {
  if (!bounds) return true;
  return x >= bounds.minX - pad && x <= bounds.maxX + pad && z >= bounds.minZ - pad && z <= bounds.maxZ + pad;
}

function measure(root: THREE.Object3D) {
  root.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(root, true);
  const height = bounds.max.y - bounds.min.y;
  if (!(height > 0 && Number.isFinite(height))) throw new Error('模型高度无效，请重试');
  return { foot: bounds.min.y, height };
}

// Per-batch or per-actor uniforms live for the entire model lifetime.
function surface(source: THREE.Material, asset: V2Asset, playerFoot: THREE.Vector3, state?: THREE.Vector4, bodyHeight = 1,
  motion?: THREE.Vector4, poseAnim?: THREE.Vector4, bodyFoot = 0) {
  if (!(source instanceof THREE.MeshStandardMaterial)) throw new Error('角色材质无效，请重试');
  const mat = source.clone();
  const hero = state?.w === 1.5;
  const friendly = (state?.w ?? 0) >= 1;
  const minRough = friendly ? 0.22 : 0.30;
  mat.flatShading = false;
  mat.metalness = asset.pbr?.metallicFactor ?? (source.metalness < 1 ? source.metalness : 0.02);
  mat.roughness = THREE.MathUtils.clamp(asset.pbr?.roughnessFactor ?? source.roughness ?? 0.72, minRough, 1);
  mat.envMapIntensity = hero ? 1.28 : friendly ? 1.18 : 1.05;
  mat.customProgramCacheKey = () => state ? 'ds_actor_pose_v8' : 'ds_enemy_instances_v8';
  mat.onBeforeCompile = shader => {
    shader.uniforms.uPlayerFoot = { value: playerFoot };
    shader.uniforms.uMinRough = { value: minRough };
    // Three uses scene.environmentIntensity in place of the material gain for a shared probe.
    shader.uniforms.uActorEnvScale = { value: mat.envMap ? 1 : mat.envMapIntensity };
    if (state) {
      shader.uniforms.uActor = { value: state };
      shader.uniforms.uMotion = { value: motion };
      shader.uniforms.uPoseAnim = { value: poseAnim };
      shader.uniforms.uBodyHeight = { value: bodyHeight };
      shader.uniforms.uBodyFoot = { value: bodyFoot };
    }
    const input = state ? 'uniform vec4 uActor, uMotion, uPoseAnim; uniform float uBodyHeight, uBodyFoot;\n' : `
      attribute float yaw, animPhase, hitFlash, freezeTint, ditherFade;
      attribute vec3 gait;
      attribute vec4 poseAnim;
    `;
    const pose = state ? `
      vActor = uActor;
      vBody = vec3(position.x / uBodyHeight, (position.y - uBodyFoot) / uBodyHeight, position.z / uBodyHeight);
      vDeath = uMotion.zw;
      vClock = uMotion.x;
      vWindup = max(0.0, -uPoseAnim.w);
      if (uPoseAnim.z >= 0.0) {
        float h = clamp(vBody.y, 0.0, 1.0);
        float pCycle = uPoseAnim.x;
        float pRun = uPoseAnim.y;
        float pGait = uPoseAnim.z;
        float pAct = uPoseAnim.w;
        float lr = clamp(-vBody.z * 2.2, -1.0, 1.0);
        float footMask = smoothstep(0.18, 0.28, h) * (1.0 - smoothstep(0.28, 0.48, h));
        float torsoMask = smoothstep(0.30, 0.92, h);
        if (pGait > 4.5 && pGait < 5.5) {
          float turn = uMotion.y * smoothstep(0.49, 0.67, h);
          float ct = cos(turn), st = sin(turn);
          transformed.xz = mat2(ct, -st, st, ct) * transformed.xz;
        } else if (pGait < 1.5 || pGait > 3.5) {
          transformed.x += sin(pCycle) * lr * pRun * (footMask * ${ENEMY_SHEAR.foot} + torsoMask * ${ENEMY_SHEAR.torso}) * uBodyHeight;
          transformed.y += max(0.0, cos(pCycle) * lr) * pRun * footMask * 0.035 * uBodyHeight;
          float twist = -${ENEMY_SHEAR.twist} * sin(pCycle) * pRun * torsoMask;
          float ct = cos(twist), st = sin(twist);
          vec2 xz = vec2(transformed.x * ct - transformed.z * st, transformed.x * st + transformed.z * ct);
          transformed.x = xz.x; transformed.z = xz.y;
          transformed.x += clamp(0.045 * pRun + 0.055 * pAct, -${ENEMY_SHEAR.lean}, ${ENEMY_SHEAR.lean}) * torsoMask * uBodyHeight;
          if (pGait > 6.5) {
            // Weight the broad wing silhouette while keeping the torso stable.
            float wing = smoothstep(.21,.56,abs(vBody.z)) * smoothstep(.35,.73,h);
            transformed.y += .022 * sin(uMotion.x * 3.3) * wing * uBodyHeight;
          } else if (pGait > 5.5) {
            float neck = smoothstep(.51,.86,h);
            transformed.z += .028 * sin(uMotion.x * 2.4 - 3.3 * h + lr) * neck * uBodyHeight;
          }
        } else if (pGait < 2.5) {
          float wob = 0.035 * sin(h * 10.0 - pCycle * 2.0) * pRun * smoothstep(0.18, 0.40, h);
          transformed.x += wob * uBodyHeight;
          transformed.z *= 1.0 + wob * 0.72;
          if (pAct < 0.0) transformed.y *= 1.0 + 0.05 * pAct * smoothstep(0.18, 0.40, h);
        } else {
          float wave = sin(uMotion.x * 6.8 + h * 8.5) * 0.65 + sin(uMotion.x * 11.8 - h * 5.0) * 0.35;
          transformed.z += wave * uMotion.y * uBodyHeight * 0.095 * (1.0 - smoothstep(0.0, 0.76, h));
        }
      }
    ` : `
      vActor = vec4(hitFlash, freezeTint, ditherFade, 0.0);
      vBody = position;
      vDeath = gait.yz;
      vClock = animPhase;
      vWindup = max(0.0, -poseAnim.w);
      float h = clamp(position.y, 0.0, 1.0);
      float pCycle = poseAnim.x;
      float pRun = poseAnim.y;
      float pGait = poseAnim.z;
      float pAct = poseAnim.w;
      float lr = clamp(position.x * 2.2, -1.0, 1.0);
      float footMask = smoothstep(0.18, 0.28, h) * (1.0 - smoothstep(0.28, 0.48, h));
      float torsoMask = smoothstep(0.30, 0.92, h);
      if (pGait < 1.5 || pGait > 3.5) {
        transformed.z += sin(pCycle) * lr * pRun * (footMask * ${ENEMY_SHEAR.foot} + torsoMask * ${ENEMY_SHEAR.torso});
        transformed.y += max(0.0, cos(pCycle) * lr) * pRun * footMask * 0.035;
        float twist = -${ENEMY_SHEAR.twist} * sin(pCycle) * pRun * torsoMask;
        float ct = cos(twist), st = sin(twist);
        vec2 xz = vec2(transformed.x * ct - transformed.z * st, transformed.x * st + transformed.z * ct);
        transformed.x = xz.x; transformed.z = xz.y;
        transformed.z += clamp(0.045 * pRun + 0.055 * pAct, -${ENEMY_SHEAR.lean}, ${ENEMY_SHEAR.lean}) * torsoMask;
      } else if (pGait < 2.5) {
        float wob = 0.035 * sin(h * 10.0 - pCycle * 2.0) * pRun * smoothstep(0.18, 0.40, h);
        transformed.z += wob;
        transformed.x *= 1.0 + wob * 0.72;
        if (pAct < 0.0) transformed.y *= 1.0 + 0.05 * pAct * smoothstep(0.18, 0.40, h);
      } else {
        float wave = sin(animPhase * 6.8 + h * 8.5 + yaw * 0.28) * 0.65 + sin(animPhase * 11.8 - h * 5.0) * 0.35;
        transformed.x += gait.x * wave * 0.095 * (1.0 - smoothstep(0.0, 0.76, h));
      }
    `;
    const varying = 'flat varying vec4 vActor; flat varying vec2 vDeath; flat varying float vClock; flat varying float vWindup; varying vec3 vBody;\n';
    shader.vertexShader = varying + 'uniform vec3 uPlayerFoot; varying vec3 vCover;\n' + input + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      ${pose}
    `).replace('#include <project_vertex>', `
      #include <project_vertex>
      vec3 focus = (viewMatrix * vec4(uPlayerFoot + vec3(0.0, 0.86, 0.0), 1.0)).xyz;
      vCover = vec3(mvPosition.xy - focus.xy * (mvPosition.z / focus.z), mvPosition.z - focus.z);
    `);
    shader.fragmentShader = varying + `
      uniform float uMinRough, uActorEnvScale;
      varying vec3 vCover;
      float ashHash(vec3 p) {
        p = fract(p * vec3(0.1031, 0.1030, 0.0973));
        p += dot(p, p.zyx + 33.33);
        return fract((p.x+p.y)*p.z);
      }
      float ashNoise(vec3 p) {
        vec3 i = floor(p), f = fract(p);
        f = f*f*(3.0-2.0*f);
        vec3 x = vec3(1,0,0), y = x.yxz, z = x.yzx;
        return mix(mix(mix(ashHash(i),ashHash(i+x),f.x),mix(ashHash(i+y),ashHash(i+x+y),f.x),f.y),
                   mix(mix(ashHash(i+z),ashHash(i+x+z),f.x),mix(ashHash(i+y+z),ashHash(i+x+y+z),f.x),f.y),f.z);
      }
      float ashFbm(vec3 p) {
        return 0.57*ashNoise(p) + 0.29*ashNoise(p*2.04+17.0) + 0.14*ashNoise(p*4.27-9.1);
      }
    ` + shader.fragmentShader
      .replace('#include <clipping_planes_fragment>', `
        #include <clipping_planes_fragment>
        float noise = fract(52.982 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711, 0.00584))));
        // Only cut through the foreground silhouette over the mage. Retain the
        // flanks, windup pose and depth of every unit outside this small window.
        vec2 cover = vCover.xy * vec2(1.65, 1.28);
        float cutaway = (1.0 - smoothstep(0.18, 1.0, dot(cover, cover))) * smoothstep(0.0, 0.55, vCover.z);
        if (vActor.w > 1.25 && vActor.w < 1.75) cutaway = 0.0;
        if (noise < max(vActor.z, 0.54 * cutaway)) discard;
        float burnEdge = 0.0;
        if (vDeath.x > 0.0) {
          float density = ashFbm(vBody * 6.8 - vec3(0.0, vDeath.x*1.5, 0.0));
          float frontier = 0.76*density + 0.24*vBody.y - smoothstep(0.10,1.0,vDeath.x);
          if (frontier < 0.0) discard;
          burnEdge = (1.0-smoothstep(0.0,0.125,frontier)) * smoothstep(0.05,0.3,vDeath.x);
        }
      `)
      .replace('#include <metalnessmap_fragment>', `
        #include <metalnessmap_fragment>
        #if defined(USE_MAP) && !defined(USE_ROUGHNESSMAP)
          // The single painted atlas has no gloss mask. Read untinted linear
          // paint so elite and faction colors cannot turn cloth into metal.
          vec3 paint = sampledDiffuseColor.rgb;
          float gold = smoothstep(0.16, 0.32, paint.g - paint.b) * smoothstep(0.32, 0.44, paint.g)
                     * smoothstep(0.06, 0.20, paint.r - paint.g) * (1.0 - smoothstep(0.24, 0.38, paint.b));
          float gem = smoothstep(0.10, 0.25, paint.b - paint.r) * smoothstep(0.28, 0.54, paint.b);
          float armor = smoothstep(0.06, 0.24, metalnessFactor) * smoothstep(0.12, 0.55, max3(paint));
          roughnessFactor = mix(roughnessFactor, uMinRough, max(max(gold, gem), 0.55 * armor));
        #endif
        roughnessFactor = max(roughnessFactor, uMinRough);
        float freeze = clamp(vActor.y, 0.0, 1.0);
        if (freeze > 0.0) {
          // Tint the linear, textured albedo before the BRDF. Keep dark eyes and creases dark.
          vec3 albedo = diffuseColor.rgb;
          float luma = dot(albedo, vec3(0.2126, 0.7152, 0.0722));
          albedo = mix(albedo, vec3(luma), freeze * 0.72);
          vec3 glacier = vec3(0.56, 0.84, 1.0) * (1.34 * luma);
          diffuseColor.rgb = mix(albedo, glacier, freeze * 0.90);
          roughnessFactor = mix(roughnessFactor, 0.26, freeze);
        }
      `)
      .replace('#include <lights_fragment_maps>', `
        #include <lights_fragment_maps>
        #ifdef USE_ENVMAP
          iblIrradiance *= uActorEnvScale;
          radiance *= uActorEnvScale;
        #endif
      `)
      .replace('#include <opaque_fragment>', `
        vec3 viewDir = normalize(vViewPosition);
        float ndv = clamp(abs(dot(normal, viewDir)), 0.0, 1.0);
        float rimTight = pow(1.0 - ndv, 2.5);
        float upBias = 0.38 + 0.62 * clamp(normal.y, 0.0, 1.0);
        bool hero = vActor.w == 1.5;
        bool friendly = vActor.w >= 1.0;
        vec3 keyDir = vec3(-0.48, 0.64, 0.60);
        float keyDot = dot(normal, keyDir);
        float wrap = max(0.0, 0.5 + 0.5 * keyDot);
        vec3 bounce = mix(vec3(0.62, 0.42, 0.80), vec3(1.0, 0.58, 0.40), wrap);
        outgoingLight += bounce * (material.diffuseColor + 0.025) * (0.08 + 0.15 * wrap) * (1.0 - max(0.0, keyDot));

        // View-space left stays warm as the actor turns. Keep the strongest edge on the mage.
        vec3 rimColor = mix(vec3(1.0, 0.72, 0.38), vec3(0.42, 0.78, 1.0), smoothstep(-0.48, 0.48, normal.x));
        float rimGain = hero ? 0.44 : friendly ? 0.31 : 0.24;
        outgoingLight += rimColor * rimGain * rimTight * upBias;
        float contact = 1.0 - smoothstep(0.0, 0.08, vBody.y);
        outgoingLight -= contact * (0.23 * totalDiffuse + 0.09 * totalSpecular);
        if (vActor.w > 1.75 && vActor.w < 2.25) {
          float luma = dot(outgoingLight, vec3(0.213, 0.715, 0.072));
          outgoingLight = mix(outgoingLight, vec3(1.0, 0.95, 0.85) * (0.04 + 1.15 * luma), 0.78);
        }
        if (freeze > 0.0) {
          float frost = pow(1.0 - ndv, 2.0);
          // Catch the light on individual triangles while retaining smooth facial shading.
          vec3 facet = normalize(cross(dFdx(vViewPosition), dFdy(vViewPosition)));
          vec3 highlight = keyDir;
          #if NUM_DIR_LIGHTS > 0
            highlight = directionalLights[0].direction;
          #endif
          float glint = pow(max(0.0, dot(facet, normalize(viewDir + highlight))), 96.0);
          // Deepen occluded areas so the translucent crystal doesn't flatten the face.
          float lit = smoothstep(0.06, 0.65, dot(outgoingLight, vec3(0.2126, 0.7152, 0.0722)));
          vec3 ice = outgoingLight * mix(vec3(0.025, 0.10, 0.32), vec3(0.52, 1.26, 1.55), lit);
          ice += vec3(0.04, 0.54, 0.98) * (0.004 + 0.61 * frost);
          ice += vec3(0.65, 0.94, 1.0) * (0.92 * glint + 0.52 * frost * frost);
          outgoingLight = mix(outgoingLight, ice, freeze);
        }
        if (vActor.x > 0.0) {
          // Preserve the shaded side and albedo. A narrow bevel catches the
          // impact instead of lifting the black point across the entire model.
          float facing = max(0.0, dot(normal, vec3(-0.36, 0.72, 0.59)));
          float seam = abs(vBody.y - 0.54 - (vBody.x + vBody.z) * 0.34);
          float glint = (1.0 - smoothstep(0.008, 0.055, seam)) * (0.36 + 0.64 * facing);
          vec3 glintColor = mix(vec3(1.0, 0.56, 0.27), vec3(0.35, 0.84, 1.0), vActor.y);
          outgoingLight *= 1.0 + vActor.x * (0.08 + 0.34 * facing);
          outgoingLight += glintColor * vActor.x * (0.34 * glint + 0.21 * rimTight * upBias);
        }
        if (vActor.w == 0.5) {
          float partPulse = 0.46 + 0.14 * sin(vClock * 4.5);
          outgoingLight += vec3(0.48, 0.28, 0.10) * rimTight * upBias * partPulse;
        }
        if (vWindup > 0.05 && vActor.w < 0.75) {
          float pulse = 0.72 + 0.28 * sin(vClock * 18.0);
          outgoingLight += vec3(1.15, 0.14, 0.06) * rimTight * vWindup * pulse;
        }
        // Retain the cool faction edge through hit and freeze overlays.
        if (friendly && !hero) {
          outgoingLight += vec3(0.10, 0.62, 1.0) * (0.006 + rimTight * 0.18);
        }
        if (vActor.w >= 2.75) {
          vec2 glyph = vec2(abs(vBody.z), vBody.y);
          float chest = abs(glyph.x + abs(glyph.y - 0.57) * 0.62 - 0.097);
          float shoulder = abs(abs(glyph.x - 0.213) + abs(glyph.y - 0.68) - 0.068);
          float cut = 1.0 - smoothstep(0.007, 0.017, min(chest, shoulder));
          outgoingLight += cut * mix(vec3(0.14, 0.80, 1.25), vec3(1.25, 0.80, 0.26), step(chest, shoulder));
        }
        if (vDeath.x > 0.0) {
          vec3 coal = vDeath.y < 0.5 ? vec3(2.4, 0.38, 0.04)
                    : vDeath.y < 1.5 ? vec3(0.22, 1.25, 2.2) : vec3(0.95, 0.34, 2.2);
          outgoingLight *= 1.0 - smoothstep(0.14, 0.88, vDeath.x) * 0.86;
          outgoingLight += burnEdge * coal + 0.45 * pow(burnEdge, 4.0);
        }
        #include <opaque_fragment>
      `);
  };
  return mat;
}

/** One draw per regular assetId, packed densely with visible instances each frame. */
class EnemyBatch {
  readonly mesh: THREE.InstancedMesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  private readonly fields: Record<string, THREE.InstancedBufferAttribute> = {};
  private readonly buffers: THREE.InstancedBufferAttribute[];
  private readonly supportHull: Float32Array;

  constructor(source: THREE.Group, readonly id: string, asset: V2Asset, playerFoot: THREE.Vector3) {
    const { foot, height } = measure(source);
    const parts: THREE.Mesh[] = [];
    source.traverse(node => { if (node instanceof THREE.Mesh) parts.push(node); });
    const part = parts[0];
    if (parts.length !== 1 || Array.isArray(part.material)) throw new Error('敌群模型批次无效，请重试');
    const material = surface(part.material, asset, playerFoot);
    // The batch owns its attribute storage. The prototype may also be a summon.
    const geometry = part.geometry.clone().applyMatrix4(part.matrixWorld);
    geometry.rotateY(STATIC_FORWARD).translate(0, -foot, 0).scale(1 / height, 1 / height, 1 / height);
    this.supportHull = buildSupportHull(geometry.attributes.position.array);
    for (const key of ['yaw', 'animPhase', 'hitFlash', 'freezeTint', 'ditherFade', 'gait', 'poseAnim']) {
      const size = key === 'poseAnim' ? 4 : key === 'gait' ? 3 : 1;
      const attr = new THREE.InstancedBufferAttribute(new Float32Array(ENEMIES * size), size);
      this.fields[key] = attr;
      geometry.setAttribute(key, attr);
    }
    this.mesh = new THREE.InstancedMesh(geometry, material, ENEMIES);
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = true;
    this.mesh.name = 'crowd/' + id;
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(3 * ENEMIES), 3);
    this.buffers = [this.mesh.instanceMatrix, this.mesh.instanceColor, ...Object.values(this.fields)];
    for (const buffer of this.buffers) {
      buffer.setUsage(THREE.DynamicDrawUsage);
      reserveUpload(buffer);
    }
  }

  beginFrame() {
    this.mesh.count = 0;
  }

  clear() {
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  push(motion: Motion, reduced: boolean) {
    const i = this.mesh.count;
    if (i >= ENEMIES) return;
    const { e, pose: p } = motion;
    const h = heightOf(e);
    const floor = contactOffset(this.supportHull, p, h);
    transform.makeRotationFromEuler(angles.set(p.pitch, p.yaw, p.roll, 'YXZ')).scale(scale.set(h * p.sx, h * p.sy, h * p.sx));
    transform.setPosition(p.x, floor + p.y, p.z);
    this.mesh.setMatrixAt(i, transform);
    const tint = e.isElite && e.eliteTint !== null ? scratchColor.setHex(e.eliteTint).lerp(WHITE, 0.24) : WHITE;
    this.mesh.setColorAt(i, tint);
    const f = this.fields;
    f.yaw.setX(i, p.yaw);
    f.animPhase.setX(i, motion.clock);
    f.hitFlash.setX(i, reduced ? 0.2 * e.hitFlash : motion.death > 0 ? 0 : e.hitFlash);
    f.freezeTint.setX(i, e.freezeTint);
    f.ditherFade.setX(i, e.ditherFade);
    f.gait.setXYZ(i, motion.tailWave, motion.death, motion.burn);
    f.poseAnim.setXYZW(i, motion.runCycle, motion.run, motion.gaitCode, motion.actionPulse);
    this.mesh.count = i + 1;
  }

  flush() {
    const count = this.mesh.count;
    this.mesh.visible = count > 0;
    if (!count) return;
    for (const buffer of this.buffers) upload(buffer, count);
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.mesh.dispose();
  }
}

// Shared by all instances of a static boss, summon or part. The source remains immutable.
const supportCache = new WeakMap<THREE.Group, Float32Array>();
function supportVertices(model: THREE.Group, foot: number, height: number) {
  const existing = supportCache.get(model);
  if (existing) return existing;
  model.updateMatrixWorld(true);
  const data: number[] = [];
  model.traverse(node => {
    if (!(node instanceof THREE.Mesh)) return;
    for (let i = 0; i < node.geometry.attributes.position.count; i++) {
      node.getVertexPosition(i, point).applyMatrix4(node.matrixWorld);
      // Convert the original +X orientation to the simulation's +Z.
      data.push(-point.z / height, (point.y - foot) / height, point.x / height);
    }
  });
  const buffer = buildSupportHull(data);
  supportCache.set(model, buffer);
  return buffer;
}

type Joint = {
  bone: THREE.Bone; bind: THREE.Quaternion; position: THREE.Vector3; scale: THREE.Vector3;
  worldBind: THREE.Quaternion; rest: THREE.Vector3;
  ax: THREE.Vector3; ay: THREE.Vector3; az: THREE.Vector3;
};

type SkinVertex = { mesh: THREE.SkinnedMesh; index: number; y: number };
type BindSample = SkinVertex & { x: number; z: number };

const EXTREME_DIRS: readonly [number, number, number][] = [
  [0, 1, 0], [0, -1, 0],
  [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
  [0.6, 1, 0], [-0.6, 1, 0], [0, 1, 0.6], [0, 1, -0.6],
  [0.707, 0, 0.707], [-0.707, 0, -0.707], [0.707, 0, -0.707], [-0.707, 0, 0.707],
];

/** Prune per-bone skinned clearance clusters down to extreme boundary vertices once at construction. */
function pruneExtremeVertices(list: BindSample[], maxCount = 8): SkinVertex[] {
  if (list.length <= maxCount) return list;
  const picked = new Set<number>();
  for (let d = 0; d < EXTREME_DIRS.length && picked.size < maxCount; d++) {
    const [dx, dy, dz] = EXTREME_DIRS[d];
    let best = 0;
    let bestDot = Infinity;
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      const dot = v.x * dx + v.y * dy + v.z * dz;
      if (dot < bestDot) {
        bestDot = dot;
        best = i;
      }
    }
    picked.add(best);
  }
  const out: SkinVertex[] = [];
  for (const idx of picked) out.push(list[idx]);
  return out;
}
type FootChain = {
  upper: Joint; lower: Joint; end: Joint;
  side: number; offset: number; pole: THREE.Vector3;
  sole: SkinVertex[];
  anchor: THREE.Vector3; from: THREE.Vector3; to: THREE.Vector3;
  phase?: number;
  planted: boolean;
};

// Scratch storage is shared by the serial renderer.
const hip = new THREE.Vector3(), knee = new THREE.Vector3(), ankle = new THREE.Vector3();
const axis = new THREE.Vector3(), pole = new THREE.Vector3(), desiredKnee = new THREE.Vector3();
const target = new THREE.Vector3(), rest = new THREE.Vector3(), direction = new THREE.Vector3();
const rotation = new THREE.Quaternion(), parentRotation = new THREE.Quaternion();
const desiredRotation = new THREE.Quaternion(), yawRotation = new THREE.Quaternion();
const vertical = new THREE.Vector3(0, 1, 0);
const bendPlane = new THREE.Vector3();
const chainScratch = { reach: 0, along: 0, bend: 0 };
const wristRotation = new THREE.Quaternion();
const shoulderBase = new THREE.Quaternion();
const staffVector = new THREE.Vector3(), staffGoal = new THREE.Vector3();
const worldX = new THREE.Vector3(1, 0, 0);
const jointEuler = new THREE.Euler(0, 0, 0, 'YXZ');

function orientJoint(joint: Joint, world: THREE.Quaternion) {
  joint.bone.parent!.getWorldQuaternion(parentRotation).invert();
  joint.bone.quaternion.copy(parentRotation.multiply(world));
  joint.bone.updateWorldMatrix(false, true);
}

function aimSegment(joint: Joint, current: THREE.Vector3, desired: THREE.Vector3) {
  rotation.setFromUnitVectors(current.normalize(), desired.normalize());
  joint.bone.getWorldQuaternion(desiredRotation).premultiply(rotation);
  orientJoint(joint, desiredRotation);
}

function solveChain(upper: Joint, lower: Joint, end: Joint, goal: THREE.Vector3, bendPlane: THREE.Vector3) {
  const a = upper.bone.getWorldPosition(hip), b = lower.bone.getWorldPosition(knee), c = end.bone.getWorldPosition(ankle);
  const upperLength = a.distanceTo(b), lowerLength = b.distanceTo(c);
  if (Math.min(upperLength, lowerLength) < 1e-5) return;
  axis.subVectors(goal, a);
  const distance = axis.length();
  if (distance < 1e-5) axis.subVectors(c, a);
  axis.normalize();
  const { reach, along, bend } = solveTwoBone(distance, upperLength, lowerLength, chainScratch);
  pole.copy(bendPlane).addScaledVector(axis, -bendPlane.dot(axis));
  if (pole.lengthSq() < 1e-8) pole.crossVectors(axis, worldX);
  if (pole.lengthSq() < 1e-8) pole.crossVectors(axis, vertical);
  desiredKnee.copy(a).addScaledVector(axis, along).addScaledVector(pole.normalize(), bend);
  aimSegment(upper, direction.subVectors(b, a), point.subVectors(desiredKnee, a));
  c.copy(end.bone.getWorldPosition(ankle));
  b.copy(lower.bone.getWorldPosition(knee));
  aimSegment(lower, direction.subVectors(c, b), point.copy(a).addScaledVector(axis, reach).sub(b));
}

function minVertexHeight(vertices: SkinVertex[]) {
  let y = Infinity;
  for (const { mesh, index } of vertices)
    y = Math.min(y, mesh.getVertexPosition(index, point).applyMatrix4(mesh.matrixWorld).y);
  return y;
}

// The runtime mage and six pets carry bind poses but no animation clips.
class Actor {
  readonly root = new THREE.Group();
  private readonly body = new THREE.Group();
  private readonly state = new THREE.Vector4();
  private readonly animation = new THREE.Vector4();
  private readonly poseAnim = new THREE.Vector4(0, 0, -1, 0);
  private readonly materials: THREE.Material[] = [];
  private readonly bones: Joint[] = [];
  private readonly feet: FootChain[] = [];
  private readonly clearance: SkinVertex[] = [];
  private readonly staffVertices: SkinVertex[] = [];
  private head?: Joint;
  private staffArm?: [Joint, Joint, Joint];
  private posed = false;
  private tail = 0;
  readonly soles: { mesh: THREE.SkinnedMesh }[] = [];
  private readonly foot: number;
  private readonly height: number;
  private readonly support?: Float32Array;
  private staffTip?: { mesh: THREE.SkinnedMesh; index: number };
  private staffHand = 'Hand_L';
  readonly attackSocket = new THREE.Object3D();

  constructor(model: Model, asset: V2Asset, readonly kind: Entity['kind'], readonly id: string, playerFoot: THREE.Vector3) {
    const skin = kind === 'player' || kind === 'pet';
    const clone = skin ? cloneSkeleton(model.scene) : model.scene.clone(true);
    const measured = measure(clone);
    this.foot = measured.foot;
    this.height = measured.height;
    if (!skin) this.support = supportVertices(model.scene, this.foot, this.height);
    this.state.w = kind === 'colossus' ? 4 : kind === 'minion'
      ? (id === GUARD ? 3 : id === GHOST ? 2 : 1)
      : kind === 'player' ? 1.5 : kind === 'pet' ? 1 : kind === 'part' ? 0.5 : 0;
    const own = (source: THREE.Material) => {
      const material = surface(source, asset, playerFoot, this.state, this.height, this.animation, this.poseAnim, this.foot);
      if (this.state.w >= 3) material.color.multiply(new THREE.Color(0x86bfd8));
      this.materials.push(material);
      return material;
    };
    let tipHeight = -Infinity;
    const rootQuatInv = clone.getWorldQuaternion(new THREE.Quaternion()).invert();
    const bindVertices = new Map<string, BindSample[]>();
    const bindQuat = new THREE.Quaternion();
    clone.traverse(node => {
      if (node instanceof THREE.Bone) {
        node.getWorldQuaternion(bindQuat).premultiply(rootQuatInv).invert();
        this.bones.push({
          bone: node, bind: node.quaternion.clone(),
          worldBind: bindQuat.clone().invert(), rest: node.getWorldPosition(new THREE.Vector3()),
          position: node.position.clone(), scale: node.scale.clone(),
          ax: new THREE.Vector3(1, 0, 0).applyQuaternion(bindQuat),
          ay: new THREE.Vector3(0, 1, 0).applyQuaternion(bindQuat),
          az: new THREE.Vector3(0, 0, 1).applyQuaternion(bindQuat),
        });
      }
      if (!(node instanceof THREE.Mesh)) return;
      // Combat bakes scenery only on invalidation. Moving casters would leave
      // stale silhouettes there, so their contact shadows follow them in Marks.
      node.castShadow = false;
      node.receiveShadow = true;
      node.material = Array.isArray(node.material) ? node.material.map(own) : own(node.material);
      if (!(node instanceof THREE.SkinnedMesh)) return;
      const { position, skinIndex, skinWeight } = node.geometry.attributes;
      for (let i = 0; i < position.count; i++) {
        let dominant = 0;
        for (let j = 1; j < 4; j++)
          if (skinWeight.getComponent(i, j) > skinWeight.getComponent(i, dominant)) dominant = j;
        const bone = node.skeleton.bones[skinIndex.getComponent(i, dominant)].name;
        if (!/^(Foot_[LR]|Fore[LR]|Hind[LR]|Head|Hand_L)$/.test(bone)) continue;
        node.getVertexPosition(i, point).applyMatrix4(node.matrixWorld);
        const sample: BindSample = { mesh: node, index: i, x: point.x, y: point.y, z: point.z };
        let cluster = bindVertices.get(bone);
        if (!cluster) bindVertices.set(bone, cluster = []);
        cluster.push(sample);
        if (kind === 'player' && bone === 'Hand_L' && point.y > tipHeight) {
          this.staffTip = sample;
          tipHeight = point.y;
        }
      }
      this.soles.push({ mesh: node });
    });
    const find = (name: string) => this.bones.find(joint => joint.bone.name === name);
    this.head = find('Head');
    if (kind === 'player') {
      const headVertices = bindVertices.get('Head') ?? [];
      const headBottom = headVertices.reduce((bottom, v) => Math.min(bottom, v.y), Infinity);
      this.clearance.push(...pruneExtremeVertices(headVertices.filter(v => v.y <= headBottom + this.height * 0.08), 8));
      this.staffVertices.push(...pruneExtremeVertices(bindVertices.get(this.staffHand) ?? [], 12));
      const upper = find('UpperArm_L'), lower = find('ForeArm_L'), hand = find('Hand_L');
      if (upper && lower && hand) this.staffArm = [upper, lower, hand];
    }
    for (const end of this.bones) {
      const name = end.bone.name;
      if (!/^(Foot_[LR]|Fore[LR]|Hind[LR])$/.test(name)) continue;
      const lower = this.bones.find(joint => joint.bone === end.bone.parent);
      const upper = this.bones.find(joint => joint.bone === lower?.bone.parent);
      const vertices = bindVertices.get(name);
      if (!upper || !lower || !vertices?.length) continue;
      const bottom = vertices.reduce((y, v) => Math.min(y, v.y), Infinity);
      const side = Math.sign(end.rest.x);
      const chainAxis = new THREE.Vector3().subVectors(end.rest, upper.rest).normalize();
      const bend = new THREE.Vector3().subVectors(lower.rest, upper.rest);
      bend.addScaledVector(chainAxis, -bend.dot(chainAxis));
      if (bend.lengthSq() < 1e-8) bend.set(0, 0, 1);
      this.feet.push({
        upper, lower, end, side, pole: bend.normalize(),
        offset: kind === 'pet' ? trotOffset(side, name.startsWith('Hind')) : side < 0 ? 0 : Math.PI,
        sole: pruneExtremeVertices(vertices.filter(v => v.y <= bottom + this.height * 0.025), 8),
        anchor: new THREE.Vector3(), from: new THREE.Vector3(), to: new THREE.Vector3(), planted: false,
      });
    }
    this.attackSocket.name = kind + '/attack';
    this.body.add(clone);
    this.body.rotation.y = skin ? 0 : STATIC_FORWARD;
    this.root.add(this.body, this.attackSocket);
  }

  private mage(j: Joint, m: Motion) {
    const { bone, ax, ay, az } = j;
    const { run, runCycle, cast, clock } = m;
    const c = Math.cos(runCycle);
    const s = Math.sin(runCycle);
    const swing = c * run;
    const idleSway = Math.sin(clock * 1.55) * (1 - run);
    const staff = bone.name.endsWith('_L');
    switch (bone.name) {
      case 'Hips': {
        const stance = mageStance(m.speedXZ);
        let side = 0;
        for (const foot of this.feet) {
          if (fract((runCycle + foot.offset) / TAU) < stance) { side = foot.side; break; }
        }
        bone.position.addScaledVector(this.parentAxis(j, ax), 0.034 * side * run);
        bone.position.addScaledVector(this.parentAxis(j, ay), -(0.056 + 0.038 * run));
        bone.rotateOnAxis(ay, 9 * RAD * swing).rotateOnAxis(az, -5 * RAD * swing);
        break;
      }
      case 'Spine':
        bone.rotateOnAxis(ax, RAD * (8 * run + 4 * Math.max(0, cast)))
          .rotateOnAxis(ay, -8 * RAD * swing)
          .rotateOnAxis(az, 3.5 * RAD * swing);
        break;
      case 'Chest':
        bone.position.addScaledVector(this.parentAxis(j, ay), 0.012 * Math.sin(TAU * 0.38 * clock));
        bone.rotateOnAxis(ax, RAD * (6 * run + 10 * Math.max(0, cast) - 5 * Math.max(0, -cast)) + m.recoilPitch)
          .rotateOnAxis(az, m.recoilRoll + 2.2 * RAD * idleSway);
        bone.rotateOnAxis(ay, clamp(m.chestAim - 11 * RAD * swing + 12 * RAD * cast, -36 * RAD, 36 * RAD));
        break;
      case 'Shoulder_R': case 'Shoulder_L':
        bone.rotateOnAxis(az, RAD * (staff ? 6 + 3 * Math.max(0, cast) : -6));
        break;
      case 'UpperArm_L': case 'UpperArm_R':
        bone.rotateOnAxis(az, RAD * (staff ? 12 + 4 * s * run : -14 - 4 * run));
        bone.rotateOnAxis(ax, RAD * (staff
          ? -22 + 22 * swing - 18 * Math.max(0, cast) + 12 * Math.max(0, -cast) + 2.5 * idleSway
          : -6 - 38 * swing + 14 * Math.max(0, cast) - 3 * idleSway));
        break;
      case 'ForeArm_L': case 'ForeArm_R':
        bone.rotateOnAxis(ax, RAD * (staff
          ? -16 + 12 * swing - 14 * Math.max(0, cast)
          : -24 - 16 * swing - 10 * Math.max(0, cast)));
        break;
      case 'Hand_L': case 'Hand_R':
        bone.rotateOnAxis(ax, RAD * (staff ? 8 * swing + 10 * Math.max(0, cast) : -9 * swing));
        break;
    }
  }

  private parentAxis(j: Joint, local: THREE.Vector3) {
    return direction.copy(local).applyQuaternion(j.bind);
  }

  private pet(j: Joint, m: Motion) {
    const { bone, ax, ay, az } = j;
    const wave = Math.sin(m.runCycle) * m.run;
    const idleTilt = Math.sin(m.clock * 1.9) * (1 - m.run);
    switch (bone.name) {
      case 'Body':
        bone.position.addScaledVector(this.parentAxis(j, ay), -0.045 * m.run);
        bone.rotateOnAxis(ay, 0.28 * wave).rotateOnAxis(ax, 0.025 + m.recoilPitch).rotateOnAxis(az, m.recoilRoll);
        break;
      case 'Chest': bone.rotateOnAxis(ay, -0.22 * wave); break;
      case 'Head': bone.rotateOnAxis(ay, 0.18 * Math.sin(m.runCycle + 0.6) * m.run + 0.10 * idleTilt); break;
      case 'Tail': bone.rotateOnAxis(ay, 0.58 * Math.sin(this.tail)); break;
      case 'TailTip': bone.rotateOnAxis(ay, 0.68 * Math.sin(this.tail - 1.1)); break;
    }
  }

  private plant(f: FootChain, m: Motion, factor: number, fx?: ActorEffects) {
    const cycle = fract((m.runCycle + f.offset) / TAU);
    const mage = this.kind === 'player';
    const stance = mage ? mageStance(m.speedXZ) : 0.27;
    const grounded = cycle < stance;
    const idle = m.run < 0.025;
    const fresh = f.phase === undefined || m.resetFeet || idle;
    const enteringStance = grounded && !f.planted;
    rest.set(f.end.rest.x * factor, 0, f.end.rest.z * factor).applyQuaternion(yawRotation);
    rest.x += m.footX; rest.z += m.footZ;
    const lead = (mage ? 0.235 : 0.115) * m.run;
    direction.set(m.travelX, 0, m.travelZ);
    if (fresh) {
      const offset = grounded && !idle ? lead - cycle * m.walkStride : 0;
      f.anchor.copy(rest).addScaledVector(direction, offset);
      f.from.copy(f.anchor);
      f.to.copy(f.anchor);
    } else if (enteringStance) {
      f.anchor.copy(f.to);
      if (mage && m.run > 0.2) fx?.actorFx('step', f.anchor.x, 0.04, f.anchor.z, 0xcab8a2);
    }
    if (!grounded && !idle) {
      if (f.planted) f.from.copy(f.anchor);
      // On straight travel this prediction is invariant under frame subdivision.
      // During a turn, refresh it until touchdown, then keep that endpoint fixed.
      f.to.copy(rest).addScaledVector(direction, (1 - cycle) * m.walkStride + lead);
    }
    f.planted = grounded;
    f.phase = idle ? undefined : cycle;
    const u = saturate((cycle - stance) / (1 - stance));
    target.copy(grounded ? f.anchor : f.from);
    if (!grounded) target.lerp(f.to, quinticSwing(u));
    if (m.run < 0.25) target.lerp(rest, 1 - saturate(m.run / 0.25));
    const lift = (mage ? lerp(0.13, 0.19, m.run) : 0.085) * swingLift(u) * m.run;
    desiredRotation.copy(yawRotation).multiply(f.end.worldBind);
    orientJoint(f.end, desiredRotation);
    const bottom = minVertexHeight(f.sole);
    target.y = f.end.bone.getWorldPosition(ankle).y - bottom + lift;
    // Retarget within the bind-pose hinge plane and restore the foot's level sole.
    bendPlane.copy(f.pole).applyQuaternion(yawRotation);
    solveChain(f.upper, f.lower, f.end, target, bendPlane);
    desiredRotation.copy(yawRotation).multiply(f.end.worldBind);
    orientJoint(f.end, desiredRotation);
  }

  private stabilizeHead(m: Motion) {
    const head = this.head;
    if (!head) return;
    const pitch = (4 + 4 * m.run + 2.0 * Math.cos(2 * m.runCycle - 0.35) * m.run) * RAD;
    const roll = 3 * RAD * Math.sin(m.runCycle) * m.run;
    desiredRotation.setFromEuler(jointEuler.set(pitch, m.pose.yaw + m.headAim, roll)).multiply(head.worldBind);
    orientJoint(head, desiredRotation);
    const correction = Math.max(0, 0.08 - minVertexHeight(this.clearance));
    if (correction) this.offsetJoint(head, 0, correction, 0);
  }

  private offsetJoint(joint: Joint, x: number, y: number, z: number) {
    const parent = joint.bone.parent!;
    joint.bone.getWorldPosition(point).add(direction.set(x, y, z));
    joint.bone.position.copy(parent.worldToLocal(point));
    joint.bone.updateWorldMatrix(false, true);
  }

  private clearStaff(m: Motion) {
    const tip = this.staffTip;
    const arm = this.staffArm;
    if (!tip || !arm) return;
    const [upper, lower, hand] = arm;
    const aim = m.pose.yaw + m.chestAim;
    const forward = m.cast > 0 ? 0.36 * m.cast : 0.14 * m.cast;
    const liftArc = m.cast > 0 ? 0.12 * m.cast : -0.03 * m.cast;
    if (Math.abs(forward) > 1e-4) {
      upper.bone.getWorldPosition(hip);
      lower.bone.getWorldPosition(knee);
      hand.bone.getWorldPosition(ankle);
      axis.subVectors(ankle, hip).normalize();
      bendPlane.subVectors(knee, hip).addScaledVector(axis, -direction.subVectors(knee, hip).dot(axis));
      target.copy(ankle).add(direction.set(forward * Math.sin(aim), liftArc, forward * Math.cos(aim)));
      wristRotation.copy(hand.bone.getWorldQuaternion(rotation));
      shoulderBase.copy(upper.bone.quaternion);
      solveChain(upper, lower, hand, target, bendPlane);
      const angle = shoulderBase.angleTo(upper.bone.quaternion);
      if (angle > 46 * RAD) {
        upper.bone.quaternion.slerp(shoulderBase, 1 - 46 * RAD / angle);
        upper.bone.updateWorldMatrix(false, true);
      }
      orientJoint(hand, wristRotation);
    }
    if (m.run > 0.25) {
      hand.bone.getWorldPosition(ankle);
      staffVector.copy(tip.mesh.getVertexPosition(tip.index, point).applyMatrix4(tip.mesh.matrixWorld)).sub(ankle);
      const tipHeight = ankle.y + staffVector.y;
      const length = staffVector.length();
      if (length > 0.01 && (tipHeight < 0.88 || tipHeight > 1.48)) {
        const y = clamp(clamp(tipHeight, 0.88, 1.48) - ankle.y, -length, length);
        staffGoal.copy(staffVector).setY(0);
        if (staffGoal.lengthSq() < 1e-8) staffGoal.set(Math.sin(aim), 0, Math.cos(aim));
        staffGoal.setLength(Math.sqrt(Math.max(0, length * length - y * y))).setY(y);
        rotation.setFromUnitVectors(staffVector.normalize(), staffGoal.normalize());
        hand.bone.getWorldQuaternion(desiredRotation).premultiply(rotation);
        orientJoint(hand, desiredRotation);
      }
    }
    const lift = 0.08 - minVertexHeight(this.staffVertices);
    if (lift > 0) this.offsetJoint(hand, 0, lift, 0);
  }

  update(m: Motion, reduced: boolean, fx?: ActorEffects, castColor = 0xe8a848) {
    const { e, pose: p } = m;
    const h = heightOf(e);
    const factor = h / this.height;
    this.state.set(reduced ? 0.2 * e.hitFlash : m.death ? 0 : e.hitFlash, e.freezeTint, e.ditherFade, this.state.w);
    this.animation.set(m.clock, m.tailWave, m.death, m.burn);
    this.poseAnim.set(m.runCycle, m.run, m.gaitCode, m.actionPulse);
    this.root.position.set(p.x, p.y, p.z);
    this.root.rotation.set(p.pitch, p.yaw, p.roll, 'YXZ');
    this.root.scale.set(p.sx, p.sy, p.sx);
    this.body.scale.setScalar(factor);
    this.body.position.set(0, -this.foot * factor, 0);
    this.attackSocket.position.set(0, h * (e.kind === 'colossus' ? 0.7 : 0.54), e.radius);
    if (this.support) {
      this.root.position.y += contactOffset(this.support, p, h);
      return;
    }
    if (!m.poseHeld || !this.posed) {
      this.posed = true;
      this.tail = damp(this.tail, m.clock * 7.2, LOCOMOTION_DAMPING.tail, m.dt);
      for (const joint of this.bones) {
        joint.bone.quaternion.copy(joint.bind);
        joint.bone.position.copy(joint.position);
        joint.bone.scale.copy(joint.scale);
        if (this.kind === 'player') this.mage(joint, m);
        else this.pet(joint, m);
      }
      this.root.updateMatrixWorld(true);
      yawRotation.setFromAxisAngle(vertical, p.yaw);
      const stepFx = reduced ? undefined : fx;
      for (const foot of this.feet) this.plant(foot, m, factor, stepFx);
      if (this.kind === 'player') {
        this.stabilizeHead(m);
        this.clearStaff(m);
      }
    } else {
      for (const foot of this.feet) foot.phase = undefined;
      this.root.updateMatrixWorld(true);
    }
    if (this.kind === 'player' && this.staffTip && fx) {
      const { mesh, index } = this.staffTip;
      mesh.getVertexPosition(index, point).applyMatrix4(mesh.matrixWorld);
      fx.staffOrb?.(point.x, point.y, point.z, Math.max(0, m.cast), castColor);
      if (m.staffFlash && !reduced) fx.actorFx('staff', point.x, point.y, point.z, castColor, Math.sin(m.castYaw), Math.cos(m.castYaw));
    }
  }

  dispose() {
    this.root.removeFromParent();
    for (const { mesh } of this.soles) mesh.skeleton.dispose();
    for (const material of this.materials) material.dispose();
  }
}

const FROST_CAP = 4;
const BLINK_COPIES = 3;
type FrostSlot = { event?: RenderVfxEvent; firstTick: number };
const frostSlots = () => Array.from({ length: FROST_CAP }, (): FrostSlot => ({ firstTick: 0 }));

// One GPU-skinned draw. The upper page freezes the moving blink pose, while
// the lower page holds an independent standing silhouette for Froststep.
class GhostTrail {
  readonly mesh: THREE.InstancedMesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly frozenBones: Float32Array;
  private readonly frozenBoneTex: THREE.DataTexture;
  private readonly layer = new THREE.InstancedBufferAttribute(new Float32Array((BLINK_COPIES + FROST_CAP) * 2), 2);
  private readonly worldFromSkin = new THREE.Matrix4();
  private readonly frostPose = new THREE.Matrix4();
  private poseReady = false;
  private previous = frostSlots();
  private next = frostSlots();
  private age = 1;

  constructor(scene: THREE.Scene, private readonly source: THREE.SkinnedMesh, private readonly actor: THREE.Group) {
    const srcGeom = source.geometry;
    const cloth = Array.isArray(source.material) ? source.material[0] : source.material;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', srcGeom.attributes.position.clone());
    geometry.setAttribute('uv', srcGeom.attributes.uv.clone());
    geometry.setAttribute('skinIndex', srcGeom.attributes.skinIndex.clone());
    geometry.setAttribute('skinWeight', srcGeom.attributes.skinWeight.clone());
    geometry.setAttribute('ghostLayer', this.layer.setUsage(THREE.DynamicDrawUsage));
    if (srcGeom.index) geometry.setIndex(srcGeom.index.clone());

    const boneCount = Math.max(1, source.skeleton.bones.length);
    const texSize = Math.max(4, Math.ceil(Math.sqrt(boneCount * 4) / 4) * 4);
    this.frozenBones = new Float32Array(texSize * texSize * 4 * 2);
    this.frozenBoneTex = new THREE.DataTexture(this.frozenBones, texSize, texSize * 2, THREE.RGBAFormat, THREE.FloatType);
    this.frozenBoneTex.minFilter = THREE.NearestFilter;
    this.frozenBoneTex.magFilter = THREE.NearestFilter;
    this.frozenBoneTex.generateMipmaps = false;
    this.frozenBoneTex.needsUpdate = true;

    const material = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, toneMapped: true, blending: THREE.NormalBlending,
      uniforms: {
        age: { value: 0 },
        uCloth: { value: cloth instanceof THREE.MeshStandardMaterial ? cloth.map : null },
        uBindMatrix: { value: source.bindMatrix },
        uFrozenBoneTex: { value: this.frozenBoneTex },
        uBoneTexWidth: { value: texSize },
      },
      vertexShader: `
        attribute vec4 skinIndex;
        attribute vec4 skinWeight;
        attribute vec2 ghostLayer;
        uniform mat4 uBindMatrix;
        uniform highp sampler2D uFrozenBoneTex;
        uniform int uBoneTexWidth;
        varying vec3 eye;
        varying vec2 weave;
        flat varying vec2 layer;
        mat4 getFrozenBone(const in float i) {
          int j = int(i) * 4;
          int x = j % uBoneTexWidth;
          int y = j / uBoneTexWidth + int(ghostLayer.x) * uBoneTexWidth;
          return mat4(
            texelFetch(uFrozenBoneTex, ivec2(x, y), 0),
            texelFetch(uFrozenBoneTex, ivec2(x + 1, y), 0),
            texelFetch(uFrozenBoneTex, ivec2(x + 2, y), 0),
            texelFetch(uFrozenBoneTex, ivec2(x + 3, y), 0)
          );
        }
        void main() {
          layer = ghostLayer;
          weave = uv;
          vec4 skinVertex = uBindMatrix * vec4(position, 1.0);
          vec4 skinned = getFrozenBone(skinIndex.x) * skinVertex * skinWeight.x
                       + getFrozenBone(skinIndex.y) * skinVertex * skinWeight.y
                       + getFrozenBone(skinIndex.z) * skinVertex * skinWeight.z
                       + getFrozenBone(skinIndex.w) * skinVertex * skinWeight.w;
          vec4 view = modelViewMatrix * instanceMatrix * skinned;
          eye = view.xyz;
          gl_Position = projectionMatrix * view;
        }`,
      fragmentShader: `
        uniform float age;
        uniform sampler2D uCloth;
        varying vec3 eye;
        varying vec2 weave;
        flat varying vec2 layer;
        void main() {
          gl_FragColor = vec4(0.0);
          vec3 n = normalize(cross(dFdx(eye), dFdy(eye)));
          float rim = pow(max(0.0, 1.0 - abs(dot(n, normalize(eye)))), 2.1);
          if (layer.x > 0.5) {
            // Keep the original hat, face and cloak values under the ice, even at grazing angles.
            float cloth = dot(texture2D(uCloth, weave).rgb, vec3(.24, .63, .13));
            float plane = max(0.0, dot(n, vec3(-0.56, 0.72, 0.36)));
            float relief = smoothstep(.018, .62, cloth) * .72 + plane * plane * .28;
            vec3 ice = mix(vec3(.005, .058, .116), vec3(.15, .79, .93), relief);
            ice += rim * vec3(.21, .59, .73);
            gl_FragColor = vec4(ice, (.54 + .26 * rim) * layer.y);
          } else {
            float fade = pow(max(0.0, 1.0 - age / (0.20 + layer.y * 0.03)), 1.65);
            vec3 col = mix(vec3(0.03, 0.50, 0.88), vec3(0.95, 0.62, 0.16), smoothstep(0.38, 0.90, rim));
            gl_FragColor = vec4(col, (0.06 + 0.42 * rim) * fade);
          }
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    this.mesh = new THREE.InstancedMesh(geometry, material, BLINK_COPIES + FROST_CAP);
    reserveUpload(this.mesh.instanceMatrix);
    reserveUpload(this.layer);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.name = 'crowd/blink';
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.renderOrder = 4;
    scene.add(this.mesh);
  }

  private capture(page: 0 | 1) {
    this.source.updateMatrixWorld(true);
    this.source.skeleton.update();
    if (this.source.skeleton.boneMatrices) {
      this.frozenBones.set(this.source.skeleton.boneMatrices, page * this.frozenBones.length / 2);
      this.frozenBoneTex.needsUpdate = true;
    }
    return this.worldFromSkin.multiplyMatrices(this.source.matrixWorld, this.source.bindMatrixInverse);
  }

  cast(x: number, z: number, dx: number, dz: number, fx?: ActorEffects) {
    const pose = this.capture(0);
    for (let i = 0; i < BLINK_COPIES; i++) {
      this.mesh.setMatrixAt(i, transform.makeTranslation(dx * i / BLINK_COPIES, 0, dz * i / BLINK_COPIES).multiply(pose));
      this.layer.setXY(i, 0, i);
    }
    this.age = 0;
    this.mesh.material.uniforms.age.value = 0;
    const count = Math.ceil(Math.hypot(dx, dz) * 3.2);
    for (let i = 0; i < count; i++) {
      const u = i / count;
      fx?.actorFx('tear', x + u * dx, 0.55 + 0.35 * Math.sin(u * TAU), z + u * dz,
        i % 4 === 0 ? 0xffd783 : 0x60eaff, dx, dz);
    }
  }

  update(dt: number, reduced: boolean) {
    this.age = reduced ? 1 : this.age + dt;
    this.mesh.material.uniforms.age.value = this.age;
  }

  sync(world: WorldSnapshot, reduced: boolean, bounds?: Readonly<GroundCullBounds>) {
    if (!this.poseReady) {
      // Capture once after the first grounded pose. Remove its world transform
      // so the hat, staff and folds stay fixed when the real mage moves.
      this.frostPose.copy(this.actor.matrixWorld).invert().multiply(this.capture(1));
      // Face the elevated camera so the brim, staff and both legs read separately.
      // The frozen hero mesh reaches -0.075 m at this angle. Lift the soles just clear of the floor.
      this.frostPose.premultiply(transform.makeRotationY(.10)).premultiply(transform.makeRotationX(-.50));
      this.frostPose.elements[13] += .075;
      this.poseReady = true;
    }
    let count = this.age < 0.28 ? BLINK_COPIES : 0;
    let frost = 0;
    for (const event of world.activeEffects) {
      if (frost === FROST_CAP) break;
      if (event.kind !== 'leg_froststep') continue;
      const slot = this.next[frost++];
      slot.event = event;
      slot.firstTick = world.tick;
      // Older snapshots carry only the point. Consume each previous match once
      // so two echoes at one blink junction can have independent lifetimes.
      for (const prior of this.previous) {
        const old = prior.event;
        if (!old || world.tick < prior.firstTick || world.tick - prior.firstTick >= 240) continue;
        if (event.fieldId !== undefined ? old.fieldId !== event.fieldId
          : old.fieldId !== undefined || old.x !== event.x || old.z !== event.z) continue;
        slot.firstTick = prior.firstTick;
        prior.event = undefined;
        break;
      }
      if (!inBounds(event.x, event.z, 2, bounds)) continue;
      const age = world.tick - slot.firstTick;
      const opacity = reduced ? (age >= 216 ? 0.52 : 1) : 1 - 0.80 * smooth(saturate((age - 216) / 24));
      this.layer.setXY(count, 1, opacity);
      this.mesh.setMatrixAt(count++, transform.makeTranslation(event.x, 0.02, event.z).multiply(this.frostPose));
    }
    for (let i = frost; i < FROST_CAP; i++) this.next[i].event = undefined;
    const old = this.previous;
    this.previous = this.next;
    this.next = old;
    this.mesh.count = count;
    this.mesh.visible = count > 0;
    upload(this.mesh.instanceMatrix, count);
    upload(this.layer, count);
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.frozenBoneTex.dispose();
    this.mesh.dispose();
  }
}

const SPRITES = ['vfx_tex_arcane_rune', 'vfx_tex_fire_ember'] as const;
const enum Mark { Shadow, Ally, Colossus, Pedestal, Frost, Molten, Void, Threat, Ember, Rift, AllyRift, Smear, Aim, Ice, Fire, Arcane, Shield, Fury, Blood }

// Two braided strands behind each shoulder. Centerlines live in world space,
// so the shoulders occlude the rear pass of each helix as the giant turns.
const AFFIX_MARKS: Readonly<Record<string, Mark>> = {
  frozen: Mark.Ice, molten: Mark.Fire, arcane: Mark.Arcane,
  shielded: Mark.Shield, berserk: Mark.Fury, vampiric: Mark.Blood,
};

class ShoulderThreads {
  private readonly mesh: THREE.InstancedMesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  constructor(scene: THREE.Scene) {
    const geometry = new THREE.BufferGeometry();
    const pairs: number[] = [], indices: number[] = [];
    for (let i = 0; i <= 32; i++) {
      pairs.push(-1, i / 32, 0, 1, i / 32, 0);
      const j = i * 2;
      if (i) indices.push(j - 2, j - 1, j, j, j - 1, j + 1);
    }
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(pairs, 3));
    geometry.setIndex(indices);
    const material = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, toneMapped: true, blending: THREE.AdditiveBlending,
      uniforms: { clock: { value: 0 } },
      vertexShader: `
        uniform float clock;
        varying vec2 strand;
        flat varying float gold;
        void main() {
          strand = position.xy;
          gold = mod(float(gl_InstanceID), 2.0);
          float t = position.y;
          float angle = t*9.4 - clock*3.9 + gold*3.14159;
          float radius = 0.13 + 0.14*sin(t*3.14159);
          vec3 path = vec3(radius*cos(angle), 1.46+t*2.68, radius*sin(angle));
          vec4 v = modelViewMatrix * instanceMatrix * vec4(path, 1.0);
          v.x += position.x * (0.055 + 0.032*sin(t*3.14159));
          gl_Position = projectionMatrix * v;
        }`,
      fragmentShader: `
        uniform float clock;
        varying vec2 strand;
        flat varying float gold;
        void main() {
          gl_FragColor = vec4(0.0);
          float core = exp(-strand.x*strand.x*26.0);
          float halo = 1.0 - smoothstep(0.0, 1.0, abs(strand.x));
          float life = sin(strand.y*3.14159) * (0.78+0.22*sin(strand.y*16.0-clock*6.0));
          vec3 hue = mix(vec3(0.05,0.68,0.96),vec3(0.92,0.56,0.14),gold);
          vec3 col = min(vec3(1.15), hue * 0.85 + vec3(0.28, 0.25, 0.20) * core);
          gl_FragColor = vec4(col,(0.62*core+0.26*halo)*life);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    this.mesh = new THREE.InstancedMesh(geometry, material, 8);
    this.mesh.name = 'crowd/shoulder-streams';
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
    scene.add(this.mesh);
  }

  begin(clock: number) {
    this.mesh.count = 0;
    this.mesh.material.uniforms.clock.value = clock;
  }

  put(p: Pose, y: number, stars: boolean, fx?: ActorEffects) {
    if (this.mesh.count + 4 > 8) return;
    transform.makeRotationFromEuler(angles.set(p.pitch, p.yaw, p.roll, 'YXZ'));
    transform.scale(scale.set(p.sx, p.sy, p.sx));
    for (let sign = -1; sign <= 1; sign += 2) {
      const x = p.x + 0.76 * sign * Math.cos(p.yaw) - 0.48 * Math.sin(p.yaw);
      const z = p.z - 0.76 * sign * Math.sin(p.yaw) - 0.48 * Math.cos(p.yaw);
      transform.setPosition(x, y, z);
      this.mesh.setMatrixAt(this.mesh.count++, transform);
      this.mesh.setMatrixAt(this.mesh.count++, transform);
      if (stars) fx?.actorFx('star', x, y + 2.65, z, sign < 0 ? 0x72f4ff : 0xffd07a);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.mesh.dispose();
  }
}

// VfxManager owns the closed prism. These two smaller crystals flank the feet
// in a single batch, leaving the actor and the central panes unobstructed.
function frostShards(scene: THREE.Scene) {
  const geometry = new THREE.InstancedBufferGeometry();
  const positions: number[] = [], uvs: number[] = [];
  function spire(x: number, z: number, dx: number, dz: number, height: number, width: number) {
    function corner(i: number, u: number, tier: number) {
      const a = (i % 6) * TAU / 6;
      const t = tier === 1 ? 0.65 : tier * 0.5;
      const r = tier === 2 ? 0 : tier === 1 ? width : 0.8 * width;
      positions.push(x + dx * t + r * Math.cos(a), t * height, z + dz * t + r * Math.sin(a));
      uvs.push(u, tier);
    }
    for (let i = 0; i < 6; i++) {
      const j = i + 1;
      corner(i, 0, 0); corner(i, 0, 1); corner(j, 1, 1);
      corner(i, 0, 0); corner(j, 1, 1); corner(j, 1, 0);
      corner(i, 0, 1); corner(i, 0.5, 2); corner(j, 1, 1);
    }
  }
  spire(0.76, -0.10, 0.25, -0.24, 0.83, 0.127);
  spire(0.75, 0.04, 0.41, 0.02, 0.46, 0.10);
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.computeVertexNormals();
  const foot = new THREE.InstancedBufferAttribute(new Float32Array(4 * (ENEMIES - CORPSES)), 4);
  geometry.setAttribute('foot', foot.setUsage(THREE.DynamicDrawUsage));
  reserveUpload(foot);
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    vertexShader: `
      attribute vec4 foot;
      varying vec2 vUv;
      varying vec3 vEye, vFacet;
      flat varying float vStrength;
      void main() {
        // A signed scale turns the pair by half a turn without reversing the winding.
        vec3 world = vec3(foot.x, 0.015, foot.y) + position * vec3(foot.z, abs(foot.z), foot.z);
        vEye = cameraPosition - world;
        vFacet = normal * vec3(sign(foot.z), 1.0, sign(foot.z));
        vUv = uv;
        vStrength = foot.w;
        gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
      }
    `,
    fragmentShader: `
      varying vec2 vUv;
      varying vec3 vEye, vFacet;
      flat varying float vStrength;
      void main() {
        vec3 V = normalize(vEye), N = normalize(vFacet);
        vec3 key = normalize(vec3(-0.5, 0.88, 0.35));
        float light = 0.5 + 0.5 * dot(N, key);
        float rim = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 2.0);
        float glint = pow(max(0.0, dot(reflect(-V, N), key)), 36.0);
        float tip = max(0.0, vUv.y - 1.0);
        float cut = min(min(vUv.x, 1.0 - vUv.x) - 0.5 * tip, abs(vUv.y - 1.0));
        float edge = 1.0 - smoothstep(0.0, max(0.008, fwidth(cut)), cut);
        vec3 ray = refract(-V, N, 0.76);
        float echo = 1.0 - smoothstep(0.0, 0.08, abs(cut - 0.14 - 0.1 * ray.x));
        vec3 ice = mix(vec3(0.003, 0.04, 0.27), vec3(0.006, 0.56, 1.17), light * light);
        ice += vec3(0.48, 1.08, 1.48) * (0.64 * edge + 0.31 * rim + 0.15 * echo + 0.4 * tip + glint);
        float alpha = 0.44 + 0.26 * edge + 0.21 * rim + 0.16 * tip;
        gl_FragColor = vec4(ice, min(0.92, alpha) * vStrength);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'crowd/frost-shards';
  mesh.renderOrder = 28;
  mesh.frustumCulled = mesh.visible = false;
  geometry.instanceCount = 0;
  scene.add(mesh);
  return {
    clear() { geometry.instanceCount = 0; mesh.visible = false; },
    put(e: Entity, yaw: number) {
      if (geometry.instanceCount >= foot.count) return;
      const size = Math.max(e.height, e.radius * 2.65);
      foot.setXYZW(geometry.instanceCount++, e.x, e.z, yaw > 0 ? -size : size,
        saturate(e.freezeTint) * (1 - saturate(e.ditherFade)));
    },
    flush() {
      mesh.visible = geometry.instanceCount > 0;
      upload(foot, geometry.instanceCount);
    },
    dispose() {
      mesh.removeFromParent();
      geometry.dispose();
      material.dispose();
    },
  };
}

// A single packed list per depth/blend mode. Footprints never take a spell slot.
class Marks {
  readonly mesh: THREE.InstancedMesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly code: THREE.InstancedBufferAttribute;

  constructor(scene: THREE.Scene, upright: boolean, capacity: number) {
    const geometry = new THREE.PlaneGeometry(2, 2);
    this.code = new THREE.InstancedBufferAttribute(new Float32Array(2 * capacity), 2);
    this.code.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('mark', this.code);
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, depthTest: true, toneMapped: !upright,
      blending: upright ? THREE.AdditiveBlending : THREE.NormalBlending,
      uniforms: { rune: { value: null }, ember: { value: null }, clock: { value: 0 } },
      vertexShader: `
        attribute vec2 mark;
        flat varying vec2 vMark;
        varying vec2 p;
        void main() {
          vMark = mark;
          p = position.xy;
          gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D rune, ember;
        uniform float clock;
        flat varying vec2 vMark;
        varying vec2 p;
        float wisp(float distanceToArc, float width) {
          float d = distanceToArc / width;
          return exp(-d*d);
        }
        float markHash(vec2 q) {
          return fract(sin(dot(q, vec2(127.1, 311.7))) * 43758.5453);
        }
        float markNoise(vec2 q) {
          vec2 i = floor(q), f = fract(q);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(markHash(i), markHash(i + vec2(1.0, 0.0)), f.x),
                     mix(markHash(i + vec2(0.0, 1.0)), markHash(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        void main() {
          gl_FragColor = vec4(0.0);
          float mode = vMark.x;
          float r = length(p);
          float aa = max(0.004, fwidth(r) * 0.9);
          vec3 cyan = vec3(0.065, 0.565, 1.0);
          vec3 gold = vec3(0.565, 0.332, 0.098);
          vec3 rgb = vec3(0.008, 0.006, 0.012);
          float a = 0.0, mist = 0.0, smoke = 0.0;
          if (mode == 2.0 || (mode >= 3.5 && mode < 6.5) || mode >= 8.5) a = atan(p.y, p.x + 0.00001);
          if ((mode >= 3.5 && mode < 6.5) || (mode >= 8.5 && mode < 11.5)) {
            mist = 0.5 + 0.5 * sin(5.0 * a - clock * 2.2);
            smoke = markNoise(p * 3.4 + vec2(clock * 0.4, -clock * 0.3)) * 0.65
                  + markNoise(p * 7.2 - vec2(clock * 0.55, clock * 0.35)) * 0.35;
          }
          float alpha = 0.0;
          if (mode < 0.5) {
            rgb = vec3(0.008, 0.006, 0.012);
            // The plane's +Y points toward world -Z. Only the penumbra trails the key at -X, +Z.
            vec2 shade = p - vec2(0.13, 0.10);
            float core = 1.0 - smoothstep(0.14, 0.43 + aa, r);
            alpha = (0.54 * core + 0.46 * exp(-4.2 * dot(shade, shade))) * (1.0 - smoothstep(0.68, 1.0, r));
          } else if (mode < 3.5) {
            // Architectural azure-gold double arc + 4 outward cardinal ticks + forward chevron.
            float outer = 1.0 - smoothstep(0.012, 0.012 + aa, abs(r - 0.84));
            float inner = 1.0 - smoothstep(0.009, 0.009 + aa, abs(r - 0.72));
            vec2 q = abs(p);
            float ticks = (1.0 - smoothstep(0.015, 0.015 + aa, min(q.x, q.y)))
                        * step(0.84, r) * (1.0 - smoothstep(0.93, 0.93 + aa, r));
            float fwdY = smoothstep(-0.96, -0.93, p.y) * (1.0 - smoothstep(-0.86, -0.83, p.y));
            float fwdChevron = (1.0 - smoothstep(0.012, 0.012 + aa, abs(abs(p.x) - (p.y + 0.95) * 0.85))) * fwdY;
            float goldLayer = max(inner, ticks);
            if (mode == 2.0) {
              float brackets = (1.0 - smoothstep(0.011, 0.011 + aa, abs(r - 0.94)))
                             * (1.0 - smoothstep(0.45, 0.52, abs(sin(2.0 * a))));
              goldLayer = max(goldLayer, brackets);
            }
            if (mode == 3.0) {
              float t = clock * 0.62;
              vec2 ringUV = mat2(cos(t), sin(t), -sin(t), cos(t)) * p * 0.66 + 0.5;
              float filigree = texture2D(rune, ringUV).a * 0.42 * (1.0 - smoothstep(0.66, 0.74, r));
              goldLayer = max(goldLayer, filigree);
            }
            float cyanLayer = max(outer, fwdChevron);
            rgb = mix(cyan, gold, goldLayer / (0.001 + cyanLayer + goldLayer));
            alpha = max(cyanLayer, goldLayer);
          } else if (mode < 6.5) {
            // Restrained elemental elite aura seated cleanly around the threat ring.
            float ringW = 0.055 + 0.025 * smoke;
            float aura = wisp(r - 0.90, ringW) * (0.55 + 0.45 * smoke);
            rgb = mode == 4.0 ? vec3(0.24, 0.68, 0.96)
                : (mode == 5.0 ? vec3(0.92, 0.28, 0.08) : vec3(0.54, 0.26, 0.92));
            alpha = aura * (0.72 + 0.22 * mist);
          } else if (mode < 7.5) {
            // Muted rust-crimson broken threat ring with 6 crisp inward-pointing teeth aligned to facing yaw.
            float rearAngle = abs(atan(p.x, p.y + 0.00001));
            float solidArc = smoothstep(0.32, 0.38, rearAngle);
            float ringStroke = (1.0 - smoothstep(0.013, 0.013 + aa, abs(r - 0.84))) * solidArc;
            float toothSpan = clamp((rearAngle - 0.42) / (3.141593 - 0.42), 0.0, 1.0);
            float tri = 1.0 - abs(2.0 * fract(toothSpan * 3.0) - 1.0);
            float innerEdge = 0.84 - 0.13 * max(0.0, (tri - 0.30) / 0.70);
            float teeth = (1.0 - smoothstep(-aa, aa, innerEdge - r))
                        * (1.0 - smoothstep(-aa, aa, r - 0.84))
                        * smoothstep(0.40, 0.46, rearAngle) * step(0.30, tri);
            float line = max(ringStroke, teeth);
            float innerOcclusion = exp(-r * r * 2.4) * 0.10;
            vec3 threatCol = mix(vec3(0.262, 0.020, 0.012), vec3(0.694, 0.039, 0.022), smoothstep(0.50, 0.84, vMark.y));
            rgb = mix(vec3(0.04, 0.008, 0.008), threatCol, line);
            alpha = max(line, innerOcclusion);
          } else if (mode > 10.5) {
            if (mode < 11.5) {
              rgb = vec3(.74,.28,.11);
              alpha = exp(-6.0 * p.x * p.x - 2.0 * p.y * p.y) * (.55 + .45 * smoke);
            } else if (mode < 12.5) {
              rgb = cyan;
              float arrow = abs(abs(p.x) - (.47 + .48 * p.y));
              alpha = wisp(arrow, .09 + aa) * (1.-smoothstep(.05,.19,p.y));
            } else {
              vec2 q = abs(p);
              float hexagon = max(q.x, dot(q, vec2(.5,.866)));
              float star = r + .18 * cos(5. * a);
              float shape = mode < 13.5 ? hexagon : mode < 14.5 ? max(q.x,q.y)
                : mode < 15.5 ? q.x+q.y : mode < 16.5 ? r : mode < 17.5 ? star
                : max(q.x * .89 - p.y * .51, p.y);
              float edge = mode > 17.5 ? .42 : .61;
              float stroke = wisp(shape-edge,.065+aa) + .26 * (1.-smoothstep(edge-.16,edge,shape));
              float backing = (1.0 - smoothstep(edge + 0.05, edge + 0.16 + aa, shape)) * 0.72;
              vec3 sigilRgb = mode < 13.5 ? vec3(.36,.79,1.0) : mode < 14.5 ? vec3(1.0,.37,.12)
                : mode < 15.5 ? vec3(.75,.37,1.0) : mode < 16.5 ? vec3(.40,1.0,.45)
                : mode < 17.5 ? vec3(1.0,.82,.20) : vec3(.95,.13,.29);
              rgb = mix(vec3(0.012, 0.010, 0.016), sigilRgb, clamp(stroke, 0.0, 1.0));
              alpha = max(stroke, backing);
            }
          } else if (mode > 8.5) {
            float fold = p.y + .093*sin(8.*p.x+1.7*clock) + .039*sin(19.*p.x-clock);
            float aperture = .26*(1.-p.x*p.x)*vMark.y;
            float lip = abs(fold)-aperture;
            float fire = wisp(lip,.037+aa)*(.63+.37*mist);
            float heat = wisp(lip,.19)*.61;
            vec3 hue = mode > 9.5 ? cyan : vec3(1.,.109,.023);
            rgb = mix(vec3(.008,.004,.017),hue,clamp(fire+heat*.5,0.,1.)) + .29*fire;
            alpha = max(1.-smoothstep(-aa,aa,lip),heat+fire);
          } else {
            vec4 flame = texture2D(ember, p * 0.5 + 0.5);
            rgb = flame.rgb * vec3(1.25, 0.85, 0.58);
            alpha = flame.a;
          }
          alpha *= 1.0 - smoothstep(0.95, 1.0, r);
          if (alpha < 0.005) discard;
          gl_FragColor = vec4(rgb, min(alpha, 1.0) * vMark.y);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });
    mat.customProgramCacheKey = () => 'ds_faction_marks_v6';
    this.mesh = new THREE.InstancedMesh(geometry, mat, capacity);
    reserveUpload(this.mesh.instanceMatrix);
    reserveUpload(this.code);
    this.mesh.name = upright ? 'crowd/accents' : 'crowd/ground';
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = upright ? 5 : 1;
    this.mesh.count = 0;
    scene.add(this.mesh);
  }

  put(mode: Mark, x: number, y: number, z: number, w: number, h: number, opacity: number, yaw = 0) {
    const i = this.mesh.count;
    if (i >= this.code.count) return;
    if (mode === Mark.Ember) transform.makeScale(w, h, 1);
    else transform.makeRotationFromEuler(angles.set(-Math.PI / 2, yaw, 0, 'YXZ')).scale(scale.set(w, h, 1));
    transform.setPosition(x, y, z);
    this.mesh.setMatrixAt(i, transform);
    this.code.setXY(i, mode, opacity);
    this.mesh.count++;
  }

  flush(clock: number) {
    const count = this.mesh.count;
    this.mesh.visible = count > 0;
    if (!count) return;
    this.mesh.material.uniforms.clock.value = clock;
    upload(this.mesh.instanceMatrix, count);
    upload(this.code, count);
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.mesh.dispose();
  }
}

// A corpse borrows the departing instance slot or actor. Its final live pose
// remains the source throughout the fall, so recoil and movement carry through.
class Remains {
  motion?: Motion;
  private readonly start = new Pose();
  age = 0;
  private absorption?: { x: number; z: number };

  begin(m: Motion, absorption?: { x: number; z: number }) {
    this.motion = m;
    Object.assign(this.start, m.pose);
    this.age = 0;
    this.absorption = absorption;
    m.staffFlash = false;
    m.tailWave = 0;
    if (m.e.freezeTint > 0) m.burn = 1;
  }

  fall(dt: number, fx?: ActorEffects) {
    const m = this.motion!;
    const { pose: p, e } = m;
    const { start: a, age } = this;
    this.age += dt;
    if (this.absorption) {
      const t = quinticSwing(saturate(this.age / 0.145));
      m.absorbing = true;
      p.x = lerp(a.x, this.absorption.x, t);
      p.z = lerp(a.z, this.absorption.z, t);
      p.y = a.y + 0.35 * t;
      p.sx = a.sx * (1 - t);
      p.sy = a.sy * (1 - t);
      return this.age < 0.145;
    }
    const duration = e.kind === 'boss' ? 0.65 : 0.42;
    const t = m.death = saturate(this.age / duration);
    const impact = saturate(t / 0.71);
    const fall = smooth(impact);
    const bounce = Math.sin(Math.PI * saturate((t - 0.71) / 0.29));
    const height = heightOf(e);
    p.pitch = lerp(a.pitch, -1.35, fall) + 0.14 * bounce;
    p.roll = a.roll * (1 - fall);
    p.sy = a.sy * (1 - 0.58 * fall + 0.09 * bounce);
    p.sx = a.sx * (1 - 0.28 * fall);
    p.y = a.y * (1 - impact * impact) + height * (0.068 * bounce - 0.18 * fall);
    p.x = a.x - Math.sin(a.yaw) * height * fall * 0.16;
    p.z = a.z - Math.cos(a.yaw) * height * fall * 0.16;
    if (dt && (age === 0 || Math.floor(age * 13) !== Math.floor(this.age * 13))) {
      fx?.actorFx('soul', p.x, Math.max(0.18, p.y + 0.53 * height * (1 - fall)), p.z,
        e.kind === 'boss' ? 0xf6d783 : m.burn === 1 ? 0x8bf5ff : m.burn === 2 ? 0xb48cff : 0xff9c46);
    }
    return this.age < duration;
  }
}

function ringRadius(e: Entity) {
  if (e.kind === 'colossus') return 1.65;
  if (e.kind === 'minion') {
    if (e.assetId === GHOST) return 0.58;
    if (e.assetId === GUARD) return 0.85;
    if (e.assetId === TURRET) return 0.72;
  }
  return Math.max(0.36, e.radius * 1.25);
}

const STAFF_TINTS: Readonly<Record<string, number>> = {
  fire: 0xff7a3d, ice: 0x9ef0ff, water: 0x50c7ff, lightning: 0xc29eff, arcane: 0xd984ff,
};

/** Prototype leases belong to the renderer. Actor UIDs belong to one raid. */
export class CrowdRenderer {
  private readonly models = new Map<string, Model>();
  private readonly textures = new Map<string, Sprite>();
  private readonly batches = new Map<string, EnemyBatch>();
  private readonly actors = new Map<string, Actor>();
  private readonly pending = new Map<string, { task: Promise<void>; epoch: number }>();
  private readonly failed = new Set<string>();
  private readonly live = new Map<string, Entity>();
  private readonly motion = new Map<string, Motion>();
  private readonly corpses = Array.from({ length: CORPSES }, () => new Remains());
  private readonly previousShots = new Map<string, WorldSnapshot['projectiles'][number]>();
  private readonly pendingCompile: THREE.Object3D[] = [];
  private readonly ground: Marks;
  private readonly accents: Marks;
  private readonly shards: ReturnType<typeof frostShards>;
  private readonly threads: ShoulderThreads;
  private ghosts?: GhostTrail;
  private lastFrame?: number;
  private clock = 0;
  private nextCorpse = 0;
  private pendingCast?: RenderVfxEvent;
  private castColor = 0xe8a848;
  private readonly playerFootBuf = new THREE.Vector3();
  private hasPlayerFoot = false;
  private readonly consumed = new Map<string, { x: number; z: number }>();
  private readonly awaitingFusion: string[] = [];
  private readonly dash = new Map<string, { x: number; z: number; endX: number; endZ: number; age: number }>();
  private firing = new Set<string>();
  private activeFiring = new Set<string>();
  private pendingBlink?: RenderVfxEvent;
  private epoch = 0;
  private disposed = false;
  private reduced = false;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly assets: AssetLoader,
    private readonly onError: (error: Error) => void,
    private readonly warmup: (node?: THREE.Object3D) => void,
  ) {
    this.ground = new Marks(scene, false, 3 * 112 + CORPSES + 64);
    this.accents = new Marks(scene, true, 96);
    this.shards = frostShards(scene);
    this.threads = new ShoulderThreads(scene);
  }

  setReducedMotion(reduced: boolean) { this.reduced = reduced; }

  getPlayerFootPosition(): Readonly<{ x: number; z: number }> | undefined {
    return this.hasPlayerFoot ? this.playerFootBuf : undefined;
  }

  emit(event: RenderVfxEvent) {
    if (this.disposed) return;
    if (event.kind === 'fusion_consume') {
      for (const uid of event.targetUids ?? (event.label ? [event.label] : [])) {
        this.consumed.set(uid, { x: event.endX ?? event.x, z: event.endZ ?? event.z });
        if (event.endX === null && event.endZ === null) this.awaitingFusion.push(uid);
      }
    }
    if (event.kind === 'astral_colossus_fusion') {
      for (const uid of this.awaitingFusion) this.consumed.set(uid, { x: event.x, z: event.z });
      this.awaitingFusion.length = 0;
    }
    if (event.kind === 'cast') {
      this.pendingCast = event;
      this.castColor = (event.element && STAFF_TINTS[event.element]) || event.color;
    }
    if (event.kind === 'blink') this.pendingBlink = event;
  }

  hit(event: FloatingTextEvent) {
    if (this.disposed || this.reduced || (event.kind !== 'damage' && event.kind !== 'shield' && event.kind !== 'break')) return;
    const m = this.motion.get(event.targetUid);
    if (!m) return;
    m.hitstop = Math.max(m.hitstop, event.kind === 'break' ? 0.070 : event.isCrit ? 0.030 : event.tier <= 1 ? 0.040 : 0);
    if (event.sourceX !== undefined && event.sourceZ !== undefined) {
      m.recoil(event.x - event.sourceX, event.z - event.sourceZ, event.damageType);
      return;
    }
    // Shots may already have been consumed by the simulation. Use their last
    // incoming segment, then the closest opposing actor for a melee impact.
    let dx = 0, dz = 0, nearest = Infinity;
    for (const shot of this.previousShots.values()) {
      const hostile = shot.kind === 'enemy' || shot.kind === 'boss' || shot.kind === 'environment';
      if (hostile !== (m.e.faction === 'ally')) continue;
      const x = event.x - shot.x, z = event.z - shot.z;
      const speed2 = shot.vx * shot.vx + shot.vz * shot.vz;
      if (speed2 < 0.01) continue;
      const t = clamp((x * shot.vx + z * shot.vz) / speed2, 0, 5 / 60);
      const distance = Math.hypot(x - shot.vx * t, z - shot.vz * t);
      if (distance < nearest && distance < m.e.radius + shot.radius + 0.35) {
        nearest = distance;
        dx = shot.vx; dz = shot.vz;
      }
    }
    if (!Number.isFinite(nearest)) {
      for (const { e } of this.motion.values()) {
        if (e.faction === m.e.faction || e.kind === 'pet') continue;
        const distance = Math.hypot(event.x - e.x, event.z - e.z);
        if (distance < nearest) {
          nearest = distance;
          dx = event.x - e.x; dz = event.z - e.z;
        }
      }
    }
    m.recoil(dx, dz, event.damageType);
  }

  releaseCachedBindings() {
    // Previously visible actors can have a leased model but no live instance.
    for (const model of this.models.values()) releaseContextBindings(model.scene);
  }

  async prepare(assetIds: readonly string[]) {
    const epoch = this.epoch;
    await Promise.all([...new Set([...SPRITES, ...assetIds])].map(id => this.request(id)));
    if (epoch === this.epoch) this.compileNewMaterials();
  }

  private request(id: string) {
    if (this.disposed || this.models.has(id) || this.textures.has(id) || this.failed.has(id)) return;
    const pending = this.pending.get(id);
    if (pending) {
      // A new raid can adopt an in-flight request, including its error handling.
      pending.epoch = this.epoch;
      return pending.task;
    }
    const task = this.load(id).catch(error => {
      if (this.pending.get(id)?.epoch !== this.epoch) return;
      this.failed.add(id);
      this.onError(error instanceof Error ? error : new Error('角色资源加载失败，请重试'));
      throw error;
    }).finally(() => this.pending.delete(id));
    this.pending.set(id, { task, epoch: this.epoch });
    // Frame-driven lazy loads report through onError. prepare() also propagates failure.
    void task.catch(() => {});
    return task;
  }

  private async load(id: string) {
    const sprite = SPRITES.findIndex(name => name === id);
    if (sprite >= 0) {
      const lease = await this.assets.acquireTexture(id);
      if (this.disposed) return lease.release();
      this.textures.set(id, lease);
      const uniform = ['rune', 'ember'][sprite];
      for (const layer of [this.ground, this.accents]) layer.mesh.material.uniforms[uniform].value = lease.texture;
      return;
    }
    const model = await this.assets.acquireModel(id);
    if (this.disposed) return model.release();
    try {
      const asset = this.assets.getAsset(id);
      if (asset.role === 'enemy') {
        const batch = new EnemyBatch(model.scene, id, asset, this.playerFootBuf);
        this.batches.set(id, batch);
        this.scene.add(batch.mesh);
        this.pendingCompile.push(batch.mesh);
      }
      this.models.set(id, model);
    } catch (error) {
      model.release();
      throw error;
    }
  }

  private compileNewMaterials() {
    if (!this.pendingCompile.length) return;
    for (const node of this.pendingCompile) this.warmup(node);
    this.pendingCompile.length = 0;
  }

  retry() {
    const ids = Array.from(this.failed);
    this.failed.clear();
    for (const id of ids) this.request(id);
  }

  private releaseActor(uid: string) {
    const actor = this.actors.get(uid);
    if (!actor) return;
    if (actor.kind === 'player') {
      this.ghosts?.dispose();
      this.ghosts = undefined;
    }
    actor.dispose();
    this.actors.delete(uid);
  }

  render(world: WorldSnapshot, interpolation: number, frameDt?: number, fx?: ActorEffects, cullBox?: Readonly<GroundCullBounds>) {
    if (this.disposed) return;
    const stamp = world.tick + interpolation;
    const dt = clamp(frameDt ?? (stamp - (this.lastFrame ?? stamp)) / 60, 0, 0.05);
    this.lastFrame = stamp;
    const oldClock = this.clock;
    if (!this.reduced) this.clock += dt;
    const stars = Math.floor(oldClock * 12) !== Math.floor(this.clock * 12) && !this.reduced;
    if (this.textures.size !== SPRITES.length) for (const id of SPRITES) this.request(id);
    this.live.clear();
    this.live.set(world.player.uid, world.player);
    for (const e of world.entities) this.live.set(e.uid, e);
    for (const batch of this.batches.values()) batch.beginFrame();
    this.ground.mesh.count = this.accents.mesh.count = 0;
    this.shards.clear();
    this.threads.begin(this.clock);
    this.ghosts?.update(dt, this.reduced);
    this.activeFiring.clear();

    for (const corpse of this.corpses) {
      if (!corpse.motion) continue;
      const uid = corpse.motion.e.uid;
      if (!this.live.has(uid)) continue;
      this.releaseActor(uid);
      corpse.motion = undefined;
    }
    // Detach identities before allocating replacements, even at full occupancy.
    for (const m of this.motion.values()) {
      const uid = m.e.uid;
      const e = this.live.get(uid);
      if (e?.kind === m.e.kind && e.assetId === m.e.assetId) continue;
      this.motion.delete(uid);
      const hasVisual = m.e.kind === 'enemy'
        ? this.batches.has(m.e.assetId) && inBounds(m.pose.x, m.pose.z, m.e.radius + 2, cullBox)
        : this.actors.has(uid);
      if (!e && m.e.kind !== 'player' && m.e.kind !== 'pet' && hasVisual) {
        const corpse = this.corpses[this.nextCorpse];
        this.nextCorpse = (this.nextCorpse + 1) % CORPSES;
        if (corpse.motion) this.releaseActor(corpse.motion.e.uid);
        corpse.begin(m, this.consumed.get(uid));
      } else this.releaseActor(uid);
      this.consumed.delete(uid);
    }

    // Legacy casts omit the element. Only infer it from a new matching launch,
    // never from a later hit, a field pulse or a nearby echo acting on its own.
    const cast = this.pendingCast;
    if (cast && !cast.element) {
      let best = 25 * RAD; // outer spread of a five-shot volley is 24 degrees
      for (const shot of world.projectiles) {
        if (shot.kind !== 'player' || !shot.element || !STAFF_TINTS[shot.element] || this.previousShots.has(shot.uid)) continue;
        const dx = shot.x - cast.x, dz = shot.z - cast.z;
        const speed2 = shot.vx * shot.vx + shot.vz * shot.vz;
        if (speed2 < 0.01) continue;
        const t = clamp((dx * shot.vx + dz * shot.vz) / speed2, 0, 5 / 60);
        if (Math.hypot(dx - shot.vx * t, dz - shot.vz * t) > 0.1) continue;
        const angle = Math.abs(wrap(Math.atan2(shot.vx, shot.vz) - cast.yaw));
        if (angle >= best) continue;
        this.castColor = STAFF_TINTS[shot.element];
        best = angle;
      }
    }
    this.previousShots.clear();
    for (const shot of world.projectiles) this.previousShots.set(shot.uid, shot);
    for (const e of this.live.values()) {
      let m = this.motion.get(e.uid);
      const visible = e.kind === 'player' || e.kind === 'pet'
        || inBounds(e.x, e.z, e.kind === 'enemy' ? e.radius + 1.0 : e.radius + 3.0, cullBox);
      if (!m) {
        m = new Motion(e, world.tick);
        this.motion.set(e.uid, m);
        if (visible && !this.reduced && !m.spawnProgress) {
          fx?.actorFx('rift', e.x, 0.03, e.z, e.faction === 'ally' ? 0x75f6ff : 0xc74829);
        }
      }
      if (!visible) {
        m.advanceOffscreen(e, world.tick, dt, interpolation);
        const actor = this.actors.get(e.uid);
        if (actor) actor.root.visible = false;
        continue;
      }
      const hero = e.kind === 'player';
      const blink = hero ? this.pendingBlink : undefined;
      const dx = blink?.endX != null ? blink.endX - blink.x : e.x - m.e.x;
      const dz = blink?.endZ != null ? blink.endZ - blink.z : e.z - m.e.z;
      const jumped = hero && Math.hypot(dx, dz) > 2.5;
      if (jumped && !this.reduced) this.ghosts?.cast(blink?.x ?? m.e.x, blink?.z ?? m.e.z, dx, dz, fx);
      if (!this.reduced && e.assetId === 'enemy-1_boar' && e.moveReason === 'dash' && Math.hypot(dx, dz) > 0.05) {
        const trail = this.dash.get(e.uid);
        if (trail) {
          trail.x = m.e.x;
          trail.z = m.e.z;
          trail.endX = e.x;
          trail.endZ = e.z;
          trail.age = 0;
        } else this.dash.set(e.uid, { x: m.e.x, z: m.e.z, endX: e.x, endZ: e.z, age: 0 });
      }
      m.advance(e, world.tick, dt, this.reduced, hero ? cast?.yaw : undefined, jumped || !!blink, interpolation);
      if (hero) {
        this.playerFootBuf.set(m.footX, 0, m.footZ);
        this.hasPlayerFoot = true;
        fx?.playerFoot?.(m.footX, m.footZ);
      }
      this.draw(m, stars, fx);
      if (e.kind === 'enemy' && e.freezeTint > 0 && e.ditherFade < 1) this.shards.put(e, m.pose.yaw);
    }
    this.ghosts?.sync(world, this.reduced, cullBox);
    this.pendingBlink = this.pendingCast = undefined;
    this.live.clear();
    const oldFiring = this.firing;
    this.firing = this.activeFiring;
    this.activeFiring = oldFiring;
    for (const [uid, dash] of this.dash) {
      if (this.reduced || dash.age >= 8 / 60) {
        this.dash.delete(uid);
        continue;
      }
      const dx = dash.endX - dash.x, dz = dash.endZ - dash.z;
      const yaw = Math.atan2(dx, dz), length = Math.hypot(dx, dz);
      const opacity = 0.60 * (1 - quinticSwing(dash.age / (8 / 60)));
      for (let i = 0; i < 5; i++) {
        const u = (i + 0.5) / 5;
        this.ground.put(Mark.Smear, dash.x + u * dx, 0.035, dash.z + u * dz, 0.68, 0.45 * length, opacity * u, yaw);
      }
      dash.age += dt;
    }

    for (const corpse of this.corpses) {
      if (!corpse.motion) continue;
      const visible = inBounds(corpse.motion.pose.x, corpse.motion.pose.z, corpse.motion.e.radius + 1.5, cullBox);
      if (corpse.fall(dt, visible && !this.reduced ? fx : undefined)) {
        if (visible) this.draw(corpse.motion, false);
        else {
          const actor = this.actors.get(corpse.motion.e.uid);
          if (actor) actor.root.visible = false;
        }
      } else {
        this.releaseActor(corpse.motion.e.uid);
        corpse.motion = undefined;
      }
    }
    for (const batch of this.batches.values()) batch.flush();
    this.ground.flush(this.clock);
    this.accents.flush(this.clock);
    this.shards.flush();
    this.compileNewMaterials();
  }

  private draw(m: Motion, stars: boolean, fx?: ActorEffects) {
    const { e } = m;
    const model = this.models.get(e.assetId);
    if (!model) {
      this.request(e.assetId);
      return;
    }
    if (e.kind === 'enemy') {
      const batch = this.batches.get(e.assetId);
      if (!batch) throw new Error('敌群模型类别不匹配，请重试');
      batch.push(m, this.reduced);
    } else {
      let actor = this.actors.get(e.uid);
      if (!actor) {
        actor = new Actor(model, this.assets.getAsset(e.assetId), e.kind, e.assetId, this.playerFootBuf);
        actor.root.name = e.uid;
        this.actors.set(e.uid, actor);
        this.scene.add(actor.root);
        this.pendingCompile.push(actor.root);
        if (e.kind === 'player' && actor.soles.length) {
          this.ghosts = new GhostTrail(this.scene, actor.soles[0].mesh, actor.root);
          this.pendingCompile.push(this.ghosts.mesh);
        }
      }
      actor.root.visible = true;
      actor.update(m, this.reduced, fx, this.castColor);
      if (e.kind === 'colossus' && !m.death && !m.absorbing) {
        this.threads.put(m.pose, actor.root.position.y, stars, fx);
        this.drawAttackers(m, actor.root.position.y, fx);
      }
    }
    if (!this.reduced && !m.death && !m.absorbing && m.footStrike && m.gait === Gait.March) {
      const offset = m.footStrike * e.radius * 0.42;
      fx?.actorFx('step', m.pose.x + offset * Math.cos(m.pose.yaw), 0.04, m.pose.z - offset * Math.sin(m.pose.yaw), 0xcab8a2);
    }
    if (!m.death && !m.absorbing && m.landingFx) {
      fx?.actorFx('step', m.pose.x, 0.04, m.pose.z, 0x98b89a);
    }
    if (!m.death && !m.absorbing && m.wispFx) {
      fx?.actorFx('soul', m.pose.x, m.pose.y + heightOf(e) * 0.4, m.pose.z, e.faction === 'ally' ? 0x72f4ff : 0x8eaaff);
    }
    if (!m.death && !m.absorbing && m.windupGlow > 0.1 && stars && e.faction === 'enemy') {
      const h = heightOf(e);
      const sx = m.pose.x + Math.sin(m.pose.yaw) * e.radius;
      const sz = m.pose.z + Math.cos(m.pose.yaw) * e.radius;
      fx?.actorFx('soul', sx, m.pose.y + h * 0.55, sz, e.assetId === GHOST ? 0xc07dff : 0xff3b24);
    }
    this.decorate(m);
  }

  private drawAttackers(m: Motion, rootY: number, fx?: ActorEffects) {
    const { e, pose: p } = m;
    const aims = e.attackerAims;
    if (!aims?.length) return;
    for (let i = 0; i < aims.length; i++) {
      const aim = aims[i];
      const mount = p.yaw + i * Math.PI / 2;
      const x = p.x + 0.95 * Math.sin(mount), z = p.z + 0.95 * Math.cos(mount);
      const dx = Math.sin(aim.yaw), dz = Math.cos(aim.yaw);
      this.ground.put(Mark.Aim, x + 0.45 * dx, 0.045, z + 0.45 * dz, 0.32, 0.90,
        aim.firing ? 0.90 : 0.48, aim.yaw);
      if (aim.firing) {
        this.activeFiring.add(aim.uid);
        if (!this.reduced && !this.firing.has(aim.uid))
          fx?.actorFx('staff', x + 0.45 * dx, rootY + 1.59, z + 0.45 * dz, 0x7edfff, dx, dz);
      }
    }
  }

  private decorate(m: Motion) {
    if (m.absorbing) return;
    const { e, pose: p } = m;
    const { assetId } = e;
    const alpha = (1 - clamp(e.ditherFade, 0, 1)) * (1 - m.death);
    const r = Math.max(0.24, e.radius, heightOf(e) * 0.3);
    const fade = 1 / (1 + 1.5 * Math.max(0, p.y));
    this.ground.put(Mark.Shadow, p.x, 0.012, p.z, 1.48 * r * p.sx, 1.32 * r * p.sx, alpha * fade * 0.92);
    if (m.death) return;
    if (m.spawnProgress < 1) {
      const gap = 1 - smooth(m.spawnProgress);
      this.ground.put(e.faction === 'ally' ? Mark.AllyRift : Mark.Rift, p.x, .023, p.z, 1.75 * r, 1.28 * r, gap * .42);
    }
    if (e.kind === 'enemy' || e.kind === 'boss') {
      const winding = e.animState === 'windup';
      const affixes = e.eliteAffixes ?? NO_AFFIXES;
      for (let i = 0; i < Math.min(3, affixes.length); i++) {
        const mode = AFFIX_MARKS[affixes[i]];
        if (mode === undefined) continue;
        const a = (i - (affixes.length - 1) / 2) * 0.72;
        this.ground.put(mode, p.x + Math.sin(a) * r * 1.15, 0.037, p.z + Math.cos(a) * r * 1.15, 0.44, 0.44, alpha * 0.85);
      }
      const span = r * (e.kind === 'boss' ? 1.88 : e.isElite ? (winding ? 1.92 : 1.72) : (winding ? 1.68 : 1.48));
      if (e.isElite) {
        const eliteAura = e.eliteTint === 0x9ddfff || affixes.includes('frozen') ? Mark.Frost
          : e.eliteTint === 0xff8a55 || affixes.includes('molten') ? Mark.Molten
          : e.eliteTint === 0xbf91ff || affixes.includes('arcane') ? Mark.Void : undefined;
        if (eliteAura !== undefined) {
          this.ground.put(eliteAura, p.x, 0.021, p.z, span * 1.06, span * 1.06, alpha * 0.34, p.yaw);
        }
      }
      const strength = winding ? 0.65 : e.kind === 'boss' ? 0.54 : e.isElite ? 0.42 : 0.20;
      this.ground.put(Mark.Threat, p.x, 0.024, p.z, span, span, alpha * strength, p.yaw);
    }
    // The player's anchor has its own pass above hazards in VfxManager.
    if (e.faction !== 'ally' || e.kind === 'pet' || e.kind === 'player') return;
    const size = ringRadius(e) / 0.78;
    const style = e.kind === 'colossus' ? Mark.Colossus : assetId === TURRET ? Mark.Pedestal : Mark.Ally;
    const allyAlpha = e.kind === 'colossus' ? 0.62 : assetId === TURRET ? 0.45 : 0.36;
    this.ground.put(style, p.x, 0.032, p.z, size, size, alpha * allyAlpha, p.yaw);
    if (e.kind === 'minion' && assetId === IMP) {
      const h = e.height;
      this.accents.put(Mark.Ember, p.x, p.y + h * p.sy * 1.13, p.z, h * 0.34,
        h * (0.5 + Math.sin(this.clock * 6) * 0.06), alpha);
      if (h <= 0.65) {
        for (let sign = -1; sign <= 1; sign += 2) {
          const trailX = p.x + h * (0.32 * sign * Math.cos(p.yaw) - 0.47 * Math.sin(p.yaw));
          const trailZ = p.z - h * (0.32 * sign * Math.sin(p.yaw) + 0.47 * Math.cos(p.yaw));
          this.accents.put(Mark.Ember, trailX, p.y + h * 0.56, trailZ, h * 0.23, h * 0.44, alpha);
        }
      }
    }
  }

  reset() {
    this.epoch++;
    this.lastFrame = undefined;
    this.clock = this.nextCorpse = 0;
    this.pendingCast = this.pendingBlink = undefined;
    this.castColor = 0xe8a848;
    this.motion.clear();
    this.hasPlayerFoot = false;
    this.consumed.clear();
    this.awaitingFusion.length = 0;
    this.dash.clear();
    this.firing.clear();
    this.activeFiring.clear();
    this.previousShots.clear();
    this.pendingCompile.length = 0;
    this.threads.begin(0);
    this.ghosts?.dispose();
    this.ghosts = undefined;
    for (const corpse of this.corpses) corpse.motion = undefined;
    this.failed.clear();
    this.live.clear();
    for (const actor of this.actors.values()) actor.dispose();
    this.actors.clear();
    for (const batch of this.batches.values()) batch.clear();
    this.ground.mesh.count = this.accents.mesh.count = 0;
    this.ground.mesh.visible = this.accents.mesh.visible = false;
    this.shards.clear();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.reset();
    this.pending.clear();
    for (const batch of this.batches.values()) batch.dispose();
    this.batches.clear();
    for (const layer of [this.ground, this.accents]) {
      layer.mesh.count = 0;
      for (const name of ['rune', 'ember']) layer.mesh.material.uniforms[name].value = null;
    }
    for (const model of this.models.values()) model.release();
    for (const sprite of this.textures.values()) sprite.release();
    this.models.clear();
    this.textures.clear();
    this.pendingCompile.length = 0;
    this.ground.dispose();
    this.accents.dispose();
    this.shards.dispose();
    this.threads.dispose();
  }
}
