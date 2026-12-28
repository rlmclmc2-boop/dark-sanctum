import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import type { ArenaId, DeepReadonly, GameSettings, Vec2 } from '../types/game';
import { arenaLantern } from './EnvironmentBuilder';

export interface PlayfieldRect { x: number; y: number; width: number; height: number }
export interface SafeAreaInsets { top: number; right: number; bottom: number; left: number }
export interface GroundCullBounds { minX: number; maxX: number; minZ: number; maxZ: number }

export type PerfTier = 0 | 1 | 2 | 3;

export interface TierProfile {
  readonly tier: PerfTier;
  readonly dprCap: number;
  readonly bloomScale: number;
  readonly shadows: boolean;
  readonly shadowSize: 512 | 1024;
  readonly floorBump: boolean;
  readonly vfxDensityScale: number;
  readonly sanctuaryMaxFps: number;
}

export const TIER_PROFILES: readonly TierProfile[] = [
  { tier: 0, dprCap: 1.25, bloomScale: 0.50, shadows: true,  shadowSize: 1024, floorBump: true,  vfxDensityScale: 1.00, sanctuaryMaxFps: 60 },
  { tier: 1, dprCap: 1.00, bloomScale: 0.35, shadows: true,  shadowSize: 512,  floorBump: false, vfxDensityScale: 0.70, sanctuaryMaxFps: 30 },
  { tier: 2, dprCap: 1.00, bloomScale: 0.00, shadows: false, shadowSize: 512,  floorBump: false, vfxDensityScale: 0.45, sanctuaryMaxFps: 20 },
  { tier: 3, dprCap: 0.75, bloomScale: 0.00, shadows: false, shadowSize: 512,  floorBump: false, vfxDensityScale: 0.25, sanctuaryMaxFps: 15 },
];

/** Rolling EMA + hysteresis frame-time governor that steps down cleanly without oscillation or stutter. */
export class FrameGovernor {
  private ceilingTier: PerfTier;
  private tier: PerfTier;
  private emaMs = 0;
  private warmupFrames = 30;
  private cooldownFrames = 0;
  private severeFrames = 0;
  private slowFrames = 0;
  private fastFrames = 0;

  constructor(mobile: boolean, quality: GameSettings['graphicsQuality'] = 'high') {
    const initial = FrameGovernor.ceilingFor(quality, mobile);
    this.ceilingTier = initial;
    this.tier = initial;
  }

  private static ceilingFor(quality: GameSettings['graphicsQuality'], mobile: boolean): PerfTier {
    if (mobile) return 2;
    return quality === 'high' ? 0 : quality === 'medium' ? 1 : 2;
  }

  get profile(): TierProfile {
    return TIER_PROFILES[this.tier];
  }

  setCeiling(quality: GameSettings['graphicsQuality'], mobile: boolean): TierProfile {
    const nextCeiling = FrameGovernor.ceilingFor(quality, mobile);
    if (nextCeiling !== this.ceilingTier) {
      this.ceilingTier = nextCeiling;
      this.tier = nextCeiling;
      this.cooldownFrames = 0;
      this.resetWarmup(30);
    } else if (this.tier < nextCeiling) {
      this.tier = nextCeiling;
      this.resetWarmup(15);
    }
    return TIER_PROFILES[this.tier];
  }

  resetWarmup(frames = 30): void {
    this.warmupFrames = Math.max(this.warmupFrames, frames);
    this.emaMs = 0;
    this.severeFrames = 0;
    this.slowFrames = 0;
    this.fastFrames = 0;
  }

  sample(frameMs: number): TierProfile | null {
    if (!Number.isFinite(frameMs) || frameMs <= 0 || frameMs > 400) return null;
    if (this.warmupFrames > 0) {
      this.warmupFrames--;
      return null;
    }
    this.emaMs = this.emaMs === 0 ? frameMs : this.emaMs * 0.90 + frameMs * 0.10;
    if (this.cooldownFrames > 0) {
      this.cooldownFrames--;
      return null;
    }
    if (this.emaMs > 36) {
      this.severeFrames++;
      this.slowFrames++;
      this.fastFrames = Math.max(0, this.fastFrames - 2);
    } else if (this.emaMs > 22) {
      this.severeFrames = Math.max(0, this.severeFrames - 1);
      this.slowFrames++;
      this.fastFrames = Math.max(0, this.fastFrames - 1);
    } else if (this.emaMs < 13.5) {
      this.fastFrames++;
      this.severeFrames = Math.max(0, this.severeFrames - 2);
      this.slowFrames = Math.max(0, this.slowFrames - 2);
    } else {
      this.severeFrames = Math.max(0, this.severeFrames - 1);
      this.slowFrames = Math.max(0, this.slowFrames - 1);
      this.fastFrames = Math.max(0, this.fastFrames - 1);
    }

    if (this.tier < 3 && this.severeFrames >= 15) {
      this.tier = (this.tier + 1) as PerfTier;
      this.severeFrames = this.slowFrames = this.fastFrames = 0;
      this.emaMs = 0;
      this.cooldownFrames = 120;
      return TIER_PROFILES[this.tier];
    }
    if (this.tier < 3 && this.slowFrames >= 45) {
      this.tier = (this.tier + 1) as PerfTier;
      this.severeFrames = this.slowFrames = this.fastFrames = 0;
      this.emaMs = 0;
      this.cooldownFrames = 180;
      return TIER_PROFILES[this.tier];
    }
    if (this.tier > this.ceilingTier && this.fastFrames >= 240) {
      this.tier = (this.tier - 1) as PerfTier;
      this.severeFrames = this.slowFrames = this.fastFrames = 0;
      this.emaMs = 0;
      this.cooldownFrames = 240;
      return TIER_PROFILES[this.tier];
    }
    return null;
  }
}

