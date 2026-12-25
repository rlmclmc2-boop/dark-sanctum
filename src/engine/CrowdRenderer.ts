import * as THREE from 'three';
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { FloatingTextEvent, RenderEntitySnapshot as Entity, RenderVfxEvent, V2Asset, WorldSnapshot } from '../types/game';
import type { AssetLoader } from './AssetLoader';
import { releaseContextBindings } from './SceneManager';

type Model = Awaited<ReturnType<AssetLoader['acquireModel']>>;
type Sprite = Awaited<ReturnType<AssetLoader['acquireTexture']>>;
type Slot = { batch: EnemyBatch; index: number };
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

interface ActorEffects {
  actorFx(kind: 'step' | 'soul' | 'tear' | 'staff' | 'rift' | 'star',
    x: number, y: number, z: number, color: number, dx?: number, dz?: number): void;
}

const enum Gait { Mage, Pet, Leap, Sprint, Spirit, March, Trot, Satellite }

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
    case TURRET: case 'enemy-feather-flock': return Gait.Spirit;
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
  speedXZ = 0;
  turnRate = 0;
  runCycle = 0;
  castPulse = 0;
  castYaw = 0;
  hitRecoil = 0;
  spawnProgress = 0;
  clock = 0;
  run = 0;
  tailWave = 0;
  cast = 0;
  death = 0;
  burn = 0;
  staffFlash = false;
  footStrike = 0;
  private pushX = 0;
  private pushZ = 0;
  private velocity = 0;
  private yaw: number;

  constructor(public e: Entity, private tick: number) {
    this.yaw = this.castYaw = e.yaw;
    this.gait = gaitOf(e);
    this.strideLength = [2.65, 2.25, e.kind === 'minion' ? 2.6 : 1.24, 2.1, 2,
      Math.min(3.2, heightOf(e) * 0.94), 1.36, 2][this.gait];
    this.spawnProgress = e.kind === 'player' || e.kind === 'pet' ? 1 : 0;
    // Decorrelate idle poses without consuming simulation RNG.
    for (let i = 0; i < e.uid.length; i++) this.clock = (this.clock * 31 + e.uid.charCodeAt(i)) % 997;
    this.clock *= 0.021;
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

  advance(e: Entity, tick: number, dt: number, reduced: boolean, casting?: number, blink = false) {
    const prev = this.e;
    const distance = blink ? 0 : Math.hypot(e.x - prev.x, e.z - prev.z);
    const frozen = e.freezeTint > 0.5;
    const elapsed = tick - this.tick;
    if (elapsed > 0) this.velocity = Math.min(16, distance * 60 / elapsed);
    const smoothSpeed = 1 - Math.exp(-dt * 20);
    this.speedXZ = lerp(this.speedXZ, this.velocity, smoothSpeed);
    const turn = wrap(e.yaw - this.yaw) * (1 - Math.exp(-dt * 22));
    this.yaw = reduced ? e.yaw : this.yaw + turn;
    this.turnRate = lerp(this.turnRate, dt > 0 ? turn / dt : 0, smoothSpeed);
    this.clock += frozen || reduced ? 0 : dt;
    this.run = reduced || frozen ? 0 : saturate(this.speedXZ / (this.gait === Gait.Mage ? 3.4 : 1.18));
    const strikePhase = this.gait === Gait.March ? Math.PI / 2 : 0;
    const oldStep = Math.floor((this.runCycle + strikePhase) / Math.PI);
    if (!frozen && !reduced) this.runCycle += TAU * distance / this.strideLength;
    const step = Math.floor((this.runCycle + strikePhase) / Math.PI);
    this.footStrike = step === oldStep || !this.run ? 0 : step % 2 ? -1 : 1;
    this.runCycle %= TAU;
    // Pulse at ignition and again at peak extension on the moving socket.
    this.staffFlash = !reduced && e.kind === 'player' && this.castPulse > 0.20 && this.castPulse - dt <= 0.20;
    this.castPulse = Math.max(0, this.castPulse - dt);
    this.hitRecoil = Math.max(0, this.hitRecoil - dt);
    if (casting !== undefined || (e.animState === 'attack' && prev.animState !== 'attack' && this.castPulse < 0.18)) {
      this.castYaw = casting ?? e.yaw;
      this.castPulse = 0.26;
      this.staffFlash = !reduced && e.kind === 'player';
    }
    if (e.hitFlash > prev.hitFlash && this.hitRecoil < 0.12) this.recoil(0, 0);
    this.spawnProgress = reduced ? 1 : Math.min(1, this.spawnProgress + dt / 0.30);
    this.tick = tick;
    this.e = e;
    this.animate(reduced, frozen);
  }

  private animate(reduced: boolean, frozen: boolean) {
    const { e, pose: p, run, runCycle: phase, clock } = this;
    const h = heightOf(e);
    const sinYaw = Math.sin(this.yaw), cosYaw = Math.cos(this.yaw);
    const bank = clamp(this.turnRate * 0.024, -0.16, 0.16);
    const windup = e.animState === 'windup' ? smooth(saturate(e.animPhase)) : 0;
    const release = 1 - this.castPulse / 0.26;
    this.cast = reduced || frozen ? 0 : smooth(saturate((release + 0.10) / 0.32)) * (1 - smooth(saturate((release - 0.24) / 0.76)));
    const thrust = this.cast;
    const stride = Math.sin(phase), arc = Math.abs(stride);
    this.tailWave = 0;
    p.x = e.x; p.y = 0; p.z = e.z;
    p.yaw = this.yaw;
    p.pitch = p.roll = 0;
    p.sx = p.sy = 1;
    if (reduced) {
      if (this.gait === Gait.Spirit) p.y = 0.32;
      return;
    }
    let lunge = 0;
    switch (this.gait) {
      case Gait.Mage:
        p.roll = -bank * run;
        p.y = 0.10 * stride * stride * run + (1 - run) * 0.0125 * (1 + Math.sin(clock * 2.7));
        break;
      case Gait.Pet:
        p.roll = -bank * 0.7 * run;
        p.y = 0.12 * run * Math.max(0, stride);
        break;
      case Gait.Leap: {
        const cycle = phase / TAU;
        const air = saturate((cycle - 0.14) / 0.70);
        const leap = 4 * air * (1 - air);
        const squash = cycle < 0.14 ? (1 - smooth(cycle / 0.14)) : smooth(saturate((cycle - 0.84) / 0.16));
        p.y = 0.42 * leap * run;
        p.sy += (0.22 * leap - 0.32 * squash) * run + 0.04 * Math.sin(clock * 4) * (1 - run) - windup * 0.23;
        p.sx = 1 / Math.sqrt(p.sy) + 0.067 * squash * run;
        p.pitch = run * (air - 0.5) * leap * 0.55 + thrust * 0.32;
        lunge = thrust * 0.14;
        break;
      }
      case Gait.Sprint:
        p.pitch = 0.32 * Math.cos(phase) * run + 0.24 * windup + 0.42 * thrust;
        p.roll = -bank * run;
        p.y = 0.22 * Math.max(0, stride) * run;
        p.sy -= 0.16 * windup + 0.11 * thrust;
        lunge = 0.2 * thrust - 0.085 * windup;
        break;
      case Gait.Spirit:
        p.y = 0.34 + 0.28 * Math.sin(clock * 3.5);
        p.roll = -bank * 1.6 + 0.09 * Math.sin(clock * 2.9);
        p.pitch = 0.17 * run - 0.26 * windup + 0.27 * thrust;
        this.tailWave = frozen ? 0 : 1;
        break;
      case Gait.March:
        p.roll = 0.18 * stride * run;
        p.y = 0.14 * run * (1 - Math.pow(arc, 4));
        p.pitch = 0.08 * run - 0.38 * windup + 0.44 * thrust;
        p.sx = p.sy = 1 + 0.12 * windup;
        p.sy -= 0.105 * run * Math.pow(arc, 6) + 0.15 * thrust;
        lunge = -0.09 * windup + 0.18 * thrust;
        if (e.animState === 'stagger' && !frozen) { p.pitch = 0.31; p.sy *= 0.86; }
        break;
      case Gait.Trot:
        p.y = 0.16 * run * arc;
        p.roll = -bank + 0.15 * stride * run;
        p.pitch = 0.17 * run - 0.33 * windup + 0.39 * thrust;
        p.yaw += 0.18 * stride * run + 0.25 * windup - 0.22 * thrust;
        lunge = 0.18 * thrust - 0.055 * windup;
        break;
      case Gait.Satellite:
        p.x += 0.15 * Math.sin(clock * 2.7);
        p.z += 0.15 * Math.cos(clock * 2.7);
        p.y = 0.24 + 0.18 * Math.sin(clock * 4.2);
        p.roll = 0.17 * Math.sin(clock * 3);
        p.pitch = -0.26 * windup + 0.36 * thrust;
        break;
    }
    const u = this.hitRecoil / 0.18;
    const kick = Math.sin(u * 2.72) * u * 1.56;
    const compression = kick * 0.19 * Math.cos((1 - u) * Math.PI * 1.45);
    p.pitch += (this.pushX * sinYaw + this.pushZ * cosYaw) * kick * 0.32;
    p.roll -= (this.pushX * cosYaw - this.pushZ * sinYaw) * kick * 0.32;
    p.sx *= 1 + compression * 0.5;
    p.sy *= 1 - compression;
    p.x += sinYaw * lunge * h + this.pushX * kick * 0.17;
    p.z += cosYaw * lunge * h + this.pushZ * kick * 0.17;
    const rise = 1 - smooth(this.spawnProgress);
    p.y -= rise * (p.y + 0.88 * h);
    p.sy *= 1 + 0.12 * Math.sin(this.spawnProgress * Math.PI);
  }
}

