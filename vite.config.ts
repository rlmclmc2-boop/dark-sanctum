import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { Connect, Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const manifestPath = 'assets/runtime/manifest.json';
const shaPattern = /^[0-9a-f]{64}$/;
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
type FileInfo = { byteLength: number; sha256: string };
type Asset = {
  assetId: string;
  role: string;
  optimizerVersion: string;
  parametersHash: string;
  sourcePath: string;
  sourceSha256: string;
  runtimePath: string;
  runtimeSha256: string;
  byteLength: number;
  variants: Record<string, FileInfo & { url: string; codec: string }>;
};

// One capture per rule binds the file stem to the producer's assetId.
const layouts = new Map([
  ['enemy', /^models\/enemies\/(enemy-[\w-]+)\.glb$/],
  ['boss', /^models\/bosses\/(enemy-[\w-]+)\.glb$/],
  ['part', /^models\/bosses\/(part-[\w-]+)\.glb$/],
  ['hero', /^models\/heroes\/(hero-4)\.glb$/],
  ['pet', /^models\/pets\/(pet-[0-5])\.glb$/],
  ['vfx', /^models\/vfx\/(vfx_(?:blossom_canopy|breath_cone|dome_shield|pillar_vortex|shock_crown|slash_crescent|thrust_lance))\.glb$/],
  ['particle', /^vfx_textures\/(vfx_tex_(?:arcane_rune|fire_ember|frost_crystal|lightning_arc|prism_star|smoke_steam|soft_glow|water_ripple))\.png$/],
  ['portrait', /^portraits\/(hero-4|cutin_hero_4|boss_[\w-]+)\.png$/],
  ['equipment', /^equipment\/(?:bg|frames|items)\/(equip_[\w@-]+)\.png$/],
  ['icon', /^icons\/([a-z][\w-]*)\.(?:svg|png)$/],
  ['audio', /^audio\/((?:amb|bgm|jingle|sfx)_[\w-]+)\.ogg$/],
]);
const requiredCounts = { enemy: 9, boss: 4, part: 6, hero: 1, pet: 6, vfx: 7, particle: 8 };

function readManifest(root: string) {
  const bytes = readFileSync(checkedPath(root, manifestPath));
  const { release, releaseNonce, optimizerVersion, assets }: {
    release: string; releaseNonce?: string; optimizerVersion: string; assets: Asset[];
  } = JSON.parse(bytes.toString('utf8'));
  if (typeof release !== 'string' || !/^[a-f0-9]{20}$/.test(release) || !Array.isArray(assets) ||
      typeof optimizerVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(optimizerVersion) ||
      (releaseNonce !== undefined && (typeof releaseNonce !== 'string' || !/^[a-f0-9]{32}$/.test(releaseNonce)))) {
    throw new Error('Invalid runtime manifest');
  }
  const prefix = `assets/runtime/versions/${release}/`;
  const ids = new Set<string>();
  const counts = new Map<string, number>();
  const files = new Map<string, FileInfo>();
  const raw = new Map<string, string>();
  function add(url: string, { byteLength, sha256 }: FileInfo) {
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0 || typeof sha256 !== 'string' || !shaPattern.test(sha256)) {
      throw new Error(`Invalid runtime file metadata: ${url}`);
    }
    const existing = files.get(url);
    if (existing && (existing.byteLength !== byteLength || existing.sha256 !== sha256)) {
      throw new Error(`Conflicting runtime entries: ${url}`);
    }
    files.set(url, { byteLength, sha256 });
  }
  for (const asset of assets) {
    const { assetId, role, sourcePath, sourceSha256, runtimePath, runtimeSha256, variants } = asset;
    if (typeof sourcePath !== 'string' || asset.optimizerVersion !== optimizerVersion ||
        typeof asset.parametersHash !== 'string' || !shaPattern.test(asset.parametersHash)) {
      throw new Error('Invalid runtime asset provenance');
    }
    // Raw source paths are provenance only. Never use them as copy URLs.
    const base = role === 'particle' ? 'assets/runtime/' : 'assets/';
    const generated = role === 'particle' && sourcePath === 'scripts/generate-vfx-textures.py';
    const path = generated ? `vfx_textures/${assetId}.png` : sourcePath.slice(base.length);
    const stem = layouts.get(role)?.exec(path)?.[1];
    if (!stem || (!generated && sourcePath !== base + path) || assetId !== (role === 'portrait' ? 'portrait-' : '') + stem ||
        /(?:cutin_)?hero[-_][01235](?!\d)/i.test(path) || ids.has(assetId.toLowerCase()) ||
        (runtimePath !== prefix + path && !(role === 'particle' && runtimePath === base + path))) {
      throw new Error(`Invalid or duplicate runtime asset: ${assetId} (${runtimePath})`);
    }
    ids.add(assetId.toLowerCase());
    counts.set(role, (counts.get(role) ?? 0) + 1);
    const optimized = role === 'enemy' || role === 'boss' || role === 'part';
    if (typeof sourceSha256 !== 'string' || !shaPattern.test(sourceSha256) ||
        (optimized || generated ? sourceSha256 === runtimeSha256 : sourceSha256 !== runtimeSha256)) {
      throw new Error(`Invalid source hash or raw model: ${assetId}`);
    }
    if (optimized) raw.set(sourcePath, sourceSha256);
    add(runtimePath, { byteLength: asset.byteLength, sha256: runtimeSha256 });
    if (!variants || typeof variants !== 'object' || Array.isArray(variants) ||
        Object.keys(variants).length !== (role === 'audio' ? 2 : 0)) {
      throw new Error(`Unexpected variants: ${assetId}`);
    }
    if (role === 'audio') {
      const { ogg, m4a } = variants;
      if (ogg?.url !== runtimePath || ogg.codec !== 'vorbis' ||
          m4a?.url !== runtimePath.slice(0, -4) + '.m4a' || m4a.codec !== 'mp4a.40.2') {
        throw new Error(`Invalid audio variants: ${assetId}`);
      }
      add(ogg.url, ogg);
      add(m4a.url, m4a);
    }
  }
  for (const [role, count] of Object.entries(requiredCounts)) {
    if (counts.get(role) !== count) throw new Error(`Expected ${count} runtime assets for ${role}`);
  }
  // Match release_id in the optimizer, retaining read access to the preceding snapshot.
  const identity = assets.map(a => [a.assetId, a.parametersHash, a.sourceSha256, a.runtimeSha256, a.variants.m4a?.sha256]);
  const serialized = JSON.stringify(releaseNonce === undefined ? identity : [releaseNonce, identity]);
  if (digest(Buffer.from(serialized)).slice(0, 20) !== release) throw new Error('Runtime release digest mismatch');
  return { bytes, files, raw };
}