const SIN = Math.sqrt(3) / 2;
const COS = 0.5;
const GROUND = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const EMPTY_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

function preset(width: number, height: number) {
  if (height > width) return { distance: 24.5, fov: 50, top: 80, bottom: 96 };
  if (height <= 500) return { distance: 22, fov: 44, top: 64, bottom: 68 };
  return { distance: 21, fov: 42, top: 80, bottom: 104 };
}

/** All coordinates are canvas-local CSS pixels, with the origin at the top left. */
export function calculatePlayfieldRect(
  width: number, height: number, insets: SafeAreaInsets = EMPTY_INSETS,
): PlayfieldRect {
  const hud = preset(width, height);
  const available = height - insets.top - insets.bottom;
  const top = height <= 500 && width >= height
    ? THREE.MathUtils.clamp(Math.floor(0.4 * height) - insets.top - insets.bottom - hud.bottom, 0, hud.top)
    : hud.top;
  return {
    x: insets.left, y: insets.top + top,
    width: Math.max(1, width - insets.left - insets.right),
    height: Math.max(1, available - top - hud.bottom),
  };
}

function radiusPerMetre(u: number, a: number): number {
  // The nearer horizontal edge and the oblique side edges constrain the disk.
  return Math.min(u / (SIN + COS * u), a / Math.hypot(1, a * COS));
}

/** Release the old context's bindings while keeping CPU buffers, images and leases intact. */
export function releaseContextBindings(root: THREE.Object3D) {
  const resources = new Set<{ dispose(): void }>();
  root.traverse(node => {
    if (node instanceof THREE.DirectionalLight) resources.add(node.shadow);
    if (node instanceof THREE.InstancedMesh) resources.add(node);
    if (node instanceof THREE.SkinnedMesh && node.skeleton.boneTexture) resources.add(node.skeleton.boneTexture);
    if (!(node instanceof THREE.Mesh || node instanceof THREE.Points)) return;
    resources.add(node.geometry);
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      if (resources.has(material)) continue;
      resources.add(material);
      for (const value of Object.values(material)) if (value instanceof THREE.Texture) resources.add(value);
      if (material instanceof THREE.ShaderMaterial) {
        for (const { value } of Object.values(material.uniforms)) {
          if (value instanceof THREE.Texture) resources.add(value);
        }
      }
    }
  });
  for (const resource of resources) resource.dispose();
}

/** Also usable for camera acceptance tests without a WebGL drawing context. */
export class PlayfieldProjection {
  readonly camera = new THREE.PerspectiveCamera(42, 1, 0.2, 180);
  protected readonly target = new THREE.Vector3();
  private readonly point = new THREE.Vector3();
  private readonly ray = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private readonly cullBounds: GroundCullBounds = { minX: -30, maxX: 30, minZ: -30, maxZ: 30 };
  protected rect: PlayfieldRect = { x: 0, y: 0, width: 1, height: 1 };
  private distance = 21;
  private radiusFactor = 0;
  private halfTanV = 0;
  private halfTanH = 0;
  private recoil = 0;

  constructor(width: number, height: number, rect = calculatePlayfieldRect(width, height)) {
    this.configureProjection(width, height, rect);
  }

  protected configureProjection(width: number, height: number, rect: PlayfieldRect): void {
    if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
      throw new RangeError('战场显示区域无效，请检查画布尺寸');
    }
    this.rect = { ...rect };
    const base = preset(width, height);
    this.camera.aspect = rect.width / rect.height;
    this.camera.fov = base.fov;
    this.camera.updateProjectionMatrix();

