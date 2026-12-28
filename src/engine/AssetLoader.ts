import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { V2Asset, V2AssetManifest } from '../types/game';

export interface ModelLease {
  scene: THREE.Group;
  animations: THREE.AnimationClip[];
  release(): void;
}
export interface TextureLease { texture: THREE.Texture; release(): void }
export type AudioFormat = 'ogg' | 'm4a';

const manifestUrl = './assets/runtime/manifest.json';
const modelRoles = new Set(['enemy', 'boss', 'part', 'hero', 'pet', 'vfx']);
const imageRoles = new Set(['particle', 'portrait', 'icon', 'equipment']);
const shaPattern = /^[0-9a-f]{64}$/i;

// The ID stays available for diagnostics without leaking internal keys into the error page.
export class AssetLoadError extends Error {
  constructor(message: string, readonly assetId?: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'AssetLoadError';
  }
}

function checkedPath(path: string): string {
  if (!/^(?:\.\/)?assets\/runtime\/(?:[\w@-]+\/)*[\w@.-]+\.(?:glb|png|webp|jpe?g|svg|ogg|m4a)$/i.test(path)) {
    throw new AssetLoadError('资源路径无效，请重新读取清单。');
  }
  return path;
}

function indexManifest(manifest: V2AssetManifest): Map<string, V2Asset> {
  const index = new Map<string, V2Asset>();
  if (!manifest.release || !manifest.optimizerVersion || !Array.isArray(manifest.assets) || !manifest.assets.length) {
    throw new AssetLoadError('资源清单不完整，请重试。');
  }
  for (const entry of manifest.assets) {
    const { assetId, role, runtimePath, runtimeSha256, byteLength, optimizerVersion } = entry;
    if (!assetId || index.has(assetId) || !shaPattern.test(runtimeSha256) ||
        !Number.isSafeInteger(byteLength) || byteLength < 1 || optimizerVersion !== manifest.optimizerVersion ||
        (!modelRoles.has(role) && !imageRoles.has(role) && role !== 'audio')) {
      throw new AssetLoadError('资源清单校验失败，请重试。', assetId);
    }
    checkedPath(runtimePath);
    if (entry.pbr) Object.freeze(entry.pbr);
    // Invalid audio variants fail independently when selected. They must never block graphics.
    for (const variant of Object.values(entry.variants ?? {})) Object.freeze(variant);
    Object.freeze(entry.variants);
    index.set(assetId, Object.freeze(entry));
  }
  Object.freeze(manifest.assets);
  Object.freeze(manifest);
  return index;
}

async function readBytes(path: string, length: number, hash: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const options: RequestInit = { signal, redirect: 'error', cache: 'no-cache' };
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    // On LAN HTTP previews the browser can enforce integrity even without Web Crypto.
    const binary = hash.match(/../g)!.map(pair => String.fromCharCode(parseInt(pair, 16))).join('');
    options.integrity = 'sha256-' + btoa(binary);
  }
  const response = await fetch(checkedPath(path), options);
  if (!response.ok) throw new AssetLoadError('资源下载失败，请重试。');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== length) throw new AssetLoadError('资源下载不完整，请重试。');
  if (subtle) {
    const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
    const actual = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    if (actual !== hash.toLowerCase()) throw new AssetLoadError('资源校验失败，请重新下载。');
  }
  signal.throwIfAborted();
  return bytes;
}

function disposeModel({ scene }: GLTF): void {
  const resources = new Set<THREE.BufferGeometry | THREE.Material | THREE.Texture | THREE.Skeleton>();
  const bitmaps = new Set<ImageBitmap>();
  scene.traverse(node => {
    if (node instanceof THREE.SkinnedMesh) resources.add(node.skeleton);
    if (!(node instanceof THREE.Mesh || node instanceof THREE.Line || node instanceof THREE.Points)) return;
    resources.add(node.geometry);
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      if (resources.has(material)) continue;
      resources.add(material);
      for (const value of Object.values(material)) {
        if (!(value instanceof THREE.Texture)) continue;
        resources.add(value);
        if (typeof ImageBitmap !== 'undefined' && value.image instanceof ImageBitmap) bitmaps.add(value.image);
      }
    }
  });
  for (const resource of resources) resource.dispose();
  for (const bitmap of bitmaps) bitmap.close();
}

// Reserve a reference before awaiting decode so a fast release cannot invalidate another waiter.
class PrototypePool<T> {
  private readonly entries = new Map<V2Asset, { value: Promise<T>; refs: number }>();
  constructor(private readonly destroy: (resource: T) => void) {}