function checkedPath(root: string, url: string, output = false) {
  // Check each existing ancestor, including the root, before traversing or creating a child.
  const segments = url.split('/');
  let file = resolve(root);
  for (let i = -1; i < segments.length; i++) {
    if (i >= 0) file = join(file, segments[i]);
    const leaf = i === segments.length - 1;
    if (output && leaf) break; // Exclusive creation below also rejects existing hard links.
    let stat = output ? lstatSync(file, { throwIfNoEntry: false }) : lstatSync(file);
    if (!stat && output) {
      mkdirSync(file);
      stat = lstatSync(file);
    }
    if (!stat || stat.isSymbolicLink() || !(leaf ? stat.isFile() : stat.isDirectory()) ||
        relative(file, realpathSync.native(file))) {
      throw new Error(`Missing or unsafe runtime path: ${file}`);
    }
  }
  return file;
}

function verifiedRelease(root: string) {
  const { bytes, files, raw } = readManifest(root);
  const denied = new Set(raw.values());
  // Also detect renamed binaries when the source tree is present in this checkout.
  const excluded = ['assets/fonts/NotoSansSC.ttf', ...raw.keys()];
  for (const n of [0, 1, 2, 3, 5]) {
    excluded.push(`assets/models/heroes/hero-${n}.glb`, `assets/portraits/hero-${n}.png`, `assets/portraits/cutin_hero_${n}.png`);
  }
  for (const path of excluded) {
    if (!existsSync(join(root, path))) continue;
    const hash = digest(readFileSync(checkedPath(root, path)));
    if (raw.has(path) && raw.get(path) !== hash) throw new Error(`Stale source hash: ${path}`);
    denied.add(hash);
  }
  // Buffer the validated snapshot so a later failure cannot cause a partial copy or a re-read.
  const snapshot = new Map<string, Buffer>();
  for (const [url, info] of files) {
    const data = readFileSync(checkedPath(root, url));
    if (data.length !== info.byteLength || digest(data) !== info.sha256 || denied.has(info.sha256)) {
      throw new Error(`Runtime asset failed verification: ${url}`);
    }
    snapshot.set(url, data);
  }
  snapshot.set(manifestPath, bytes);
  return snapshot;
}