    const u = Math.tan(THREE.MathUtils.degToRad(base.fov / 2));
    const a = u * this.camera.aspect;
    this.halfTanV = u;
    this.halfTanH = a;
    this.radiusFactor = radiusPerMetre(u, a);
    this.distance = Math.max(base.distance, 7.5 / this.radiusFactor);
    // The 6 m footprint also needs an eight-pixel margin on compact split views.
    if (Math.min(rect.width, rect.height) > 16) {
      const inset = radiusPerMetre(u * (1 - 16 / rect.height), a * (1 - 16 / rect.width));
      this.distance = Math.max(this.distance, 6 / inset);
    }
    this.positionCamera(0);
  }

  setCameraTarget({ x, z }: Vec2): void {
    this.target.set(x, 0, z);
    this.positionCamera(0);
  }

  protected positionCamera(recoil: number): void {
    this.recoil = recoil;
    const d = this.distance + recoil;
    this.camera.position.set(this.target.x, d * SIN, this.target.z + d * COS);
    this.camera.lookAt(this.target);
    this.camera.updateMatrixWorld();
  }

  getSafeInscribedRadius(): number {
    return (this.distance + this.recoil) * this.radiusFactor;
  }

  getPlayfieldHeight(): number { return this.rect.height; }

  getPlayfieldRect(): PlayfieldRect {
    return { ...this.rect };
  }

  /** Zero-alloc padded ground-plane visibility rectangle for CPU per-instance culling. */
  getGroundCullBounds(center: Readonly<Vec2> = this.target, padX = 4.5, padZNear = 5.5, padZFar = 6.5): Readonly<GroundCullBounds> {
    const d = this.distance + this.recoil;
    const u = this.halfTanV;
    const a = this.halfTanH;
    const farZ = d * u / Math.max(0.1, SIN - u * COS);
    const nearZ = d * u / (SIN + u * COS);
    const halfX = (d + farZ * COS) * a + padX;
    this.cullBounds.minX = center.x - halfX;
    this.cullBounds.maxX = center.x + halfX;
    this.cullBounds.minZ = center.z - farZ - padZFar;
    this.cullBounds.maxZ = center.z + nearZ + padZNear;
    return this.cullBounds;
  }

  projectWorldToCss(x: number, y: number, z: number, out = { x: 0, y: 0, visible: false }) {
    const r = this.rect;
    const p = this.point.set(x, y, z).project(this.camera);
    out.x = r.x + (1 + p.x) * r.width / 2;
    out.y = r.y + (1 - p.y) * r.height / 2;
    out.visible = Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1 && Math.abs(p.z) <= 1;
    return out;
  }

  unprojectCssToGround(cssX: number, cssY: number): { x: number; y: number; z: number } | null {
    const r = this.rect;
    this.pointer.set((cssX - r.x) * 2 / r.width - 1, 1 - (cssY - r.y) * 2 / r.height);
    if (!(Math.abs(this.pointer.x) <= 1 && Math.abs(this.pointer.y) <= 1)) return null;
    this.ray.setFromCamera(this.pointer, this.camera);
    const hit = this.ray.ray.intersectPlane(GROUND, this.point);
    return hit ? { x: hit.x, y: 0, z: hit.z } : null;
  }
}

type LightSource = {
  x: number; y: number; z: number; color: number; intensity: number; distance: number;
  score: number; priority: number;
};

/** Keep the point-light shader variant stable, even when every slot is dark. */
export class SpellLights {
  private readonly slots: { light: THREE.PointLight; used: boolean; priority: number }[];
  private readonly sources: LightSource[];
  private count = 0;
  private x = 0;
  private z = 0;
  private dt = 0;
  private initialized = false;

  constructor(scene: THREE.Scene, mobile: boolean,
    private readonly project?: (x: number, y: number, z: number) => { visible: boolean }) {
    this.slots = Array.from({ length: mobile ? 2 : 4 }, (_, i) => {
      const light = new THREE.PointLight(0xffffff, 0, 1, 2);
      light.name = 'spell-light-' + i;
      scene.add(light);
      return { light, used: false, priority: -1 };
    });
    this.sources = this.slots.map(() => ({
      x: 0, y: 0, z: 0, color: 0, intensity: 0, distance: 0, score: 0, priority: 0,
    }));
  }

  begin(x: number, z: number, dt: number, arena: ArenaId = 'crypt') {
    this.x = x;
    this.z = z;
    this.dt = THREE.MathUtils.clamp(dt, 0, .05);
    this.count = 0;
    const [color, intensity, distance] = arenaLantern(arena);
    this.offer(x, 2.45, z + .65, color, intensity, distance, 0);
  }