  async take(asset: V2Asset, load: () => Promise<T>) {
    let entry = this.entries.get(asset);
    if (!entry) {
      entry = { value: load(), refs: 0 };
      this.entries.set(asset, entry);
    }
    entry.refs++;
    try {
      const value = await entry.value;
      return { value, drop: () => {
        if (--entry.refs === 0) {
          this.entries.delete(asset);
          this.destroy(value);
        }
      } };
    } catch (cause) {
      if (this.entries.get(asset) === entry) this.entries.delete(asset);
      throw new AssetLoadError(cause instanceof AssetLoadError ? cause.message : '资源读取失败，请重试。', asset.assetId, cause);
    }
  }
}

export class AssetLoader {
  private readonly models = new PrototypePool<GLTF>(disposeModel);
  private readonly textures = new PrototypePool<THREE.Texture>(texture => texture.dispose());
  private readonly leases = new Set<() => void>();
  private readonly gltf = new GLTFLoader(new THREE.LoadingManager().setURLModifier(url => {
    // Production GLBs are self-contained. Only allow their in-memory image buffers.
    if (!url.startsWith('blob:') && !url.startsWith('data:')) throw new AssetLoadError('模型含有外部资源，请重试。');
    return url;
  }));
  private index = new Map<string, V2Asset>();
  private manifestRequest?: Promise<V2AssetManifest>;
  private requests = new AbortController();
  private disposed = false;
  private maxAnisotropy = 8;

  constructor(private readonly mobile = false) {}

  setMaxAnisotropy(n: number): void {
    this.maxAnisotropy = Number.isFinite(n) ? n : 1;
  }

  loadManifest(): Promise<V2AssetManifest> {
    if (this.disposed) return Promise.reject(new AssetLoadError('资源读取已停止。'));
    const { signal } = this.requests;
    this.manifestRequest ??= fetch(manifestUrl, { signal, cache: 'no-cache', redirect: 'error' })
      .then(async response => {
        if (!response.ok) throw new AssetLoadError('资源清单下载失败，请重试。');
        const data: V2AssetManifest = await response.json();
        signal.throwIfAborted();
        this.index = indexManifest(data);
        return data;
      })
      .catch(cause => {
        if (signal === this.requests.signal) this.manifestRequest = undefined;
        if (cause instanceof AssetLoadError) throw cause;
        throw new AssetLoadError('无法读取资源清单，请重试。', undefined, cause);
      });
    return this.manifestRequest;
  }

  retryManifest(): Promise<V2AssetManifest> {
    this.requests.abort();
    this.requests = new AbortController();
    this.manifestRequest = undefined;
    this.index.clear();
    return this.loadManifest();
  }

  getAsset(id: string): V2Asset {
    const asset = this.index.get(id);
    if (!asset) throw new AssetLoadError('资源清单缺少所需内容，请重新读取。', id);
    return asset;
  }

  audioVariant(id: string, format: AudioFormat) {
    const asset = this.getAsset(id);
    const variant = asset.variants?.[format];
    if (asset.role !== 'audio' || !variant || !variant.url.endsWith('.' + format) ||
        !shaPattern.test(variant.sha256) || !(variant.byteLength > 0)) {
      throw new AssetLoadError('该格式的声音暂不可用。', id);
    }
    checkedPath(variant.url);
    return variant;
  }

  async readAudio(id: string, format: AudioFormat, signal: AbortSignal): Promise<ArrayBuffer> {
    await this.loadManifest();
    const { url, byteLength, sha256 } = this.audioVariant(id, format);
    return readBytes(url, byteLength, sha256, signal);
  }

  private lease(cleanup: () => void): () => void {
    const release = () => { if (this.leases.delete(release)) cleanup(); };
    this.leases.add(release);
    return release;
  }

  async acquireModel(id: string): Promise<ModelLease> {
    const { signal } = this.requests;
    await this.loadManifest();
    const asset = this.getAsset(id);
    if (!modelRoles.has(asset.role) || !asset.runtimePath.endsWith('.glb')) {
      throw new AssetLoadError('所选资源不是模型，请重试。', id);
    }
    const { value, drop } = await this.models.take(asset, async () => {
      const bytes = await readBytes(asset.runtimePath, asset.byteLength, asset.runtimeSha256, signal);
      const gltf = await this.gltf.parseAsync(bytes, '');
      try {
        this.configureModel(gltf.scene, asset);
        return gltf;
      } catch (error) {
        disposeModel(gltf);
        throw error;
      }
    });
    try {
      signal.throwIfAborted();
      const skinned = asset.role === 'hero' || asset.role === 'pet';
      const scene = skinned ? cloneSkeleton(value.scene) as THREE.Group : value.scene.clone(true);
      const skeletons = new Set<THREE.Skeleton>();
      if (skinned) scene.traverse(node => {
        if (node instanceof THREE.SkinnedMesh) skeletons.add(node.skeleton);
      });
      scene.updateMatrixWorld(true);
      const release = this.lease(() => {
        scene.removeFromParent();
        for (const skeleton of skeletons) skeleton.dispose();
        drop();
      });
      return { scene, animations: value.animations, release };
    } catch (cause) {
      drop();
      throw new AssetLoadError('模型实例创建失败，请重试。', id, cause);
    }
  }