// Ground the rotated model before adding the explicit airborne height. Normalized
// vertex positions are shared, preserving the real contact point on uneven models.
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

function measure(root: THREE.Object3D) {
  root.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(root, true);
  const height = bounds.max.y - bounds.min.y;
  if (!(height > 0 && Number.isFinite(height))) throw new Error('模型高度无效，请重试');
  return { foot: bounds.min.y, height };
}

function upload(attribute: THREE.BufferAttribute, count: number) {
  if (!count) return;
  attribute.clearUpdateRanges();
  attribute.addUpdateRange(0, count * attribute.itemSize);
  attribute.needsUpdate = true;
}

// Per-batch or per-actor uniforms live for the entire model lifetime.
function surface(source: THREE.Material, asset: V2Asset, state?: THREE.Vector4, bodyHeight = 1, motion?: THREE.Vector4) {
  if (!(source instanceof THREE.MeshStandardMaterial)) throw new Error('角色材质无效，请重试');
  const mat = source.clone();
  mat.metalness = asset.pbr?.metallicFactor ?? (source.metalness < 1 ? source.metalness : 0.02);
  mat.roughness = THREE.MathUtils.clamp(asset.pbr?.roughnessFactor ?? source.roughness ?? 0.72, 0.25, 1);
  mat.envMapIntensity = 0.65;
  mat.customProgramCacheKey = () => state ? 'ds_actor_pose_v3' : 'ds_enemy_instances_v3';
  mat.onBeforeCompile = shader => {
    if (state) {
      shader.uniforms.uActor = { value: state };
      shader.uniforms.uMotion = { value: motion };
      shader.uniforms.uBodyHeight = { value: bodyHeight };
    }
    const input = state ? 'uniform vec4 uActor, uMotion; uniform float uBodyHeight;\n' : `
      attribute float yaw, animPhase, hitFlash, freezeTint, ditherFade;
      attribute vec3 gait;
    `;
    const pose = state ? `
      vActor = uActor;
      vBody = position / uBodyHeight;
      vDeath = uMotion.zw;
      float wave = sin(uMotion.x * 5.8 + vBody.y * 8.0) * uMotion.y;
      transformed.z += wave * uBodyHeight * 0.15 * (1.0 - smoothstep(0.0, 0.68, vBody.y));
    ` : `
      vActor = vec4(hitFlash, freezeTint, ditherFade, 0.0);
      vBody = position;
      vDeath = gait.yz;
      float wave = sin(animPhase * 5.8 + position.y * 8.0 + yaw * 0.28);
      transformed.x += gait.x * wave * 0.17 * (1.0 - smoothstep(0.0, 0.68, position.y));
    `;
    const varying = 'flat varying vec4 vActor; flat varying vec2 vDeath; varying vec3 vBody;\n';
    shader.vertexShader = varying + input + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      ${pose}
    `);
    shader.fragmentShader = varying + `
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
        if (noise < vActor.z) discard;
        float burnEdge = 0.0;
        if (vDeath.x > 0.0) {
          float density = ashFbm(vBody * 6.8 - vec3(0.0, vDeath.x*1.5, 0.0));
          float frontier = 0.76*density + 0.24*vBody.y - smoothstep(0.10,1.0,vDeath.x);
          if (frontier < 0.0) discard;
          burnEdge = (1.0-smoothstep(0.0,0.125,frontier)) * smoothstep(0.05,0.3,vDeath.x);
        }
      `)
      .replace('#include <opaque_fragment>', `
        float edge = pow(1.0 - abs(dot(normal, normalize(vViewPosition))), 2.0);
        if (vActor.w == 2.0) {
          float luma = dot(outgoingLight, vec3(0.213, 0.715, 0.072));
          outgoingLight = mix(outgoingLight, vec3(1.0, 0.95, 0.85) * (0.04 + 1.15 * luma), 0.78);
        }
        vec3 ice = outgoingLight * vec3(0.42, 0.85, 1.18) + vec3(0.04, 0.24, 0.48) * (0.32 + edge);
        outgoingLight = mix(outgoingLight, ice, vActor.y);
        outgoingLight *= 1.0 + 1.65 * vActor.x;
        outgoingLight += (vec3(0.145, 0.128, 0.11) + 0.44 * edge) * vActor.x;
        // Ally edge and the etched armour are composited after hit and ice tint.
        if (vActor.w > 0.0) outgoingLight += vec3(0.05, 0.65, 1.1) * (0.018 + edge * 0.76);
        if (vActor.w >= 3.0) {
          vec2 glyph = vec2(abs(vBody.z), vBody.y);
          float chest = abs(glyph.x + abs(glyph.y - 0.57) * 0.62 - 0.097);
          float shoulder = abs(abs(glyph.x - 0.213) + abs(glyph.y - 0.68) - 0.068);
          float cut = 1.0 - smoothstep(0.007, 0.017, min(chest, shoulder));
          outgoingLight += cut * mix(vec3(0.11,0.85,1.4), vec3(1.4,0.84,0.24), step(chest,shoulder));
        }
        if (vDeath.x > 0.0) {
          vec3 coal = vDeath.y < 0.5 ? vec3(3.6,0.48,0.045)
                    : vDeath.y < 1.5 ? vec3(0.26,1.7,3.1) : vec3(1.17,0.39,3.2);
          outgoingLight *= 1.0 - smoothstep(0.14,0.88,vDeath.x)*0.86;
          outgoingLight += burnEdge * coal + 0.7 * pow(burnEdge, 4.0);
        }
        #include <opaque_fragment>
      `);
  };
  return mat;
}

/** One draw per regular assetId, including all its elite tints. */
class EnemyBatch {
  readonly uids: string[] = [];
  readonly mesh: THREE.InstancedMesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  private readonly fields: Record<string, THREE.InstancedBufferAttribute> = {};
  private readonly buffers: THREE.InstancedBufferAttribute[];

  constructor(source: THREE.Group, readonly id: string, asset: V2Asset) {
    const { foot, height } = measure(source);
    const parts: THREE.Mesh[] = [];
    source.traverse(node => { if (node instanceof THREE.Mesh) parts.push(node); });
    const part = parts[0];
    if (parts.length !== 1 || Array.isArray(part.material)) throw new Error('敌群模型批次无效，请重试');
    const material = surface(part.material, asset);
    // The batch owns its attribute storage. The prototype may also be a summon.
    const geometry = part.geometry.clone().applyMatrix4(part.matrixWorld);
    geometry.rotateY(STATIC_FORWARD).translate(0, -foot, 0).scale(1 / height, 1 / height, 1 / height);
    for (const key of ['yaw', 'animPhase', 'hitFlash', 'freezeTint', 'ditherFade', 'gait']) {
      const size = key === 'gait' ? 3 : 1;
      const attr = new THREE.InstancedBufferAttribute(new Float32Array(ENEMIES * size), size);
      this.fields[key] = attr;
      geometry.setAttribute(key, attr);
    }
    this.mesh = new THREE.InstancedMesh(geometry, material, ENEMIES);
    this.mesh.name = 'crowd/' + id;
    this.mesh.count = 0;
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(3 * ENEMIES), 3);
    this.buffers = [this.mesh.instanceMatrix, this.mesh.instanceColor, ...Object.values(this.fields)];
    for (const buffer of this.buffers) buffer.setUsage(THREE.DynamicDrawUsage);
  }

  add(uid: string): Slot {
    const index = this.uids.length;
    if (index >= ENEMIES) throw new Error('敌群数量超出战场上限');
    this.uids.push(uid);
    this.mesh.count = this.uids.length;
    return { batch: this, index };
  }

  remove(index: number, slots: Map<string, Slot>) {
    const last = this.uids.length - 1;
    slots.delete(this.uids[index]);
    if (index !== last) {
      const moved = this.uids[last];
      this.uids[index] = moved;
      slots.get(moved)!.index = index;
      for (const buffer of this.buffers) buffer.copyAt(index, buffer, last);
    }
    this.uids.pop();
    this.mesh.count = last;
  }

  clear() {
    this.uids.length = 0;
    this.mesh.count = 0;
  }

  update(i: number, motion: Motion, reduced: boolean) {
    const { e, pose: p } = motion;
    const h = heightOf(e);
    const floor = contactOffset(this.mesh.geometry.attributes.position.array, p, h);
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
  }

  flush() {
    for (const buffer of this.buffers) upload(buffer, this.mesh.count);
    this.mesh.computeBoundingBox();
    this.mesh.computeBoundingSphere();
    // The spirit's lower silhouette extends beyond the CPU-side bounds.
    if (this.mesh.count) {
      this.mesh.boundingBox!.expandByScalar(0.36);
      this.mesh.boundingSphere!.radius += 0.36;
    }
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
  const buffer = Float32Array.from(data);
  supportCache.set(model, buffer);
  return buffer;
}

type Joint = { bone: THREE.Bone; bind: THREE.Quaternion; position: THREE.Vector3; scale: THREE.Vector3 };

// The runtime mage and six pets carry bind poses but no animation clips.
class Actor {
  readonly root = new THREE.Group();
  private readonly body = new THREE.Group();
  private readonly state = new THREE.Vector4();
  private readonly animation = new THREE.Vector4();
  private readonly materials: THREE.Material[] = [];
  private readonly bones: Joint[] = [];
  readonly soles: { mesh: THREE.SkinnedMesh; indices: number[] }[] = [];
  private readonly foot: number;
  private readonly height: number;
  private readonly support?: Float32Array;
  private staffTip?: { mesh: THREE.SkinnedMesh; index: number };
  private staffHand = 'Hand_R';
  readonly attackSocket = new THREE.Object3D();

  constructor(model: Model, asset: V2Asset, readonly kind: Entity['kind'], readonly id: string) {
    const skin = kind === 'player' || kind === 'pet';
    const clone = skin ? cloneSkeleton(model.scene) : model.scene.clone(true);
    const measured = measure(clone);
    this.foot = measured.foot;
    this.height = measured.height;
    if (!skin) this.support = supportVertices(model.scene, this.foot, this.height);
    this.state.w = kind === 'colossus' ? 4 : kind === 'minion' ?
      (id === GUARD ? 3 : id === GHOST ? 2 : 1) : kind === 'player' ? 1 : 0;
    const own = (source: THREE.Material) => {
      const material = surface(source, asset, this.state, this.height, this.animation);
      if (this.state.w >= 3) material.color.multiply(new THREE.Color(0x86bfd8));
      this.materials.push(material);
      return material;
    };
    let tipHeight = -Infinity;
    clone.traverse(node => {
      if (node instanceof THREE.Bone) this.bones.push({ bone: node, bind: node.quaternion.clone(),
        position: node.position.clone(), scale: node.scale.clone() });
      if (!(node instanceof THREE.Mesh)) return;
      node.material = Array.isArray(node.material) ? node.material.map(own) : own(node.material);
      if (!(node instanceof THREE.SkinnedMesh)) return;
      const indices: number[] = [];
      const { position, skinIndex, skinWeight } = node.geometry.attributes;
      for (let i = 0; i < position.count; i++) {
        node.getVertexPosition(i, point).applyMatrix4(node.matrixWorld);
        if (point.y <= this.foot + this.height * 0.14) indices.push(i);
        if (kind !== 'player' || point.y <= tipHeight) continue;
        // The production mage has the weapon rigidly weighted to Hand_L. Read
        // the weights so the socket also follows a re-export with mirrored names.
        for (let j = 0; j < 4; j++) {
          if (skinWeight.getComponent(i, j) < 0.5) continue;
          const hand = node.skeleton.bones[skinIndex.getComponent(i, j)].name;
          if (hand !== 'Hand_L' && hand !== 'Hand_R') continue;
          this.staffHand = hand;
          this.staffTip = { mesh: node, index: i };
          tipHeight = point.y;
        }
      }
      this.soles.push({ mesh: node, indices });
    });
    this.attackSocket.name = kind + '/attack';
    this.body.add(clone);
    this.body.rotation.y = skin ? 0 : STATIC_FORWARD;
    this.root.add(this.body, this.attackSocket);
  }

  private mage(bone: THREE.Bone, m: Motion, side: number) {
    const { run, runCycle, cast, clock, castPulse } = m;
    const breath = Math.sin(clock * 2.7);
    const swing = Math.cos(runCycle) * run;
    const leg = swing * side;
    const recovery = Math.max(0, -side * Math.sin(runCycle)) * run;
    const staff = this.staffHand.endsWith(side > 0 ? 'L' : 'R');
    const float = Math.sin(clock * 2.1 + 0.4) * (1 - run);
    const release = 1 - castPulse / 0.26;
    const recoil = Math.sin(Math.PI * saturate((release - 0.32) / 0.68));
    switch (bone.name) {
      case 'Hips':
        bone.position.y += m.pose.y * this.height / 1.85;
        bone.rotateY(0.105 * swing).rotateZ(0.05 * leg);
        break;
      case 'Thigh_L': case 'Thigh_R': bone.rotateX(-0.78 * leg); break;
      case 'Shin_L': case 'Shin_R': bone.rotateX(0.90 * recovery); break;
      case 'Foot_L': case 'Foot_R': bone.rotateX(0.41 * leg - 0.40 * recovery); break;
      case 'Spine':
        bone.rotateX(0.125 * run + 0.075 * cast - 0.06 * recoil).rotateY(-0.12 * swing);
        break;
      case 'Chest':
        bone.scale.multiplyScalar(1 + 0.021 * breath);
        bone.rotateX(0.075 * run + 0.038 * breath + 0.115 * cast - 0.13 * recoil);
        bone.rotateY(-0.125 * swing + cast * (0.29 + clamp(wrap(m.castYaw - m.pose.yaw), -0.68, 0.68)));
        break;
      case 'Neck': bone.rotateX(-0.095 * run - 0.09 * cast); break;
      case 'Head':
        bone.rotateY(0.17 * Math.sin(clock * 1.22) * (1 - run) - 0.13 * cast + 0.07 * swing);
        bone.rotateZ(0.034 * Math.sin(clock * 1.76));
        break;
      case 'Shoulder_R': case 'Shoulder_L':
        bone.rotateX(cast * (staff ? 0.18 : 0.27));
        break;
      case 'UpperArm_L': case 'UpperArm_R':
        bone.rotateZ(side * (0.30 + (staff ? -0.085 : 0.08) * float - 0.19 * cast));
        bone.rotateX((-0.52 * leg + (staff ? 0.09 : -0.07) * float) * (1 - cast) + cast * (staff ? 0.64 : 0.86));
        break;
      case 'ForeArm_L': case 'ForeArm_R':
        bone.rotateX(0.22 * run - 0.20 * leg + 0.37 * cast - 0.12 * recoil);
        break;
      case 'Hand_L': case 'Hand_R':
        bone.rotateX((staff ? 0.12 : -0.08) * float - 0.21 * cast + 0.14 * leg);
        break;
    }
  }

  private pet(bone: THREE.Bone, m: Motion, side: number) {
    const { runCycle, clock, run } = m;
    const stride = run * Math.sin(runCycle + side * 0.22);
    const bound = run * Math.cos(runCycle);
    const breath = Math.sin(clock * 3.55);
    switch (bone.name) {
      case 'Body': bone.rotateX(0.22 * bound); break;
      case 'Chest':
        bone.scale.multiplyScalar(1 + 0.028 * breath);
        bone.rotateX(0.035 * breath + 0.10 * stride);
        break;
      case 'Neck': bone.rotateX(-0.12 * bound); break;
      case 'Head':
        bone.rotateZ(0.105 * Math.sin(clock * 1.94));
        bone.rotateY(0.16 * Math.sin(clock * 1.45) * (1 - run));
        break;
      case 'EarL': case 'EarR': {
        const flick = Math.pow(Math.max(0, Math.sin(2.7 * clock + side * 0.35)), 14);
        bone.rotateZ(side * (0.32 * flick + 0.12 * bound)).rotateX(0.13 * stride);
        break;
      }
      case 'ShoulderL': case 'ShoulderR': bone.rotateX(-0.65 * stride); break;
      case 'HipL': case 'HipR': bone.rotateX(0.65 * stride); break;
      case 'ElbowL': case 'ElbowR': bone.rotateX(0.67 * Math.max(0, bound)); break;
      case 'KneeL': case 'KneeR': bone.rotateX(-0.68 * Math.max(0, -bound)); break;
      case 'ForeL': case 'ForeR': bone.rotateX(0.31 * stride); break;
      case 'HindL': case 'HindR': bone.rotateX(-0.31 * stride); break;
      case 'Tail': bone.rotateY(0.55 * Math.sin(clock * 5.1)).rotateX(0.14 + run * 0.26 + 0.18 * bound); break;
      case 'TailTip': bone.rotateY(0.66 * Math.sin(clock * 5.1 - 1.28)).rotateX(0.23 + 0.23 * stride); break;
    }
  }

  update(m: Motion, reduced: boolean, fx?: ActorEffects) {
    const { e, pose: p } = m;
    const h = heightOf(e);
    const factor = h / this.height;
    this.state.set(reduced ? 0.2 * e.hitFlash : m.death ? 0 : e.hitFlash, e.freezeTint, e.ditherFade, this.state.w);
    this.animation.set(m.clock, m.tailWave, m.death, m.burn);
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
    for (const { bone, bind, position, scale } of this.bones) {
      bone.quaternion.copy(bind);
      bone.position.copy(position);
      bone.scale.copy(scale);
      if (reduced) continue;
      const side = bone.name.endsWith('L') ? 1 : -1;
      if (this.kind === 'player') this.mage(bone, m, side);
      else this.pet(bone, m, side);
    }
    // Solve contact in world metres after skinning. Preserve the deliberate
    // flight arc (p.y) instead of re-pinning both feet on every frame.
    this.root.updateMatrixWorld(true);
    let bottom = Infinity;
    for (const { mesh, indices } of this.soles) {
      for (const i of indices) {
        mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld);
        bottom = Math.min(bottom, point.y);
      }
    }
    const correction = Number.isFinite(bottom) ? p.y - bottom : 0;
    this.root.position.y += correction;
    if (m.footStrike && this.kind === 'player' && fx) {
      const joint = this.bones.find(({ bone }) => bone.name === (m.footStrike > 0 ? 'Foot_L' : 'Foot_R'));
      if (joint) {
        point.setFromMatrixPosition(joint.bone.matrixWorld);
        fx.actorFx('step', point.x, 0.035, point.z, 0xb09a84);
      }
    }
    if (m.staffFlash && this.staffTip && fx) {
      const { mesh, index } = this.staffTip;
      mesh.getVertexPosition(index, point).applyMatrix4(mesh.matrixWorld);
      fx.actorFx('staff', point.x, point.y + correction, point.z, 0xffdf86, Math.sin(m.castYaw), Math.cos(m.castYaw));
    }
  }

  dispose() {
    this.root.removeFromParent();
    for (const { mesh } of this.soles) mesh.skeleton.dispose();
    for (const material of this.materials) material.dispose();
  }
}

// Freeze the last skinned pose once per dash. Three copies share one geometry
// and one draw call, with no copied skeletons or new materials on blink.
class GhostTrail {
  private readonly mesh: THREE.InstancedMesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private age = 1;
  constructor(scene: THREE.Scene, private readonly source: THREE.SkinnedMesh) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(
      new Float32Array(source.geometry.attributes.position.count * 3), 3).setUsage(THREE.DynamicDrawUsage));
    if (source.geometry.index) geometry.setIndex(source.geometry.index.clone());
    const material = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, toneMapped: false, blending: THREE.AdditiveBlending,
      uniforms: { age: { value: 0 } },
      vertexShader: `
        varying vec3 eye;
        flat varying float layer;
        void main() {
          layer = float(gl_InstanceID);
          vec4 view = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
          eye = view.xyz;
          gl_Position = projectionMatrix * view;
        }`,
      fragmentShader: `
        uniform float age;
        varying vec3 eye;
        flat varying float layer;
        void main() {
          vec3 n = normalize(cross(dFdx(eye), dFdy(eye)));
          float rim = pow(1.0 - abs(dot(n,normalize(eye))), 1.8);
          float fade = pow(max(0.0, 1.0 - age / (0.23 + layer * 0.055)), 1.62);
          vec3 col = mix(vec3(0.012,0.51,0.88),vec3(1.0,0.62,0.11),smoothstep(.34,.91,rim));
          gl_FragColor = vec4(col, (0.105+0.49*rim)*fade);
          #include <colorspace_fragment>
        }`,
    });
    this.mesh = new THREE.InstancedMesh(geometry, material, 3);
    this.mesh.name = 'crowd/blink';
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.renderOrder = 4;
    scene.add(this.mesh);
  }

  cast(x: number, z: number, dx: number, dz: number, fx?: ActorEffects) {
    const pos = this.mesh.geometry.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      this.source.getVertexPosition(i, point).applyMatrix4(this.source.matrixWorld);
      pos.setXYZ(i, point.x, point.y, point.z);
    }
    pos.needsUpdate = true;
    for (let i = 0; i < 3; i++) this.mesh.setMatrixAt(i, transform.makeTranslation(dx * i / 3, 0, dz * i / 3));
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.count = 3;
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
    this.age += dt;
    if (reduced || this.age >= 0.34) this.mesh.count = 0;
    this.mesh.material.uniforms.age.value = this.age;
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.mesh.dispose();
  }
}

const SPRITES = ['vfx_tex_arcane_rune', 'vfx_tex_fire_ember'] as const;
const enum Mark { Shadow, Ally, Colossus, Pedestal, Frost, Molten, Void, Threat, Ember, Rift, AllyRift }

// Two braided strands behind each shoulder. Centerlines live in world space,
// so the shoulders occlude the rear pass of each helix as the giant turns.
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
      transparent: true, depthWrite: false, toneMapped: false, blending: THREE.AdditiveBlending,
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
          float radius = 0.13 + 0.15*sin(t*3.14159);
          vec3 path = vec3(radius*cos(angle), 1.46+t*2.68, radius*sin(angle));
          vec4 v = modelViewMatrix * instanceMatrix * vec4(path, 1.0);
          v.x += position.x * (0.075 + 0.055*sin(t*3.14159));
          gl_Position = projectionMatrix * v;
        }`,
      fragmentShader: `
        uniform float clock;
        varying vec2 strand;
        flat varying float gold;
        void main() {
          float core = exp(-strand.x*strand.x*22.0);
          float halo = (1.0-smoothstep(0.0,1.0,abs(strand.x)));
          float life = sin(strand.y*3.14159) * (0.78+0.22*sin(strand.y*16.0-clock*6.0));
          vec3 hue = mix(vec3(0.04,0.72,1.0),vec3(1.0,0.59,0.12),gold);
          gl_FragColor = vec4(hue+core*0.31,(0.68*core+0.32*halo)*life);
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
      transparent: true, depthWrite: false, depthTest: true, toneMapped: false,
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
        void main() {
          float mode = vMark.x;
          float r = length(p);
          float aa = max(0.005, fwidth(r) * 0.8);
          vec3 cyan = vec3(0.08, 0.571, 1.0);
          vec3 gold = vec3(1.0, 0.55, 0.14);
          vec3 rgb = vec3(0.004, 0.002, 0.006);
          float a = atan(p.y, p.x + 0.00001);
          float flow = 0.5 + 0.5*sin(2.0*a + 1.7*clock);
          float mist = 0.5 + 0.5*sin(5.0*a - clock*2.4 + 1.2*flow);
          float alpha;
          if (mode < 0.5) {
            alpha = (0.48*exp(-2.8*r*r)+0.42*exp(-10.0*r*r)) * (1.0-smoothstep(0.63,1.0,r));
          } else if (mode < 3.5) {
            float radius = 0.77 + 0.032 * mist + 0.014 * sin(clock*2.3);
            float outer = wisp(r-radius, 0.033+aa*0.65) * (0.22+0.71*flow);
            float inner = wisp(r-0.65-0.034*flow,0.029+aa*0.55) * (0.15+0.64*mist);
            vec2 q = abs(p);
            float ticks = wisp(min(q.x, q.y),0.033+aa) * wisp(max(q.x,q.y)-0.89,0.084);
            float notch = wisp(r-0.85,0.066)*pow(abs(cos(a*3.0)),32.0);
            float brass = max(inner, notch);
            if (mode == 2.0) brass = max(brass, ticks);
            if (mode == 3.0) {
              float t = clock * 0.72;
              vec2 ringUV = mat2(cos(t), sin(t), -sin(t), cos(t)) * p * 0.61 + 0.5;
              brass = max(brass, texture2D(rune, ringUV).a * 0.78);
            }
            rgb = mix(cyan, gold, brass/(0.001+outer+brass));
            alpha = max(outer, brass) + (0.09+0.16*mist)*wisp(r-radius,0.16);
          } else if (mode < 7.5) {
            float sides = mode == 4.0 ? 6.0 : (mode == 5.0 ? 3.0 : 4.0);
            float teeth = pow(abs(cos(atan(p.y,p.x) * 0.5 * sides)), 12.0);
            float rim = wisp(r - 0.79 + teeth * 0.16, 0.054+aa*0.6);
            rgb = mode == 4.0 ? vec3(0.34,0.74,1.0) : (mode == 5.0 ? vec3(1.0,0.25,0.09) : vec3(0.52,0.28,1.0));
            if (mode == 7.0) rgb = vec3(0.67,0.044,0.022);
            alpha = (rim + 0.19*wisp(r-0.72,0.16)) * (0.6+0.32*mist)*smoothstep(0.01,0.4,teeth);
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
            rgb = flame.rgb * vec3(1.45, 0.92, 0.63);
            alpha = flame.a;
          }
          alpha *= 1.0-smoothstep(0.92,1.0,r);
          if (alpha < 0.005) discard;
          gl_FragColor = vec4(rgb, min(alpha, 1.0) * vMark.y);
          #include <colorspace_fragment>
        }
      `,
    });
    mat.customProgramCacheKey = () => 'ds_faction_marks_v3';
    this.mesh = new THREE.InstancedMesh(geometry, mat, capacity);
    this.mesh.name = upright ? 'crowd/accents' : 'crowd/ground';
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.renderOrder = upright ? 5 : 1;
    this.mesh.count = 0;
    scene.add(this.mesh);
  }

  put(mode: Mark, x: number, y: number, z: number, w: number, h: number, opacity: number) {
    const i = this.mesh.count;
    if (i >= this.code.count) return;
    if (mode === Mark.Ember) transform.makeScale(w, h, 1);
    else transform.makeRotationX(-Math.PI / 2).scale(scale.set(w, h, 1));
    transform.setPosition(x, y, z);
    this.mesh.setMatrixAt(i, transform);
    this.code.setXY(i, mode, opacity);
    this.mesh.count++;
  }

  flush(clock: number) {
    this.mesh.material.uniforms.clock.value = clock;
    upload(this.mesh.instanceMatrix, this.mesh.count);
    upload(this.code, this.mesh.count);
    this.mesh.computeBoundingSphere();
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

  begin(m: Motion) {
    this.motion = m;
    Object.assign(this.start, m.pose);
    this.age = 0;
    m.staffFlash = false;
    m.tailWave = 0;
    if (m.e.freezeTint > 0) m.burn = 1;
  }

  fall(dt: number, fx?: ActorEffects) {
    const m = this.motion!;
    const { pose: p, e } = m;
    const { start: a, age } = this;
    this.age += dt;
    const t = m.death = saturate(this.age / 0.42);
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
        m.burn === 1 ? 0x8bf5ff : m.burn === 2 ? 0xb48cff : 0xff9c46);
    }
    return this.age < 0.42;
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