  offer(x: number, y: number, z: number, color: number, intensity: number, distance: number, priority: number) {
    if (intensity < .05 || distance <= 0 || (this.initialized && !this.dt)) return;
    const dx = x - this.x, dz = z - this.z, d2 = dx * dx + dz * dz;
    // Keep spill from sources just outside the playfield. The portal always
    // owns one slot, even when its centre lies beyond the portrait viewport.
    if (priority < 100 && this.project && d2 > 7.5 ** 2 && !this.project(x, y, z).visible) {
      const reach = Math.min(1, distance * .8 / Math.sqrt(d2));
      if (!this.project(x - dx * reach, 0, z - dz * reach).visible) return;
    }
    const score = priority + intensity / (intensity + 1 + d2 * .1);
    let weakest = 0;
    let index = this.count;
    for (let i = 0; i < this.count; i++) {
      const other = this.sources[i];
      if (other.score < this.sources[weakest].score) weakest = i;
      // A hit, a reaction and its projectile can all occupy one contact point.
      if ((x - other.x) ** 2 + (z - other.z) ** 2 < .9 ** 2 &&
          (priority === 100) === (other.priority === 100)) {
        if (score <= other.score) return;
        index = i;
        break;
      }
    }
    if (index === this.sources.length) {
      if (score <= this.sources[weakest].score) return;
      index = weakest;
    }
    if (index === this.count) this.count++;
    const s = this.sources[index];
    s.x = x; s.y = y; s.z = z;
    s.color = color; s.intensity = intensity; s.distance = distance;
    s.priority = priority; s.score = score;
  }

  end() {
    if (this.initialized && !this.dt) return;
    this.initialized = true;
    const release = Math.exp(-15 * this.dt);
    for (const slot of this.slots) slot.used = false;
    for (let i = 0; i < this.count; i++) {
      const s = this.sources[i];
      let match, spare;
      let nearest = 1.6 ** 2;
      for (const slot of this.slots) {
        if (slot.used) continue;
        const { light } = slot;
        if (!spare || light.intensity < spare.light.intensity) spare = slot;
        if (slot.priority !== s.priority) continue;
        const d2 = (light.position.x - s.x) ** 2 + (light.position.z - s.z) ** 2;
        if (d2 < nearest) { nearest = d2; match = slot; }
      }
      // Track the emitter without lag. Never interpolate through unrelated
      // world positions when a flash displaces a lower priority effect.
      const slot = match ?? spare!;
      slot.used = true;
      slot.priority = s.priority;
      const light = slot.light;
      light.position.set(s.x, s.y, s.z);
      light.color.setHex(s.color);
      light.distance = s.distance;
      light.intensity = match ? Math.max(s.intensity, light.intensity * release) : s.intensity;
    }
    for (const { light, used } of this.slots) {
      if (used) continue;
      light.intensity *= release;
      if (light.intensity < .01) light.intensity = 0;
    }
  }

  reset() {
    this.initialized = false;
    this.count = 0;
    for (const slot of this.slots) {
      slot.priority = -1;
      slot.light.intensity = 0;
    }
  }

  dispose() {
    this.reset();
    for (const { light } of this.slots) {
      light.removeFromParent();
      light.dispose();
    }
  }
}

class OverlayCallbackPass extends Pass {
  callback?: () => void;

  constructor() {
    super();
    this.needsSwap = false;
  }

  override render(
    renderer: THREE.WebGLRenderer,
    _writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    if (!this.callback) return;
    const oldAutoClear = renderer.autoClear;
    renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);
    renderer.autoClear = false;
    try {
      this.callback();
    } finally {
      renderer.autoClear = oldAutoClear;
    }
  }
}

class PlayfieldOutputPass extends Pass {
  private readonly outputPass = new OutputPass();

  constructor(private readonly getFrame: () => { rect: PlayfieldRect; bottom: number }) {
    super();
    this.needsSwap = false;
  }

  override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime: number,
    maskActive: boolean,
  ): void {
    const { rect, bottom } = this.getFrame();
    renderer.setRenderTarget(null);
    renderer.setScissorTest(false);
    renderer.clear();
    renderer.setViewport(rect.x, bottom, rect.width, rect.height);
    renderer.setScissor(rect.x, bottom, rect.width, rect.height);
    renderer.setScissorTest(true);
    this.outputPass.renderToScreen = this.renderToScreen;
    this.outputPass.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
  }

  override dispose(): void {
    this.outputPass.dispose();
  }
}

const BLOOM_FACTORS = [1.0, 0.72, 0.45, 0.24, 0.10];

/**
 * Half-/scaled-resolution UnrealBloomPass safe for Three.js r174:
 * - Preserves resolution scale when EffectComposer calls addPass()/setSize().
 * - Clamps every mip level to >= 1 px so invSize never divides by zero.
 * - Skips redundant render-target reallocations when scaled size is unchanged.
 */
class ScaledUnrealBloomPass extends UnrealBloomPass {
  private scale: number;
  private lastBrightW = 0;
  private lastBrightH = 0;

  constructor(resolution: THREE.Vector2, strength: number, radius: number, threshold: number, scale = 0.5) {
    // Clamp initial constructor dimensions >= 32 so r174's 5 mip halvings never hit 0.
    const initW = Math.max(32, Math.round(resolution.x * scale));
    const initH = Math.max(32, Math.round(resolution.y * scale));
    super(new THREE.Vector2(initW, initH), strength, radius, threshold);
    this.scale = scale;
    this.setSize(resolution.x, resolution.y);
  }

