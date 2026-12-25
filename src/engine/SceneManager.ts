import * as THREE from 'three';
import type { ArenaId, DeepReadonly, GameSettings, Vec2 } from '../types/game';
import { arenaLantern } from './EnvironmentBuilder';

export interface PlayfieldRect { x: number; y: number; width: number; height: number }
export interface SafeAreaInsets { top: number; right: number; bottom: number; left: number }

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
  private rect: PlayfieldRect = { x: 0, y: 0, width: 1, height: 1 };
  private distance = 21;
  private radiusFactor = 0;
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

  getPlayfieldRect(): PlayfieldRect {
    return { ...this.rect };
  }

  projectWorldToCss(x: number, y: number, z: number) {
    const r = this.rect;
    const p = this.point.set(x, y, z).project(this.camera);
    return {
      x: r.x + (1 + p.x) * r.width / 2,
      y: r.y + (1 - p.y) * r.height / 2,
      visible: Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1 && Math.abs(p.z) <= 1,
    };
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
    this.slots = Array.from({ length: mobile ? 2 : 6 }, (_, i) => {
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
    this.offer(x, 1.8, z + .65, color, intensity, distance, 0);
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

export class SceneManager extends PlayfieldProjection {
  readonly scene = new THREE.Scene();
  readonly renderer: THREE.WebGLRenderer;
  readonly mobile: boolean;
  private readonly sensor = document.createElement('div');
  private readonly motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  private readonly observer = new ResizeObserver(() => this.resize());
  private quality: GameSettings['graphicsQuality'] = 'high';
  private width: number;
  private height: number;
  private customRect?: PlayfieldRect;
  private contextLost = false;
  private disposed = false;
  private shakeEnabled = true;
  private shakeStart = 0;
  private shakeDuration = 0;
  private shakeStrength = 0;
  private targetUpdated = false;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const width = canvas.clientWidth || window.innerWidth;
    const height = canvas.clientHeight || window.innerHeight;
    super(width, height);
    this.width = width;
    this.height = height;
    this.mobile = window.matchMedia('(pointer: coarse)').matches || Math.min(width, height) <= 500;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: !this.mobile, powerPreference: 'high-performance' });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.setClearColor(0x0c0a0f);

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
    if (this.motion.matches) this.stopShake();
  };
  private readonly onLost = (event: Event) => {
    event.preventDefault();
    this.contextLost = true;
    this.stopShake();
    releaseContextBindings(this.scene);
  };
  private readonly onRestored = () => {
    // Three has restored its context first. Retained CPU geometry and image
    // leases are re-uploaded by the next render, including while paused.
    this.contextLost = false;
    this.resize();
    this.render();
  };

  applySettings(settings: DeepReadonly<GameSettings>): void {
    this.shakeEnabled = settings.cameraShake && !settings.reducedMotion;
    if (!this.shakeEnabled) this.stopShake();
    if (this.quality !== settings.graphicsQuality) {
      this.quality = settings.graphicsQuality;
      this.resize();
    }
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
    const cap = this.mobile || this.quality === 'low' ? 1 : this.quality === 'high' ? 1.5 : 1.25;
    const dpr = Math.min(window.devicePixelRatio || 1, cap);
    this.renderer.shadowMap.enabled = !this.mobile && this.quality === 'high';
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
    this.shakeStart = performance.now();
    this.shakeStrength = Math.min(strength, 0.25);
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
    // Axial, outward-only recoil leaves the player's foot at R's center.
    this.positionCamera(this.shakeStrength * (1 - age / this.shakeDuration) ** 2 * Math.sin(age * 38) ** 2);
  }

  override setCameraTarget({ x, z }: Vec2): void {
    this.target.set(x, 0, z);
    this.advanceCamera();
    this.targetUpdated = true;
  }

  render(): void {
    if (this.contextLost || this.disposed) return;
    if (!this.targetUpdated && this.shakeDuration) this.advanceCamera();
    this.targetUpdated = false;
    this.renderer.setScissorTest(false);
    this.renderer.clear();
    this.renderer.setScissorTest(true);
    this.renderer.render(this.scene, this.camera);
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
    this.renderer.dispose();
  }
}