  private configureModel(scene: THREE.Group, asset: V2Asset): void {
    const { pbr } = asset;
    if (asset.role === 'enemy' || asset.role === 'boss' || asset.role === 'part') {
      if (!pbr || !(pbr.metallicFactor >= 0 && pbr.metallicFactor < 1) ||
          !(pbr.roughnessFactor >= 0.25 && pbr.roughnessFactor <= 1)) {
        throw new AssetLoadError('模型材质标定无效，请重新读取清单。');
      }
    }
    let count = 0;
    scene.traverse(node => {
      if (!(node instanceof THREE.Mesh)) return;
      count++;
      if (asset.role === 'vfx') {
        const mask = node.geometry.getAttribute('color');
        if (mask?.itemSize !== 4) throw new AssetLoadError('特效遮罩不完整，请重试。');
        for (let i = 0; i < mask.count; i++) {
          if (mask.getZ(i) !== 0) throw new AssetLoadError('特效遮罩校验失败，请重试。');
        }
        return;
      }
      for (const mat of Array.isArray(node.material) ? node.material : [node.material]) {
        if (!(mat instanceof THREE.MeshStandardMaterial) || !mat.map) {
          throw new AssetLoadError('模型材质读取失败，请重试。');
        }
        mat.metalness = asset.pbr?.metallicFactor ?? (mat.metalness === 1 ? 0.02 : mat.metalness);
        mat.roughness = THREE.MathUtils.clamp(asset.pbr?.roughnessFactor ?? mat.roughness ?? 0.72, 0.25, 1);
        mat.envMapIntensity = 0.65;
        this.sampler(mat.map, true);
        if (mat.emissiveMap) this.sampler(mat.emissiveMap, true);
        for (const map of [mat.roughnessMap, mat.metalnessMap, mat.alphaMap, mat.normalMap, mat.aoMap]) {
          if (map) this.sampler(map, false);
        }
      }
    });
    if (!count) throw new AssetLoadError('模型数据为空，请重试。');
  }

  private sampler(texture: THREE.Texture, color: boolean): void {
    texture.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    texture.anisotropy = Math.min(this.mobile ? 2 : 8, Math.max(1, this.maxAnisotropy));
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.generateMipmaps = true;
    texture.needsUpdate = true;
  }

  async acquireTexture(id: string): Promise<TextureLease> {
    const { signal } = this.requests;
    await this.loadManifest();
    const asset = this.getAsset(id);
    if (!imageRoles.has(asset.role) || !/\.(?:png|webp|jpe?g|svg)$/i.test(asset.runtimePath)) {
      throw new AssetLoadError('所选资源不是贴图，请重试。', id);
    }
    const { value: texture, drop } = await this.textures.take(asset, async () => {
      const bytes = await readBytes(asset.runtimePath, asset.byteLength, asset.runtimeSha256, signal);
      const type = asset.runtimePath.endsWith('.svg') ? 'image/svg+xml' : '';
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      try {
        const map = await new THREE.TextureLoader().loadAsync(url);
        if (asset.textureSize && (map.image.width !== asset.textureSize[0] || map.image.height !== asset.textureSize[1])) {
          map.dispose();
          throw new AssetLoadError('贴图尺寸与清单不符，请重试。');
        }
        map.wrapS = map.wrapT = THREE.ClampToEdgeWrapping;
        this.sampler(map, true);
        return map;
      } finally {
        URL.revokeObjectURL(url);
      }
    });
    if (signal.aborted) {
      drop();
      throw new AssetLoadError('贴图读取已取消。', id);
    }
    return { texture, release: this.lease(drop) };
  }

  dispose(): void {
    this.disposed = true;
    this.requests.abort();
    this.index.clear();
    this.manifestRequest = undefined;
    for (const release of this.leases) release();
  }
}