/** Prototype leases belong to the renderer. Actor UIDs and slots belong to one raid. */
export class CrowdRenderer {
  private readonly models = new Map<string, Model>();
  private readonly textures = new Map<string, Sprite>();
  private readonly batches = new Map<string, EnemyBatch>();
  private readonly slots = new Map<string, Slot>();
  private readonly actors = new Map<string, Actor>();
  private readonly pending = new Map<string, { task: Promise<void>; epoch: number }>();
  private readonly failed = new Set<string>();
  private readonly live = new Map<string, Entity>();
  private readonly motion = new Map<string, Motion>();
  private readonly corpses = Array.from({ length: CORPSES }, () => new Remains());
  private readonly previousShots = new Map<string, WorldSnapshot['projectiles'][number]>();
  private readonly ground: Marks;
  private readonly accents: Marks;
  private readonly threads: ShoulderThreads;
  private ghosts?: GhostTrail;
  private lastFrame?: number;
  private clock = 0;
  private nextCorpse = 0;
  private pendingCast?: number;
  private pendingBlink?: RenderVfxEvent;
  private epoch = 0;
  private disposed = false;
  private reduced = false;
  private dirty = false;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly assets: AssetLoader,
    private readonly onError: (error: Error) => void,
    private readonly warmup: () => void,
  ) {
    this.ground = new Marks(scene, false, 3 * 112 + CORPSES);
    this.accents = new Marks(scene, true, 96);
    this.threads = new ShoulderThreads(scene);
  }

  setReducedMotion(reduced: boolean) { this.reduced = reduced; }

  emit(event: RenderVfxEvent) {
    if (this.disposed || this.reduced) return;
    if (event.kind === 'cast') this.pendingCast = event.yaw;
    if (event.kind === 'blink') this.pendingBlink = event;
  }

  hit(event: FloatingTextEvent) {
    if (this.disposed || this.reduced || (event.kind !== 'damage' && event.kind !== 'shield')) return;
    const m = this.motion.get(event.targetUid);
    if (!m) return;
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
        const batch = new EnemyBatch(model.scene, id, asset);
        this.batches.set(id, batch);
        this.scene.add(batch.mesh);
        this.dirty = true;
      }
      this.models.set(id, model);
    } catch (error) {
      model.release();
      throw error;
    }
  }

  private compileNewMaterials() {
    if (!this.dirty) return;
    this.dirty = false;
    this.warmup();
  }

  retry() {
    const ids = Array.from(this.failed);
    this.failed.clear();
    for (const id of ids) this.request(id);
  }

  private releaseActor(uid: string) {
    const slot = this.slots.get(uid);
    if (slot) slot.batch.remove(slot.index, this.slots);
    const actor = this.actors.get(uid);
    if (actor?.kind === 'player') {
      this.ghosts?.dispose();
      this.ghosts = undefined;
    }
    actor?.dispose();
    this.actors.delete(uid);
  }

  render(world: WorldSnapshot, interpolation: number, frameDt?: number, fx?: ActorEffects) {
    if (this.disposed) return;
    const stamp = world.tick + interpolation;
    const dt = clamp(frameDt ?? (stamp - (this.lastFrame ?? stamp)) / 60, 0, 0.05);
    this.lastFrame = stamp;
    const oldClock = this.clock;
    this.clock = this.reduced ? 0 : this.clock + dt;
    const stars = Math.floor(oldClock * 12) !== Math.floor(this.clock * 12) && !this.reduced;
    if (this.textures.size !== SPRITES.length) for (const id of SPRITES) this.request(id);
    this.live.clear();
    this.live.set(world.player.uid, world.player);
    for (const e of world.entities) this.live.set(e.uid, e);
    this.ground.mesh.count = this.accents.mesh.count = 0;
    this.threads.begin(this.clock);
    this.ghosts?.update(dt, this.reduced);

    for (const corpse of this.corpses) {
      if (!corpse.motion) continue;
      const uid = corpse.motion.e.uid;
      if (!this.reduced && !this.live.has(uid)) continue;
      this.releaseActor(uid);
      corpse.motion = undefined;
    }
    // Detach identities before allocating replacements, even at full occupancy.
    for (const [uid, m] of this.motion) {
      const e = this.live.get(uid);
      if (e?.kind === m.e.kind && e.assetId === m.e.assetId) continue;
      this.motion.delete(uid);
      if (!e && !this.reduced && m.e.kind !== 'player' && m.e.kind !== 'pet'
        && (this.slots.has(uid) || this.actors.has(uid))) {
        const corpse = this.corpses[this.nextCorpse];
        this.nextCorpse = (this.nextCorpse + 1) % CORPSES;
        if (corpse.motion) this.releaseActor(corpse.motion.e.uid);
        corpse.begin(m);
      } else this.releaseActor(uid);
    }

    for (const shot of world.projectiles) {
      if (shot.kind === 'player' && this.pendingCast === undefined && !this.previousShots.has(shot.uid)
        && Math.hypot(shot.x - world.player.x, shot.z - world.player.z) <= 2.5) {
        this.pendingCast = Math.atan2(shot.vx, shot.vz);
      }
    }
    this.previousShots.clear();
    for (const shot of world.projectiles) this.previousShots.set(shot.uid, shot);
    for (const e of this.live.values()) {
      let m = this.motion.get(e.uid);
      if (!m) {
        m = new Motion(e, world.tick);
        this.motion.set(e.uid, m);
        if (!this.reduced && !m.spawnProgress) {
          fx?.actorFx('rift', e.x, 0.03, e.z, e.faction === 'ally' ? 0x75f6ff : 0xc74829);
        }
      }
      const hero = e.kind === 'player';
      const blink = hero ? this.pendingBlink : undefined;
      const dx = blink?.endX != null ? blink.endX - blink.x : e.x - m.e.x;
      const dz = blink?.endZ != null ? blink.endZ - blink.z : e.z - m.e.z;
      const jumped = hero && Math.hypot(dx, dz) > 2.5;
      if (jumped && !this.reduced) this.ghosts?.cast(blink?.x ?? m.e.x, blink?.z ?? m.e.z, dx, dz, fx);
      m.advance(e, world.tick, dt, this.reduced, hero ? this.pendingCast : undefined, jumped || !!blink);
      this.draw(m, stars, fx);
    }
    this.pendingBlink = this.pendingCast = undefined;
    this.live.clear();

    for (const corpse of this.corpses) {
      if (!corpse.motion) continue;
      if (corpse.fall(dt, fx)) this.draw(corpse.motion, false);
      else {
        this.releaseActor(corpse.motion.e.uid);
        corpse.motion = undefined;
      }
    }
    for (const batch of this.batches.values()) batch.flush();
    this.ground.flush(this.clock);
    this.accents.flush(this.clock);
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
      let slot = this.slots.get(e.uid);
      if (!slot) {
        slot = batch.add(e.uid);
        this.slots.set(e.uid, slot);
      }
      batch.update(slot.index, m, this.reduced);
    } else {
      let actor = this.actors.get(e.uid);
      if (!actor) {
        actor = new Actor(model, this.assets.getAsset(e.assetId), e.kind, e.assetId);
        actor.root.name = e.uid;
        this.actors.set(e.uid, actor);
        this.scene.add(actor.root);
        if (e.kind === 'player' && actor.soles.length) this.ghosts = new GhostTrail(this.scene, actor.soles[0].mesh);
        this.dirty = true;
      }
      actor.update(m, this.reduced, fx);
      if (e.kind === 'colossus' && !m.death) this.threads.put(m.pose, actor.root.position.y, stars, fx);
    }
    if (!m.death && m.footStrike && m.gait === Gait.March) {
      const offset = m.footStrike * e.radius * 0.42;
      fx?.actorFx('step', e.x + offset * Math.cos(m.pose.yaw), 0.035, e.z - offset * Math.sin(m.pose.yaw), 0xb09a84);
    }
    this.decorate(m);
  }

  private decorate(m: Motion) {
    const { e, pose: p } = m;
    const { x, z, assetId } = e;
    const alpha = (1 - clamp(e.ditherFade, 0, 1)) * (1 - m.death);
    const r = Math.max(0.24, e.radius, heightOf(e) * 0.3);
    const fade = 1 / (1 + 1.7 * Math.max(0, p.y));
    this.ground.put(Mark.Shadow, p.x, 0.012, p.z, 1.43 * r * p.sx, 1.29 * r * p.sx, alpha * fade);
    if (m.death) return;
    if (m.spawnProgress < 1) {
      const gap = 1 - smooth(m.spawnProgress);
      this.ground.put(e.faction === 'ally' ? Mark.AllyRift : Mark.Rift, x, .023, z, 2.1*r, 1.52*r, gap);
    }
    if (e.kind === 'enemy' || e.kind === 'boss') {
      const sigil = !e.isElite ? Mark.Threat : assetId === GHOST ? Mark.Frost :
        assetId === 'enemy-4_troll' ? Mark.Molten : Mark.Void;
      const span = r * (e.isElite ? 1.85 : 1.64);
      this.ground.put(sigil, x, 0.026, z, span, span, alpha * (e.isElite || e.animState === 'windup' ? 1 : 0.57));
    }
    if (e.faction !== 'ally' || e.kind === 'pet') return;
    const size = ringRadius(e) / 0.8;
    const style = e.kind === 'colossus' ? Mark.Colossus : assetId === TURRET ? Mark.Pedestal : Mark.Ally;
    this.ground.put(style, x, 0.033, z, size, size, alpha);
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
    this.motion.clear();
    this.previousShots.clear();
    this.threads.begin(0);
    this.ghosts?.dispose();
    this.ghosts = undefined;
    for (const corpse of this.corpses) corpse.motion = undefined;
    this.failed.clear();
    this.slots.clear();
    this.live.clear();
    for (const actor of this.actors.values()) actor.dispose();
    this.actors.clear();
    for (const batch of this.batches.values()) batch.clear();
    this.ground.mesh.count = this.accents.mesh.count = 0;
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
    this.dirty = false;
    this.ground.dispose();
    this.accents.dispose();
    this.threads.dispose();
  }
}