function runtimeMiddleware(root: string, dev: boolean): Connect.NextHandleFunction {
  let revision = '';
  let files: Map<string, FileInfo>;
  return (req, res, next) => {
    const path = req.url?.split('?', 1)[0] ?? '';
    // Vite can also resolve files beneath the project root by their source paths.
    if (dev && /\/public\/assets\//i.test(path)) {
      res.writeHead(404).end();
      return;
    }
    if (!path.startsWith('/assets/runtime/')) return next();
    const url = path.slice(1);
    try {
      // The optimizer atomically replaces the manifest after validating the whole batch.
      const { ino, mtimeMs, size } = statSync(checkedPath(root, manifestPath));
      const current = `${ino}:${mtimeMs}:${size}`;
      if (current !== revision) {
        files = readManifest(root).files;
        revision = current;
      }
      if (url !== manifestPath && !files.has(url)) {
        res.writeHead(404).end();
        return;
      }
      checkedPath(root, url);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return next(error);
      res.writeHead(404).end();
      return;
    }
    // Delegate content types, HEAD and audio byte ranges to Vite's static server.
    req.url = dev ? `/public/${url}` : path;
    next();
  };
}

function runtimeAssets(): Plugin {
  let publicRoot: string;
  return {
    name: 'dark-sanctum-runtime-assets',
    configResolved(config) {
      publicRoot = join(config.root, 'public');
    },
    configureServer(server) {
      server.middlewares.use(runtimeMiddleware(publicRoot, true));
    },
    configurePreviewServer(server) {
      // Preview must expose exactly the published snapshot, even after another asset build.
      const output = resolve(server.config.root, server.config.build.outDir);
      server.middlewares.use(runtimeMiddleware(output, false));
    },
    writeBundle({ dir }) {
      if (!dir) throw new Error('Missing Vite output directory');
      for (const [url, data] of verifiedRelease(publicRoot)) {
        writeFileSync(checkedPath(dir, url, true), data, { flag: 'wx' });
      }
    },
  };
}

// The r174 WebGL entry embeds optional depth writers even when WebXR and
// logarithmic depth are disabled. Ship only the game's fixed-function depth path.
function fixedDepth(): Plugin {
  return {
    name: 'dark-sanctum-fixed-depth',
    apply: 'build',
    enforce: 'pre',
    transform(source, id) {
      if (!id.endsWith('/three/build/three.module.js')) return;
      const code = source
        .replace(/^var (logdepthbuf_\w+) = ".*";$/gm, "var $1 = '';")
        .replace(/^\s*'#define (gl_\w+)EXT \1',/gm, '')
        .replace(/const _occlusion_vertex = [\s\S]*?class WebXRDepthSensing \{/, 'class WebXRDepthSensing {')
        .replace(/getMesh\( cameraXR \) \{[\s\S]*?return this\.mesh;\s*\}/, 'getMesh() { return null; }');
      if (code.includes('_occlusion_fragment') || code.includes('getMesh( cameraXR ) {') ||
          /#define gl_\w+EXT gl_|gl_\w+Depth\s*=/.test(code)) {
        this.error('Review Three.js depth shader support after upgrading the WebGL entry.');
      }
      return { code, map: null };
    },
  };
}

export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [runtimeAssets(), fixedDepth()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Keep the stable Three.js libraries cacheable across changes to spell shaders.
          if (id.includes('/node_modules/three/build/three.core.')) return 'three-core';
          if (id.includes('/node_modules/three/build/')) return 'three-webgl';
          if (id.includes('/node_modules/three/examples/')) return 'three-addons';
          if (id.includes('/src/engine/')) return 'engine';
        },
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
  },
});