  setResolutionScale(scale: number, fullWidth: number, fullHeight: number): void {
    if (Math.abs(this.scale - scale) < 1e-3) return;
    this.scale = scale;
    this.lastBrightW = 0;
    this.lastBrightH = 0;
    if (fullWidth > 0 && fullHeight > 0) this.setSize(fullWidth, fullHeight);
  }

  override setSize(width: number, height: number): void {
    let resx = Math.max(1, Math.round((width * this.scale) / 2));
    let resy = Math.max(1, Math.round((height * this.scale) / 2));
    if (resx === this.lastBrightW && resy === this.lastBrightH) return;
    this.lastBrightW = resx;
    this.lastBrightH = resy;
    this.renderTargetBright.setSize(resx, resy);
    for (let i = 0; i < this.nMips; i++) {
      this.renderTargetsHorizontal[i].setSize(resx, resy);
      this.renderTargetsVertical[i].setSize(resx, resy);
      (this.separableBlurMaterials[i].uniforms.invSize.value as THREE.Vector2).set(1 / resx, 1 / resy);
      resx = Math.max(1, Math.round(resx / 2));
      resy = Math.max(1, Math.round(resy / 2));
    }
  }
}

export class SceneManager extends PlayfieldProjection {
  readonly scene = new THREE.Scene();
  readonly renderer: THREE.WebGLRenderer;
  readonly mobile: boolean;
  private readonly sensor = document.createElement('div');
  private readonly motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  private readonly observer = new ResizeObserver(() => this.resize());
  private quality: GameSettings['graphicsQuality'] = 'high';
  private perfProfile: TierProfile;
  private width: number;
  private height: number;
  private customRect?: PlayfieldRect;
  private outputFrameOverride?: { rect: PlayfieldRect; bottom: number };
  private contextLost = false;
  private disposed = false;
  private shakeEnabled = true;
  private shakeStart = 0;
  private shakeDuration = 0;
  private shakeStrength = 0;
  private targetUpdated = false;
  private envRT?: THREE.WebGLRenderTarget;
  private composer?: EffectComposer;
  private renderPass?: RenderPass;
  private overlayPass?: OverlayCallbackPass;
  private bloomPass?: ScaledUnrealBloomPass;
  private outputPass?: PlayfieldOutputPass;
  private composerWidth = 0;
  private composerHeight = 0;
  private bloomFailed = false;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const width = canvas.clientWidth || window.innerWidth;
    const height = canvas.clientHeight || window.innerHeight;
    super(width, height);
    this.width = width;
    this.height = height;
    this.mobile = window.matchMedia('(pointer: coarse)').matches || Math.min(width, height) <= 500;
    this.perfProfile = TIER_PROFILES[this.mobile ? 2 : 0];
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: !this.mobile, powerPreference: 'high-performance' });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.setClearColor(0x0c0a0f);
    this.ensureEnvironment();

    // A non-interactive probe follows browser bars and orientation changes.
    this.sensor.style.cssText = 'position:fixed;inset:0 auto auto 0;visibility:hidden;pointer-events:none;' +
      'padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) ' +
      'env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)';
    document.body.appendChild(this.sensor);
    this.observer.observe(canvas);
    this.observer.observe(this.sensor, { box: 'border-box' });
    window.addEventListener('resize', this.onResize);
    window.visualViewport?.addEventListener('resize', this.onResize);
    this.motion.addEventListener('change', this.onMotionChange);
    canvas.addEventListener('webglcontextlost', this.onLost);
    canvas.addEventListener('webglcontextrestored', this.onRestored);
    this.resize();
  }

  private readonly onResize = () => this.resize();
  private readonly onMotionChange = () => {
    if (this.motion.matches) {
      this.stopShake();
    }
  };
  private readonly onLost = (event: Event) => {
    event.preventDefault();
    this.contextLost = true;
    this.stopShake();
    this.disposeComposer();
    this.disposeEnvironment();
    releaseContextBindings(this.scene);
  };
  private readonly onRestored = () => {
    // Let the owner resume after the recovery dialog. Do not render a stale
    // battle or rebuild the lighting probe underneath an obscured stage.
    this.contextLost = false;
    this.bloomFailed = false;
    this.restoreProbe = true;
    this.resize();
    if (this.renderer.shadowMap.enabled) this.renderer.shadowMap.needsUpdate = true;
  };

  private restoreProbe = false;

  private ensureEnvironment(): void {
    this.restoreProbe = false;
    if (this.envRT || this.contextLost || this.disposed) return;
    let pmrem: THREE.PMREMGenerator | undefined;
    try {
      pmrem = new THREE.PMREMGenerator(this.renderer);
      const envScene = new THREE.Scene();
      envScene.background = new THREE.Color(0x09080f);
      const panels: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>[] = [];
      const addPanel = (color: number, intensity: number, x: number, y: number, z: number, sx: number, sy: number) => {
        const mesh = new THREE.Mesh(
          new THREE.PlaneGeometry(sx, sy),
          new THREE.MeshBasicMaterial({
            color: new THREE.Color(color).multiplyScalar(intensity),
            side: THREE.DoubleSide,
          }),
        );
        mesh.position.set(x, y, z);
        mesh.lookAt(0, 0, 0);
        envScene.add(mesh);
        panels.push(mesh);
      };
      // Subtle studio gothic lighting probes calibrated so dark stone stays firmly in the 60% value band.
      addPanel(0x7c9bc8, 0.70, -3, 10, 4, 14, 14);
      addPanel(0x4a9ed8, 0.62, 9, 5, -9, 10, 8);
      addPanel(0xc68642, 0.54, -8, 2.5, -6, 9, 6);
      addPanel(0x161320, 0.42, 0, -8, 0, 20, 20);
      this.envRT = pmrem.fromScene(envScene, 0.04);
      this.scene.environment = this.envRT.texture;
      for (const panel of panels) {
        panel.geometry.dispose();
        panel.material.dispose();
      }
    } catch {
      this.disposeEnvironment();
    } finally {
      pmrem?.dispose();
    }
  }

  private disposeEnvironment(): void {
    if (!this.envRT) return;
    if (this.scene.environment === this.envRT.texture) this.scene.environment = null;
    this.envRT.dispose();
    this.envRT = undefined;
  }

  applySettings(settings: DeepReadonly<GameSettings>): void {
    this.shakeEnabled = settings.cameraShake && !settings.reducedMotion;
    if (!this.shakeEnabled) this.stopShake();
    const qualityChanged = this.quality !== settings.graphicsQuality;
    this.quality = settings.graphicsQuality;
    if (!this.canBloom()) this.disposeComposer();
    else if (this.bloomPass) {
      const high = this.quality === 'high' && this.perfProfile.tier === 0;
      this.bloomPass.threshold = high ? 0.95 : 1.00;
      this.bloomPass.strength = high ? 0.34 : 0.25;
      this.bloomPass.radius = high ? 0.28 : 0.22;
    }
    if (qualityChanged) this.resize();
  }

  applyPerfTier(profile: TierProfile): void {
    const prev = this.perfProfile;
    this.perfProfile = profile;
    if (!this.canBloom()) {
      this.disposeComposer();
    } else if (this.bloomPass) {
      const high = this.quality === 'high' && profile.tier === 0;
      this.bloomPass.threshold = high ? 0.95 : 1.00;
      this.bloomPass.strength = high ? 0.34 : 0.25;
      this.bloomPass.radius = high ? 0.28 : 0.22;
      this.bloomPass.setResolutionScale(profile.bloomScale, this.composerWidth, this.composerHeight);
    }
    if (prev.dprCap !== profile.dprCap || prev.shadows !== profile.shadows) {
      this.resize();
    }
  }

  getCanvasSize(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  private readInsets(): SafeAreaInsets {
    const style = getComputedStyle(this.sensor);
    return {
      top: parseFloat(style.paddingTop) || 0, right: parseFloat(style.paddingRight) || 0,
      bottom: parseFloat(style.paddingBottom) || 0, left: parseFloat(style.paddingLeft) || 0,
    };
  }

  resize(width = this.canvas.clientWidth || window.innerWidth, height = this.canvas.clientHeight || window.innerHeight): void {
    if (this.disposed || width < 1 || height < 1) return;
    if (width !== this.width || height !== this.height) this.customRect = undefined;
    this.width = width;
    this.height = height;
    const qualityCap = this.mobile || this.quality === 'low' ? 1 : this.quality === 'high' ? 1.25 : 1.0;
    const cap = Math.min(qualityCap, this.perfProfile.dprCap);
    const dpr = Math.min(window.devicePixelRatio || 1, cap);
    const wantShadows = !this.mobile && this.quality !== 'low' && this.perfProfile.shadows;
    const shadowsEnabledNow = wantShadows && !this.renderer.shadowMap.enabled;
    this.renderer.shadowMap.enabled = wantShadows;
    if (shadowsEnabledNow) this.renderer.shadowMap.needsUpdate = true;
    if (!this.contextLost && (this.renderer.getPixelRatio() !== dpr ||
        this.canvas.width !== Math.floor(width * dpr) || this.canvas.height !== Math.floor(height * dpr))) {
      this.renderer.setDrawingBufferSize(width, height, dpr);
    }
    this.applyRect(this.customRect ?? calculatePlayfieldRect(width, height, this.readInsets()));
  }

  setPlayfieldRect(rect: PlayfieldRect): void {
    this.applyRect(rect);
    this.customRect = { ...rect };
  }

  clearPlayfieldRect(): void {
    this.customRect = undefined;
    this.resize();
  }

  private applyRect(rect: PlayfieldRect): void {
    this.configureProjection(this.width, this.height, rect);
    if (this.contextLost || this.disposed) return;
    const bottom = this.height - rect.y - rect.height;
    // WebGL uses a bottom-left origin. Three applies DPR to both calls.
    this.renderer.setViewport(rect.x, bottom, rect.width, rect.height);
    this.renderer.setScissor(rect.x, bottom, rect.width, rect.height);
    this.renderer.setScissorTest(true);
  }

  addCameraShake(strength: number, duration = 0.25): void {
    if (!this.shakeEnabled || this.motion.matches || strength <= 0 || duration <= 0) return;
    const now = performance.now();
    const age = this.shakeDuration > 0 ? (now - this.shakeStart) / 1000 : this.shakeDuration;
    const active = this.shakeDuration > 0 && age < this.shakeDuration
      ? this.shakeStrength * (1 - age / this.shakeDuration) ** 2 : 0;
    const next = Math.min(strength, 0.25);
    if (next < active) return;
    this.shakeStart = now;
    this.shakeStrength = Math.max(active, next);
    this.shakeDuration = duration;
  }

  private stopShake(): void {
    this.shakeDuration = 0;
    this.positionCamera(0);
  }

  private advanceCamera(): void {
    const age = (performance.now() - this.shakeStart) / 1000;
    if (age >= this.shakeDuration) {
      this.stopShake();
      return;
    }
    // Axial, strictly outward recoil preserves player centering and R >= 7.5m on every frame.
    const env = (1 - age / this.shakeDuration) ** 2;
    const wave = 0.65 * Math.sin(age * 52) ** 2 + 0.35 * Math.sin(age * 89) ** 2;
    this.positionCamera(this.shakeStrength * env * wave);
  }

  override setCameraTarget({ x, z }: Vec2): void {
    this.target.set(x, 0, z);
    this.advanceCamera();
    this.targetUpdated = true;
  }

  private canBloom(): boolean {
    if (this.mobile || this.quality === 'low' || this.bloomFailed || this.perfProfile.bloomScale <= 0) {
      return false;
    }
    return this.renderer.capabilities.isWebGL2 &&
      (this.renderer.extensions.has('EXT_color_buffer_half_float') || this.renderer.extensions.has('EXT_color_buffer_float'));
  }

  private ensureComposer(rect: PlayfieldRect): boolean {
    if (!this.canBloom()) {
      if (this.composer) this.disposeComposer();
      return false;
    }
    const dpr = this.renderer.getPixelRatio();
    const physW = Math.max(1, Math.round(rect.width * dpr));
    const physH = Math.max(1, Math.round(rect.height * dpr));
    const high = this.quality === 'high' && this.perfProfile.tier === 0;
    const threshold = high ? 0.95 : 1.00;
    const strength = high ? 0.34 : 0.25;
    const radius = high ? 0.28 : 0.22;
    const bloomScale = this.perfProfile.bloomScale;
    if (this.composer && this.bloomPass) {
      this.bloomPass.threshold = threshold;
      this.bloomPass.strength = strength;
      this.bloomPass.radius = radius;
      this.bloomPass.setResolutionScale(bloomScale, physW, physH);
      if (this.composerWidth !== physW || this.composerHeight !== physH) {
        this.composer.setSize(physW, physH);
        this.composerWidth = physW;
        this.composerHeight = physH;
      }
      return true;
    }
    this.disposeComposer();
    try {
      const baseTarget = new THREE.WebGLRenderTarget(physW, physH, {
        type: THREE.HalfFloatType, format: THREE.RGBAFormat,
        depthBuffer: true, stencilBuffer: false,
      });
      const composer = new EffectComposer(this.renderer, baseTarget);
      // baseTarget is already sized in physical pixels; keep pixelRatio=1 so addPass/setSize never double DPR.
      composer.setPixelRatio(1);
      const renderPass = new RenderPass(this.scene, this.camera);
      const overlayPass = new OverlayCallbackPass();
      const bloomPass = new ScaledUnrealBloomPass(new THREE.Vector2(physW, physH), strength, radius, threshold, bloomScale);
      (bloomPass.highPassUniforms as Record<string, THREE.IUniform>).smoothWidth.value = 0.14;
      bloomPass.compositeMaterial.uniforms.bloomFactors.value = BLOOM_FACTORS;
      const frame = { rect: this.rect, bottom: 0 };
      const outputPass = new PlayfieldOutputPass(() => {
        if (this.outputFrameOverride) return this.outputFrameOverride;
        frame.rect = this.rect;
        frame.bottom = this.height - this.rect.y - this.rect.height;
        return frame;
      });
      composer.addPass(renderPass);
      composer.addPass(overlayPass);
      composer.addPass(bloomPass);
      composer.addPass(outputPass);
      this.composer = composer;
      this.renderPass = renderPass;
      this.overlayPass = overlayPass;
      this.bloomPass = bloomPass;
      this.outputPass = outputPass;
      this.composerWidth = physW;
      this.composerHeight = physH;
      return true;
    } catch {
      this.disposeComposer();
      this.bloomFailed = true;
      return false;
    }
  }

  private disposeComposer(): void {
    this.renderPass?.dispose();
    this.overlayPass?.dispose();
    this.bloomPass?.dispose();
    this.outputPass?.dispose();
    this.composer?.dispose();
    this.renderPass = undefined;
    this.overlayPass = undefined;
    this.bloomPass = undefined;
    this.outputPass = undefined;
    this.composer = undefined;
    this.composerWidth = this.composerHeight = 0;
  }

  /** Render an isolated full-viewport diorama stage without disturbing combat PlayfieldProjection or R. */
  renderCustomStage(stageScene: THREE.Scene, stageCamera: THREE.PerspectiveCamera, afterScene?: () => void, updateShadow = false): void {
    if (this.contextLost || this.disposed) return;
    if (this.restoreProbe) this.ensureEnvironment();
    const fullRect: PlayfieldRect = { x: 0, y: 0, width: Math.max(1, this.width), height: Math.max(1, this.height) };
    const combatRect = this.getPlayfieldRect();
    const combatBottom = this.height - combatRect.y - combatRect.height;
    const aspect = fullRect.width / fullRect.height;
    if (Math.abs(stageCamera.aspect - aspect) > 1e-4) {
      stageCamera.aspect = aspect;
      stageCamera.updateProjectionMatrix();
    }
    if (this.envRT && stageScene.environment !== this.envRT.texture) {
      stageScene.environment = this.envRT.texture;
    }
    const r = this.renderer;
    if (updateShadow && r.shadowMap.enabled) r.shadowMap.needsUpdate = true;
    if (this.ensureComposer(fullRect)) {
      this.renderPass!.scene = stageScene;
      this.renderPass!.camera = stageCamera;
      this.overlayPass!.callback = afterScene;
      this.outputFrameOverride = { rect: fullRect, bottom: 0 };
      r.setScissorTest(false);
      try {
        this.composer!.render();
      } finally {
        this.outputFrameOverride = undefined;
        this.overlayPass!.callback = undefined;
        this.renderPass!.scene = this.scene;
        this.renderPass!.camera = this.camera;
        r.setRenderTarget(null);
        r.setViewport(combatRect.x, combatBottom, combatRect.width, combatRect.height);
        r.setScissor(combatRect.x, combatBottom, combatRect.width, combatRect.height);
        r.setScissorTest(true);
      }
      return;
    }
    r.setRenderTarget(null);
    r.setScissorTest(false);
    r.clear();
    r.setViewport(0, 0, fullRect.width, fullRect.height);
    r.setScissor(0, 0, fullRect.width, fullRect.height);
    r.setScissorTest(true);
    try {
      r.render(stageScene, stageCamera);
      afterScene?.();
    } finally {
      r.setViewport(combatRect.x, combatBottom, combatRect.width, combatRect.height);
      r.setScissor(combatRect.x, combatBottom, combatRect.width, combatRect.height);
      r.setScissorTest(true);
    }
  }

  render(afterScene?: () => void, updateShadow = false): void {
    if (this.contextLost || this.disposed) return;
    if (this.restoreProbe) this.ensureEnvironment();
    if (!this.targetUpdated && this.shakeDuration) this.advanceCamera();
    this.targetUpdated = false;
    const rect = this.rect;
    const bottom = this.height - rect.y - rect.height;
    const r = this.renderer;
    if (updateShadow && r.shadowMap.enabled) r.shadowMap.needsUpdate = true;
    if (this.ensureComposer(rect)) {
      this.renderPass!.scene = this.scene;
      this.renderPass!.camera = this.camera;
      this.outputFrameOverride = undefined;
      this.overlayPass!.callback = afterScene;
      // Disable scissor so offscreen linear HDR & bloom targets draw across their full dimensions.
      r.setScissorTest(false);
      try {
        this.composer!.render();
      } finally {
        this.overlayPass!.callback = undefined;
        r.setRenderTarget(null);
        r.setViewport(rect.x, bottom, rect.width, rect.height);
        r.setScissor(rect.x, bottom, rect.width, rect.height);
        r.setScissorTest(true);
      }
      return;
    }
    r.setRenderTarget(null);
    r.setScissorTest(false);
    r.clear();
    r.setViewport(rect.x, bottom, rect.width, rect.height);
    r.setScissor(rect.x, bottom, rect.width, rect.height);
    r.setScissorTest(true);
    r.render(this.scene, this.camera);
    afterScene?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.observer.disconnect();
    this.sensor.remove();
    window.removeEventListener('resize', this.onResize);
    window.visualViewport?.removeEventListener('resize', this.onResize);
    this.motion.removeEventListener('change', this.onMotionChange);
    this.canvas.removeEventListener('webglcontextlost', this.onLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored);
    this.disposeComposer();
    this.disposeEnvironment();
    this.renderer.dispose();
  }
}
