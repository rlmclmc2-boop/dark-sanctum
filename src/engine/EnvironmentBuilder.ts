import * as THREE from 'three';
import type { ArenaId, ArenaLayout, DeepReadonly, GameSettings, WorldSnapshot } from '../types/game';
import type { AssetLoader, ModelLease } from './AssetLoader';
import type { GroundCullBounds, TierProfile } from './SceneManager';

const PRESETS = {
  crypt: {
    fog: [0x0e1018, 0.0155], sky: [0x99b3e2, 0x30212a, 0.86],
    key: [0xd4e4ff, 2.08, -10, 18, 7], rim: [0x72bbff, 1.39, 8, 7, -11],
    torch: [0xffad57, 4.35, 7.6], floor: [0x303440, 0.72, 0.055], wall: 0x393c4a,
  },
  marsh: {
    fog: [0x0b1516, 0.0170], sky: [0x87c7c2, 0x25271c, 0.90],
    key: [0xc9ecdf, 1.86, -9, 17, 8], rim: [0x57d6ce, 1.38, 8, 6, -10],
    torch: [0xffc268, 4.15, 7.3], floor: [0x2c3934, 0.78, 0.015], wall: 0x30413e,
  },
  foundry: {
    fog: [0x150d0f, 0.0148], sky: [0xa5b0cc, 0x431c10, 0.84],
    key: [0xffd7bb, 2.04, -9, 17, 6], rim: [0x84b6ff, 1.57, 7, 7, -11],
    torch: [0xff8139, 4.05, 7.2], floor: [0x303642, 0.66, 0.38], wall: 0x42302c,
  },
  citadel: {
    fog: [0x110c1a, 0.0158], sky: [0xb09ae2, 0x332038, 0.94],
    key: [0xe3d6ff, 2.06, -11, 16, 6], rim: [0xffc566, 1.69, 10, 6, -9],
    torch: [0xffcb78, 4.35, 7.6], floor: [0x382f49, 0.66, 0.08], wall: 0x3c334e,
  },
} as const;

// The player lantern competes for a spare spell-light slot so the entire arena
// stays within the mobile light budget, even during an extraction.
export function arenaLantern(id: ArenaId) {
  return PRESETS[id].torch;
}

type Layout = DeepReadonly<ArenaLayout>;
type Surface = 'floor' | 'pillar' | 'wall';

const MAX_SHADOW_SIZE = 2048;

function environmentShadowSize({ tier, shadowSize }: TierProfile): number {
  return Math.min(shadowSize, tier === 0 ? MAX_SHADOW_SIZE : 1024);
}

function configureKeyShadow(light: THREE.DirectionalLight, extent: number, near: number, far: number): void {
  const shadow = light.shadow;
  Object.assign(shadow.camera, { left: -extent, right: extent, bottom: -extent, top: extent, near, far });
  shadow.camera.updateProjectionMatrix();
  shadow.bias = -0.00035;
  shadow.normalBias = 0.025;
  shadow.radius = 2.5;
}

function updateKeyShadow(light: THREE.DirectionalLight, enabled: boolean, size: number): boolean {
  const shadow = light.shadow;
  if (light.castShadow === enabled && shadow.mapSize.x === size && shadow.mapSize.y === size) return false;
  // Three allocates a new render target on the next requested shadow pass.
  shadow.map?.dispose();
  shadow.map = null;
  shadow.mapSize.set(size, size);
  light.castShadow = enabled;
  shadow.needsUpdate = enabled;
  return true;
}

// Radius as a fraction of the collider, then height in metres. The same
// one-metre profile is scaled independently by each supplied XZ radius.
const PROFILES: Record<ArenaId, [number, number][]> = {
  crypt: [[0.82, 0.52], [0.77, 0.72], [0.69, 0.76], [0.64, 3.18], [0.72, 3.24],
    [0.72, 3.33], [0.88, 3.55], [0.89, 3.75], [0.74, 3.8], [0.67, 3.66], [0, 3.66]],
  marsh: [[0.70, 0.49], [0.51, 0.56], [0.15, 0.58], [0.145, 0.85],
    [0.21, 0.95], [0.12, 1.10], [0.08, 1.83], [0.43, 2.06], [0.75, 1.53], [0.88, 1.47], [0.86, 1.68],
    [0.76, 1.77], [0.66, 2.12], [0.51, 2.95], [0.37, 3.20], [0.14, 3.27],
    [0.12, 3.61], [0, 3.61]],
  foundry: [[0.85, 0.49], [0.8, 0.69], [0.83, 0.76], [0.8, 0.91], [0.65, 1],
    [0.65, 2.75], [0.84, 2.87], [0.84, 3.04], [0.71, 3.18], [0.71, 3.31],
    [0.95, 3.42], [0.95, 3.58], [0.65, 3.68], [0.54, 3.21], [0.50, 3.21], [0, 3.21]],
  citadel: [[0.76, 0.63], [0.66, 0.67], [0.56, 0.84], [0.52, 3.34], [0.59, 3.55],
    [0.74, 3.93], [0.88, 4.04], [0.88, 4.19], [0.72, 4.22], [0.65, 4.14], [0.56, 4.19], [0, 4.19]],
};

function pillarGeometry(id: ArenaId) {
  const profile: [number, number][] = [[1, 0], [1, 0.2], [0.95, 0.26], [0.94, 0.4], ...PROFILES[id]];
  const segments = 24;
  const geometry = new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), segments);
  const vertex = geometry.getAttribute('position');
  // Recess flutes above the plinth. Never expand beyond the collision disk.
  for (let i = 0; i < vertex.count; i++) {
    const angle = Math.floor(i / profile.length) * Math.PI * 2 / segments;
    const y = vertex.getY(i);
    const flute = id === 'marsh' ? 0.018 : id === 'citadel' ? 0.16 : 0.09;
    const fluteMaxY = id === 'foundry' ? 2.75 : 3.4;
    const scale = y >= 0.72 && y <= fluteMaxY ? 1 - flute * (0.5 - Math.cos(angle * 8) * 0.5) ** 3 : 1;
    const radial = Math.hypot(vertex.getX(i), vertex.getZ(i));
    const fracture = id === 'crypt' && y > 3.4 ? radial * Math.max(0, Math.sin(angle + 0.4)) ** 8 * 0.38 : 0;
    // Lift a broken wedge out of the bell skirt. Its recessed inside and
    // displaced clapper share the column mesh, shadow and cutaway.
    const lip = id === 'marsh' && y >= 1.45 && y < 2.1 && radial > .6;
    const chip = lip ? Math.max(0, Math.cos(angle - .14)) ** 10 * (.43 + .25 * Math.sin(angle * 17)) : 0;
    const tilt = id === 'marsh' && y > .58 && radial < .3 && y < 1.8 ? -.19 : 0;
    const breach = id === 'citadel' && y > 3.5
      ? (.12 + .54 * Math.max(0, Math.cos(angle - 1.1)) ** 4) * radial * (.7 + .3 * Math.sin(7 * angle)) : 0;
    vertex.setXYZ(i, vertex.getX(i) * scale + tilt, y - fracture + chip - breach, vertex.getZ(i) * scale);
  }
  geometry.computeVertexNormals();
  return geometry;
}

/** A pointed arcade with a stepped coping, extending outward from the walkable edge. */
function wallBayGeometry() {
  const vertices: number[] = [], uv: number[] = [], index: number[] = [];
  const segments = 8;
  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    const arch = Math.pow(1 - Math.abs(2 * u - 1), 0.58);
    const top = 2.4 + arch * 0.86;
    const inset = Math.min(1, arch * 2.3) * 0.18;
    const crossSection = [[0, 0], [0.32, 0], [0.43, inset], [top - 0.35, inset],
      [top - 0.2, 0], [top, 0], [top + 0.07, 0.12], [top + 0.07, 0.65], [top, 0.78], [0, 0.78]];
    for (const [j, [y, depth]] of crossSection.entries()) {
      const a = vertices.length / 3;
      vertices.push(u - 0.5, y, -depth);
      uv.push(u, y);
      if (i > 0 && j > 0) {
        const b = a - crossSection.length;
        index.push(b - 1, a - 1, a, b - 1, a, b);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geometry.setIndex(index);
  geometry.computeVertexNormals();
  return geometry;
}

let cachedStoneNoiseBytes: Uint8Array | undefined;

function periodicHash(ix: number, iy: number, period: number, seed: number): number {
  const x = ((ix % period) + period) % period;
  const y = ((iy % period) + period) % period;
  let h = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function periodicNoise(u: number, v: number, period: number, seed: number): number {
  const px = u * period;
  const py = v * period;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const n00 = periodicHash(ix, iy, period, seed);
  const n10 = periodicHash(ix + 1, iy, period, seed);
  const n01 = periodicHash(ix, iy + 1, period, seed);
  const n11 = periodicHash(ix + 1, iy + 1, period, seed);
  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sy;
}

/** Pre-bake 256x256 seamless 4-channel stone noise once per page load (replaces 38 GLSL hashes/px). */
function createStoneNoiseTexture(): THREE.DataTexture {
  const size = 256;
  if (!cachedStoneNoiseBytes) {
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++) {
        const u = x / size;
        // R: macro FBM (32m tile -> 0.125 / 0.25 cyc/m)
        const r = 0.66 * periodicNoise(u, v, 4, 11) + 0.34 * periodicNoise(u, v, 8, 23);
        // G: mid FBM (16m tile -> 0.50 / 1.00 cyc/m)
        const g = 0.66 * periodicNoise(u, v, 8, 37) + 0.34 * periodicNoise(u, v, 16, 53);
        // B: mineral grain (3.265m tile -> 9.8 / 19.6 cyc/m, hardware mipmapped)
        const b = 0.62 * periodicNoise(u, v, 32, 71) + 0.38 * periodicNoise(u, v, 64, 89);
        // A: independent low-frequency warp for worn edges and the cut of each slab.
        const a = 0.66 * periodicNoise(u, v, 6, 107) + 0.34 * periodicNoise(u, v, 13, 131);
        const idx = (y * size + x) * 4;
        data[idx] = Math.min(255, Math.max(0, Math.round(r * 255)));
        data[idx + 1] = Math.min(255, Math.max(0, Math.round(g * 255)));
        data[idx + 2] = Math.min(255, Math.max(0, Math.round(b * 255)));
        data[idx + 3] = Math.min(255, Math.max(0, Math.round(a * 255)));
      }
    }
    cachedStoneNoiseBytes = data;
  }
  const tex = new THREE.DataTexture(cachedStoneNoiseBytes, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

const STONE_AND_EMBERS = /* glsl */ `
  float stoneHash(vec2 p) {
    vec3 a = fract(vec3(p.xyx) * vec3(.1031,.1030,.0973));
    a += dot(a, a.yzx + 33.33);
    return fract((a.x + a.y) * a.z);
  }
  float mineral(vec2 p) {
    vec2 f = fract(p), b = floor(p);
    f = f*f*(3.-2.*f);
    return mix(mix(stoneHash(b), stoneHash(b+vec2(1,0)),f.x),
               mix(stoneHash(b+vec2(0,1)),stoneHash(b+1.),f.x),f.y);
  }
  // Patches of dark clinker interrupt the hot centre and the bright inner lip.
  vec3 emberBed(vec2 p, float r, float aa, vec3 tint) {
    float cinder = mineral(p * 5.) * .68 + mineral(p * 12.) * .32;
    float heat = smoothstep(.36,.69,cinder) * (1. - smoothstep(.53,.78,r));
    float ring = 1. - smoothstep(.022,.064 + aa,abs(r - .84));
    float coal = .075 + 1.32 * heat + 1.68 * ring * (.56 + .58 * cinder);
    return tint * vec3(1.12,.53,.28) * coal + vec3(1.4,.61,.086) * heat * heat * heat;
  }
`;

const SURFACE_INPUTS = /* glsl */ `
  varying vec3 vArenaPos;
  varying vec2 vArenaUv;
  uniform vec2 uFocus;
  uniform float uTime;
  ${STONE_AND_EMBERS}
  #ifdef CRYPT
    const vec3 fireTint = vec3(1.,.266,.024);
  #elif defined(MARSH)
    const vec3 fireTint = vec3(1.,.432,.064);
  #elif defined(FOUNDRY)
    const vec3 fireTint = vec3(1.,.162,.018);
  #else
    const vec3 fireTint = vec3(1.,.485,.081);
  #endif
  #ifdef ARENA_PILLAR
    varying float vFire;
  #endif
  float lineMask(float distanceToLine, float w, float aa) {
    return 1. - smoothstep(w, w + aa, abs(distanceToLine));
  }
  // Filter both edges so even subpixel cuts lose coverage as the camera recedes.
  float carvedLine(float d, float halfWidth, float aa) {
    return smoothstep(-aa, aa, d + halfWidth) - smoothstep(-aa, aa, d - halfWidth);
  }
  #ifdef ARENA_FLOOR
    uniform vec4 uPillars[8];
    uniform vec4 uHeatWaves[4];
    uniform sampler2D uStoneNoise;
    uniform float uFloorBump;
  #else
    uniform vec4 uOccluded[12];
    uniform int uOccludedCount;
    uniform float uEyeHeight;
  #endif
`;

const FLOOR_FINISH = /* glsl */ `
  vec2 ground = vArenaPos.xz;
  // Refract the flagstone seams locally. Silhouettes and warning projections stay fixed.
  for (int i=0; i<4; ++i) {
    vec4 wave=uHeatWaves[i];
    if (wave.w<=0.) break;
    vec2 dir=vArenaPos.xz-wave.xy;
    float d=length(dir), delta=d-wave.z;
    float band=1.-smoothstep(.05,.46,abs(delta));
    ground+=dir/max(.1,d)*sin(delta*9.2)*band*wave.w;
  }
  float macroWear = texture2D(uStoneNoise, ground * .03125).r;
  vec4 weather = texture2D(uStoneNoise, ground * .0625 + vec2(macroWear * .168, -macroWear * .138));
  float midWear = weather.g;
  vec4 fineSample = texture2D(uStoneNoise, ground * .30625 + vec2(midWear * .24, -macroWear * .19));
  float wear = clamp(.44 * macroWear + .56 * midWear, 0., 1.);
  float grain = fineSample.b;
  float originDist = length(ground);
  // Measure the pixel footprint before staggering rows or folding at a seam.
  // A merged pair shares a single coordinate system, tint and wear pattern.
  vec2 course = ground;
  #if defined(CRYPT) || defined(MARSH)
    course += (midWear - .5) * vec2(.095,.064);
    float row = floor(course.y / 1.73);
    vec2 slabSize = vec2(mix(2.28, 3.52, stoneHash(vec2(row, 19.7))), 1.73);
    vec2 tile = course / slabSize;
    tile.x += stoneHash(vec2(row, 7.13)) * 2.1;
  #elif defined(CITADEL)
    mat2 diagonal = mat2(.7071, .7071, -.7071, .7071);
    course = diagonal * ground + (midWear - .5) * .047;
    vec2 slabSize = vec2(2.15);
    vec2 tile = course / slabSize;
  #else
    vec2 slabSize = vec2(3.7, 1.83);
    vec2 tile = course / slabSize;
    float row = floor(tile.y);
    tile.x += .5 * mod(row, 2.) + (stoneHash(vec2(row, 5.1)) - .5) * .28;
  #endif
  vec2 slabKey = floor(tile);
  #ifndef FOUNDRY
    float pairStart = floor(tile.x * .5) * 2.;
    if (stoneHash(vec2(pairStart, slabKey.y) + vec2(3.1, 11.7)) > .59) {
      slabKey.x = pairStart;
      tile.x *= .5;
      slabSize.x *= 2.;
    }
  #endif
  vec2 cellLocal = fract(tile) - .5;
  vec2 local = abs(cellLocal);
  vec2 edgeDist = (.5 - local) * slabSize;
  vec2 footprint = max(vec2(.003), .58 * fwidth(course));
  vec2 gap = vec2(carvedLine(edgeDist.x,.019,footprint.x), carvedLine(edgeDist.y,.019,footprint.y));
  float relief = (1. - gap.x) * (1. - gap.y);
  vec2 bevel = vec2(carvedLine(edgeDist.x-.047,.026,footprint.x),
                    carvedLine(edgeDist.y-.047,.026,footprint.y)) * relief;
  vec2 slope = sign(cellLocal) * bevel;
  float rim = max(bevel.x, bevel.y);
  float slabTone = stoneHash(slabKey);
  float slabTemp = stoneHash(slabKey + vec2(41.2, 13.7));
  float burnish = stoneHash(slabKey + vec2(18.3, 71.5));
  float inset = min(edgeDist.x, edgeDist.y);
  float faceWear = smoothstep(.044, .29 + .14 * weather.a, inset);
  float polish = faceWear * clamp(.10 + .65 * burnish + .34 * wear + .23 * (fineSample.a - .5), .12, 1.);
  vec3 slabHue = mix(vec3(.74,.91,1.17), vec3(1.55,1.06,.69), smoothstep(.12,.95,slabTemp));
  #ifndef CRYPT
    slabHue = mix(vec3(1.), slabHue, .61);
  #endif
  float variation = (.56 + .66 * slabTone + .32 * (midWear - .5) + .20 * (fineSample.a - .5)
                   + .21 * (grain - .5)) * (.72 + .48 * macroWear);
  diffuseColor.rgb *= slabHue * variation * (.22 + .78 * relief) * (.73 + .27 * faceWear);
  float wetness = 0.;
  #ifdef FOUNDRY
    // Flush pins pick up reflected light without a painted socket around each one.
    float aa = footprint.y / slabSize.y;
    float seamX = .5 - local.x, seamY = .5 - local.y;
    float rolling = texture2D(uStoneNoise, ground * vec2(.026, .49)).b;
    float lap = 1. - smoothstep(.028, .044 + aa, seamY);
    float pin = carvedLine(length(edgeDist - vec2(.16,.125)), .019 + .012 * slabTone,
                          max(footprint.x,footprint.y)) * (.22 + .72 * burnish);
    diffuseColor.rgb *= (.78 + .44 * rolling) * (1. - .48 * lap + .34 * pin);
    diffuseColor.rgb += vec3(.012,.013,.015) * carvedLine(seamY-.043,.006,aa);
    float carbon = smoothstep(.47, .83, macroWear);
    diffuseColor.rgb *= 1. - carbon * .45;
    float slot = carvedLine(seamY, .009, aa) * smoothstep(.09,.16,seamX);
    float slag = smoothstep(.42, .62, midWear * .7 + macroWear * .3);
    totalEmissiveRadiance += vec3(.145,.014,.003) * slot * slag * (.73 + .27 * grain);
  #elif defined(CITADEL)
    float brass = carvedLine(inset - .122, .012, max(footprint.x, footprint.y)) * smoothstep(.49, .72, wear);
    diffuseColor.rgb = mix(diffuseColor.rgb,vec3(.085,.061,.029),brass * .64);
    // A single skewed rose window. Broken transoms interrupt the oblique
    // light, and the offset occulting disc leaves an open crescent.
    vec2 pane = ground - vec2(6.85,-3.65);
    pane.x += .64 * pane.y;
    pane.y *= .72;
    float lancet = abs(pane.x) + .43 * max(0., -pane.y + .7);
    float windowMask = (1. - smoothstep(3.68,3.85,lancet)) * (1. - smoothstep(4.9,5.2,abs(pane.y)));
    float bars = lineMask(abs(fract(pane.x * .61) - .5)-.5,.025,.034) * smoothstep(1.85,2.14,length(pane));
    float lead = max(bars, lineMask(abs(pane.y)-2.55,.065,.06));
    float eclipse = smoothstep(1.63,1.72,length(pane - vec2(.33,-.24)));
    float corona = (1. - smoothstep(1.81,1.96,length(pane))) * eclipse;
    float panes = windowMask * (.27 + .65 * corona) * eclipse * (1. - lead) * (.51 + .49 * midWear);
    totalEmissiveRadiance += vec3(.098,.054,.017) * panes * (.28 + .72 * relief);
  #elif defined(MARSH)
    // Broad pools and silt tidemarks. Never put grain
    // into the water normal: individual specular pixels read as loot.
    float basin = macroWear * .60 + midWear * .35 + fineSample.r * .05;
    wetness = smoothstep(.385, .53, basin);
    float silt = lineMask(basin - .432, .008, .018) * (.55 + .45 * grain);
    vec3 peat = diffuseColor.rgb * vec3(.87, .98, .74) + vec3(.014,.013,.006)*silt;
    vec3 water = mix(vec3(.014,.048,.042), vec3(.006,.021,.027),smoothstep(.49,.76,basin));
    diffuseColor.rgb = mix(peat,water,wetness * .94);
  #else
    float moss = smoothstep(.55, .82, macroWear) * (1. - .55 * relief);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.019, .030, .038), moss * .55);
  #endif
  float groove = (1. - relief) * (1. - wetness);
  #ifndef FOUNDRY
    // A short fracture starts at one joint and dies inside the stone. Measure
    // its signed distance in metres so a merged slab doesn't stretch the bevel.
    float fault = stoneHash(slabKey + vec2(8.4, 32.7));
    float side = slabTemp < .5 ? -1. : 1.;
    float run = (.5 + side * cellLocal.y) * slabSize.y;
    float tilt = (burnish - .5) * 1.86;
    float bend = (slabTone - .5) * 1.32;
    float joint = .21 + .37 * slabTone;
    vec2 cutNormal = normalize(vec2(1., -side * (tilt + bend * step(joint,run))));
    float cut = ((cellLocal.x + .63 * (slabTemp - .5)) * slabSize.x - tilt * run
               - bend * max(0.,run - joint) + .37 * (weather.a - .5) + .11 * (fineSample.a - .5)) * cutNormal.x;
    float depth = relief * (1. - wetness) * smoothstep(.68,.88,fault)
                * (1. - smoothstep(.28,.76 + .67 * slabTone,run));
    float width = .084 + .043 * weather.a + .55 * max(footprint.x,footprint.y);
    float recess = depth * (1. - smoothstep(.0,width,abs(cut)));
    float flank = depth * (1. - smoothstep(.0,width*.72,abs(abs(cut) - width*.74)));
    slope -= cutNormal * sign(cut) * flank * .65;
    diffuseColor.rgb *= 1. - .18 * recess + .085 * flank;
    groove = max(groove, .25 * recess);
  #endif
  #ifdef CITADEL
    slope = transpose(diagonal) * slope;
  #endif
  diffuseColor.rgb *= 1. + (1. - wetness) * (.39 * rim + dot(slope, vec2(-.24,.17)));
  // Warm spill reaches just over two stone courses beyond the plinth.
  float clearance = 100.;
  float brazierPool = 0.;
  const float reach = 5.2;
  for (int i=0; i<8; ++i) {
    vec4 pil = uPillars[i];
    vec2 dp = vArenaPos.xz - pil.xy;
    float maxR = pil.z + reach;
    float d2 = dot(dp, dp);
    if (d2 < maxR * maxR) {
      float dist = sqrt(d2);
      float pDist = max(0.,dist - pil.z);
      clearance = min(clearance, pDist);
      float fall = (1. - smoothstep(.12,reach,pDist)) / (1. + .19 * pDist * pDist);
      // Broad, overlapping lobes from the flutes, with softer oblique spill.
      vec2 dir = dp / max(.1,dist);
      float aperture = .72 + .28 * abs(dir.y) - .12 * dir.x * dir.y;
      brazierPool += fall * pil.w * aperture;
    }
  }
  float contact = (.32 + .68 * smoothstep(-.025,.19,clearance)) * (.62 + .38 * smoothstep(0.,.88,clearance));
  diffuseColor.rgb *= contact;
  // Recesses occlude the local bounce too, keeping the column foot anchored.
  brazierPool *= contact * (1. - .82 * groove) * (.61 + .30 * polish + .31 * rim + .24 * midWear);
  totalEmissiveRadiance += fireTint * .56 * brazierPool;
  // Stronger perimeter vignette & wall AO darkening within 7.5m of the +/-50m boundary.
  float wallClear = 50. - max(abs(vArenaPos.x), abs(vArenaPos.z));
  float cornerVignette = 1. - .22 * smoothstep(42., 68., originDist);
  diffuseColor.rgb *= (.36 + .64 * smoothstep(0., 7.5, wallClear)) * cornerVignette;
  diffuseColor.rgb = clamp(diffuseColor.rgb, vec3(.001), vec3(.145));
`;

const CUTAWAY = { depth: 0.35, halfWidth: 0.72, center: 0.55, halfHeight: 0.85, max: 0.55 } as const;
const BAYER_4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

export function pillarCutawayFade(dx: number, dz: number, height: number) {
  const smooth = (lo: number, hi: number, value: number) => THREE.MathUtils.smoothstep(value, lo, hi);
  const screenY = 0.8660254 * dz - 0.5 * height;
  return CUTAWAY.max * smooth(CUTAWAY.depth, 0.58, dz) * smooth(0.35, 0.72, height)
    * (1 - smooth(0.46, CUTAWAY.halfWidth, Math.abs(dx)))
    * (1 - smooth(0.59, CUTAWAY.halfHeight, Math.abs(screenY + CUTAWAY.center)));
}

const MASONRY_FINISH = /* glsl */ `
  float h = vArenaPos.y;
  float a = vArenaUv.x;
  float wear = mineral(vArenaPos.xz*3. + h*vec2(.5,2.1));
  float heightAA = max(.005,.58*fwidth(h));
  float baseAO = (.32 + .68*smoothstep(0.,.23,h)) * (.71 + .29*smoothstep(.07,.74,h));
  float plinth = carvedLine(h-.24,.027,heightAA);
  diffuseColor.rgb *= (.73 + .47*wear) * baseAO;
  #ifdef ARENA_PILLAR
    float face = abs(fract(a*8.)-.5);
    float faceAA = max(.006,4.64*fwidth(a));
    float shaft = smoothstep(.60,.69,h) * (1.-smoothstep(3.21,3.29,h));
    float channel = carvedLine(face-.36, .039, faceAA) * shaft;
    float bands = max(carvedLine(h-.34,.045,heightAA),carvedLine(h-3.18,.056,heightAA));
    float plate = max(channel,bands);
    float lip = max(plinth, max(carvedLine(face-.295,.021,faceAA) * shaft,
      max(carvedLine(h-.42,.022,heightAA),carvedLine(h-3.28,.032,heightAA))));
    float capBevel = smoothstep(3.2, 3.85, h);
    diffuseColor.rgb *= 1. + .32 * capBevel * (1. - .35 * wear) - .29 * channel;
    // The camera sees the top of each capital. Set a shallow segmented
    // stone rebate just inside the worn edge, following the lathed radius.
    float radius = vArenaUv.y;
    float radialAA = max(.006,.58*fwidth(radius));
    float cap = smoothstep(3.12,3.56,h) * smoothstep(.34,.53,radius);
    float cuts = carvedLine(face,.022,faceAA) * smoothstep(.55,.68,radius);
    float rebate = max(cuts,carvedLine(radius-.595,.023,radialAA)) * cap;
    diffuseColor.rgb *= 1. - .52 * rebate;
    lip = max(lip,cap * carvedLine(radius-.65,.026,radialAA) * (1.-cuts));
    // The middle of each lathed flute is recessed. Keep the bright filament
    // inside a dark reveal and stop it below the capital or bell shoulder.
    #ifdef MARSH
      vec2 opening = vec2(1.79,2.85);
    #elif defined(FOUNDRY)
      vec2 opening = vec2(1.04,2.69);
    #elif defined(CITADEL)
      vec2 opening = vec2(.94,3.23);
    #else
      vec2 opening = vec2(.87,2.86);
    #endif
    float lantern = smoothstep(opening.x,opening.x+.16,h)
                  * (1. - smoothstep(opening.y-.12,opening.y,h + face * 1.48));
    float glass = lantern * carvedLine(face,.14,faceAA);
    float wick = lantern * carvedLine(face,.049,faceAA) * (.72 + .44 * wear);
    diffuseColor.rgb *= 1. - .64 * lantern * (1. - smoothstep(.18,.27,face));
    vec3 flame = fireTint * vFire;
    float reflectedFire = smoothstep(.14,.50,h) * (1. - smoothstep(.53,.87,h));
    float spill = smoothstep(.67,.91,radius) * (1. - smoothstep(.0,.32,face));
    totalEmissiveRadiance += flame * (.26 * glass + 1.63 * wick + .15 * plinth + .067 * bands
                           + reflectedFire * (.046 + .097 * spill));
    #if defined(CRYPT) || defined(FOUNDRY)
      #ifdef FOUNDRY
        float bowlRadius = .54;
        float hearth = smoothstep(3.15,3.20,h);
        float grate = carvedLine(fract(vArenaPos.x * 2.15)-.5,.066,max(.02,1.25*fwidth(vArenaPos.x)));
        hearth *= 1. - .88 * grate;
      #else
        float bowlRadius = .67;
        float hearth = smoothstep(3.30,3.40,h);
      #endif
      hearth *= 1. - smoothstep(bowlRadius-.015,bowlRadius+.012,radius);
      diffuseColor.rgb *= 1. - .80 * hearth;
      if (hearth > 0.) {
        totalEmissiveRadiance += vFire * hearth * emberBed(vArenaPos.xz,radius/bowlRadius,radialAA/bowlRadius,fireTint);
      }
    #endif
    #ifdef FOUNDRY
      plate = max(plate, lineMask(h-2.95,.084,.012));
      plate *= .62;
    #elif defined(MARSH)
      plate = max(.26 * plate, lineMask(h-1.68,.055,.015));
      plate *= .46 + .54 * wear;
      diffuseColor.rgb *= mix(vec3(.62,1.,.78), vec3(1.), wear);
      float split = lineMask(fract(a*3.) - .42 - wear*.21,.008,.01);
      float shoulder = lineMask(h-2.94,.021,.024) + lineMask(h-3.05,.013,.018);
      float verdigris = smoothstep(.34,.73,wear)*smoothstep(1.5,2.6,h);
      diffuseColor.rgb *= 1.-split*.8*step(h,2.84);
      diffuseColor.rgb += vec3(.014,.067,.048)*verdigris;
      totalEmissiveRadiance += vec3(.060,.048,.017)*shoulder*(.28+.72*wear);
    #elif defined(CITADEL)
      plate = max(plate,lineMask(h-4.112,.056,.016));
      float leaf = smoothstep(.32,.58,wear + .14 * sin(31. * a + h * 4.));
      plate *= leaf * (1.-smoothstep(4.11,4.19,h));
      float scar = lineMask(fract(5.*a+wear*.16)-.52,.011,.018);
      diffuseColor.rgb *= 1.-.69*scar*smoothstep(2.7,3.4,h);
      totalEmissiveRadiance += vec3(.136,.070,.015) * plate * (.35 + .65 * wear);
      diffuseColor.rgb *= 1. - step(4.18,h)*.65;
    #endif
  #else
    float arch = 2.14 + .86 * pow(max(0.,1.-abs(2.*a-1.)),.58);
    float archAA = max(.006,.58*fwidth(h-arch));
    float pierAA = max(.002,.58*fwidth(a));
    float plate = max(carvedLine(h-arch,.054,archAA),carvedLine(abs(a-.5)-.44,.019,pierAA));
    float lip = max(plinth, max(carvedLine(h-arch-.107,.028,archAA),
      carvedLine(abs(a-.5)-.403,.009,pierAA)));
    float recess = smoothstep(.06,.12,min(a,1.-a)) * smoothstep(.46,.57,h) * (1.-smoothstep(-.1,0.,h-arch));
    diffuseColor.rgb *= 1. - .69 * recess;
    #ifdef CITADEL
      totalEmissiveRadiance += vec3(.122,.06,.015)*plate;
    #endif
  #endif
  diffuseColor.rgb *= 1. + .56 * lip;
  diffuseColor.rgb = mix(diffuseColor.rgb,vec3(.19,.103,.042)*(.47+.62*wear)*baseAO,plate);
  {
    vec2 delta = vArenaPos.xz - uFocus;
    float screenY = .8660254 * delta.y - .5 * h;
    float fade = ${CUTAWAY.max} * smoothstep(${CUTAWAY.depth},.58,delta.y) * smoothstep(.35,.72,h)
      * (1.-smoothstep(.46,${CUTAWAY.halfWidth},abs(delta.x)))
      * (1.-smoothstep(.59,${CUTAWAY.halfHeight},abs(screenY+${CUTAWAY.center})));
    // Project this masonry sample back onto the ground along the actual
    // camera ray. Off-axis columns lean away from the centre in perspective.
    vec2 eye = uFocus + vec2(0., uEyeHeight * .57735027);
    vec2 footRay = vArenaPos.xz + (vArenaPos.xz - eye) * h / max(1.,uEyeHeight-h);
    for (int i=0; i<12; ++i) {
      if (i>=uOccludedCount) break;
      vec4 body = uOccluded[i];
      vec2 rel = footRay - body.xy;
      float vertical = clamp(-rel.y/max(.1,eye.y-body.y),0.,body.w/(uEyeHeight-body.w));
      vec2 offset = rel - (body.xy-eye)*vertical;
      float silhouette = 1.-smoothstep(.62,1.,length(offset)/body.z);
      fade = max(fade, .55 * silhouette * smoothstep(.34,.72,h) * smoothstep(.04,.44,vArenaPos.z-body.y));
    }
    ivec2 cell = ivec2(mod(floor(gl_FragCoord.xy), 4.));
    const float bayer[16] = float[16](${BAYER_4.map(value => (value + 1).toFixed(1)).join(',')});
    if (bayer[cell.y * 4 + cell.x] / 16. <= fade) discard;
    totalEmissiveRadiance *= 1. - fade;
  }
`;
interface Atmosphere {
  texture: string;
  count: number;
  mobile: number;
  color: number;
  size: [number, number];
  opacity: number;
  speed: number;
  type: 'dust' | 'cinder' | 'mist' | 'shaft' | 'ash' | 'sconce' | 'smoke';
}

const AIR: Record<ArenaId, Atmosphere[]> = {
  crypt: [
    { type: 'dust', texture: 'soft_glow', count: 40, mobile: 18, color: 0x8094b8, size: [.06,.14], opacity: .16, speed: .055 },
    { type: 'sconce', texture: 'fire_ember', count: 16, mobile: 8, color: 0xff9b4a, size: [.05,.11], opacity: .28, speed: .45 },
  ],
  marsh: [
    { type: 'mist', texture: 'smoke_steam', count: 28, mobile: 12, color: 0x9fd9c4, size: [2.5,4.85], opacity: .058, speed: .08 },
  ],
  foundry: [
    { type: 'cinder', texture: 'fire_ember', count: 48, mobile: 20, color: 0xff8a3d, size: [.05,.11], opacity: .34, speed: .3 },
    { type: 'smoke', texture: 'smoke_steam', count: 12, mobile: 5, color: 0x3a2824, size: [.7,1.2], opacity: .14, speed: .11 },
  ],
  citadel: [
    { type: 'ash', texture: 'prism_star', count: 44, mobile: 18, color: 0xe8a848, size: [.05,.12], opacity: .26, speed: .09 },
    { type: 'shaft', texture: 'soft_glow', count: 5, mobile: 2, color: 0xe8a848, size: [2.5,18], opacity: .032, speed: .02 },
  ],
};

const AIR_VERTEX = /* glsl */ `
  #include <common>
  #include <lights_pars_begin>
  attribute vec4 aSeed;
  uniform vec2 uFocus, uSize;
  uniform float uTime, uSpeed, uOpacity;
  varying vec3 vScatter;
  varying vec2 vTex;
  varying float vAlpha;
  varying float vShade;
  void main() {
    float life = fract(aSeed.z + uTime*uSpeed*(.75+.45*aSeed.w));
    float size = mix(uSize.x,uSize.y,aSeed.w);
    vec2 stretch = vec2(size);
    float tilt = 0.;
    vec2 ground = aSeed.xy;
    float y = life*4.;
    #ifdef SCONCE
      ground += vec2(sin(9.*aSeed.z+life),cos(14.*aSeed.z-life))*.26;
      y = 2.9 + life*1.1;
    #else
      #if defined(ASH) || defined(MIST)
        ground.x += uTime*.28;
      #elif defined(SHAFT)
        stretch = uSize;
        tilt = .49;
        y = 3.;
      #endif
      #ifdef MIST
        y = .35 + life*.31;
        stretch.y *= .37;
      #endif
      // A wrapping, world-anchored field avoids dragging rain along with a blink.
      vec2 span = vec2(37.,28.);
      ground = mod(ground - uFocus + span*.5,span) - span*.5 + uFocus;
      ground.x += sin(aSeed.z*24. + uTime*.62)*.26;
    #endif
    vec4 view = modelViewMatrix * vec4(ground.x,y,ground.y,1.);
    // Sample at the particle centre, before facing the camera. Limit the
    // scattered contribution to keep even a nearby detonation translucent.
    vScatter = vec3(0.);
    #if NUM_POINT_LIGHTS > 0
      IncidentLight incident;
      for (int i=0; i<NUM_POINT_LIGHTS; ++i) {
        getPointLightInfo(pointLights[i], view.xyz, incident);
        vScatter += incident.color;
      }
      vScatter = .36 * vScatter / (4. + vScatter);
    #endif
    vec2 offset = position.xy * stretch;
    offset.x += offset.y * tilt;
    view.xy += offset;
    gl_Position = projectionMatrix * view;
    vTex = uv;
    vShade = aSeed.w;
    vAlpha = uOpacity * smoothstep(0.,.18,life) * (1.-smoothstep(.72,1.,life));
    vAlpha *= smoothstep(1.,4.,distance(ground,uFocus));
  }
`;

const AIR_FRAGMENT = /* glsl */ `
  uniform sampler2D uSprite;
  uniform vec3 uTint;
  varying vec3 vScatter;
  varying vec2 vTex;
  varying float vAlpha;
  varying float vShade;
  void main() {
    gl_FragColor = vec4(0.);
    vec4 sprite = texture2D(uSprite,vTex);
    vec3 tint = uTint;
    #ifdef ASH
      if (vShade < .45) tint = vec3(.332,.195,1.);
    #elif defined(MIST)
      tint *= mix(.38,1.,vShade);
    #endif
    float softAlpha = pow(max(0., sprite.a), 1.45);
    #ifdef MIST
      softAlpha *= 1.-smoothstep(.16,.5,length(vTex-.5));
    #endif
    gl_FragColor = vec4((tint + vScatter)*sprite.rgb, softAlpha*vAlpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

interface AirBatch {
  mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  capacity: number;
  opacity: number;
}

export interface AcidRainSchedule {
  readonly intervalTicks: number;
  readonly pulseOffsets: readonly number[];
}

/** Derive visual age from the authoritative window, never from frame count or a spell. */
export function acidRainPhase(tick: number, event: WorldSnapshot['ambientEvent'], lastEnd = -Infinity,
  schedule?: AcidRainSchedule) {
  if (event?.kind === 'acidRain' && tick >= event.startTick && tick < event.endTick) {
    const age = tick - event.startTick;
    const offsets = schedule?.pulseOffsets;
    const duration = event.endTick - event.startTick;
    const count = offsets?.length || 4;
    const step = duration / count;
    let beat = 0;
    while (beat + 1 < count && age >= (offsets?.[beat+1] ?? (beat+1)*step)) beat++;
    return { phase: 'rain', age, beat, count, duration, sinceBeat: age - (offsets?.[beat] ?? beat*step) } as const;
  }
  const until = event?.kind === 'acidRain' && event.startTick > tick
    ? event.startTick - tick
    : schedule ? schedule.intervalTicks - tick % schedule.intervalTicks : Infinity;
  const end = event?.kind === 'acidRain' && tick >= event.endTick ? event.endTick : lastEnd;
  if (until <= 60) return { phase: 'warning', age: 60 - until } as const;
  if (tick >= end && tick - end < 30) return { phase: 'drain', age: tick - end } as const;
  return { phase: 'dry', age: 0 } as const;
}

// The same quad changes from a tapered streak to a ground splash at impact.
// Its endpoint wraps only outside the expanded ground frustum, never on blink.
const RAIN_VERTEX = /* glsl */ `
  attribute vec4 aSeed;
  uniform vec4 uBounds, uWeather;
  uniform vec2 uFocus;
  uniform float uHeight, uReduced, uBeatLength;
  uniform vec3 uSpellRain[4];
  uniform vec2 uWarning[3];
  varying vec2 vP;
  varying vec4 vDrop;
  void main() {
    float age = uWeather.x, mode = uWeather.z, pulse = uWeather.w;
    bool warning = mode < .5, drain = mode > 1.5, still = uReduced > .5;
    float clock = drain ? uWeather.y - .001 : age;
    float period = 39. + 14. * aSeed.w;
    float cycle = clock / period + aSeed.z;
    float life = fract(cycle);
    // A short group strikes together on each real pulse. No second field or area marker.
    if (aSeed.w < .24) {
      cycle = clock / uBeatLength + .595 - aSeed.z * .085;
      life = fract(cycle);
    }
    vec2 seed = fract(aSeed.xy + floor(cycle) * vec2(.382,.618) + (aSeed.zw-.5)*.075);
    vec2 ground = mod(seed * uBounds.zw - uBounds.xy, uBounds.zw) + uBounds.xy;
    if (warning) {
      ground = uWarning[min(gl_InstanceID,2)];
      life = .58 + .41 * fract(age / 59. + aSeed.z);
    }
    float impact = (life - .58) / .42;
    if (drain) impact += age / 24.;
    float alpha = smoothstep(1.35,3.05,distance(ground,uFocus));
    for (int i=0; i<4; ++i) {
      vec3 spell = uSpellRain[i];
      if (spell.z <= 0.) break;
      alpha *= mix(.18,1.,smoothstep(spell.z-.32,spell.z+.36,distance(spell.xy,ground)));
    }
    if (max(abs(ground.x),abs(ground.y)) > 49.9 || (drain && life < .58)) alpha = 0.;
    float css = max(.007, 2. * -(modelViewMatrix * vec4(ground.x,0.,ground.y,1.)).z / (projectionMatrix[1][1] * uHeight));
    vP = position.xy * 2.;
    bool fall = impact < 0. && !still;
    vec3 pos = vec3(ground.x,.022,ground.y);
    vec4 view = modelViewMatrix * vec4(pos,1.);
    if (fall) {
      float head = 5.6 * (1. - life / .58);
      float tail = mix(1.12,2.25,aSeed.w);
      float y = head + uv.y * tail;
      // Compensate perspective convergence at the edges without moving the
      // endpoint. Keep actual view-space depth for pillar / character tests.
      float rise = y * .54;
      view.xy *= 1. - y*.866 / -view.z;
      view.z += y*.866;
      view.xy += vec2(-.43*rise + vP.x*css*1.85, rise);
      // A high drop can cross the hat even when its footprint misses the mage.
      // Fade by projected distance from the head/foot segment, not world XZ alone.
      float shoulder = length(vec2(view.x,view.y-clamp(view.y,0.,1.12)));
      alpha *= smoothstep(.73,1.63,shoulder);
      alpha *= smoothstep(0.,.095,life) * (.53 + .40 * aSeed.w);
    } else {
      float size = (warning ? .63 : .26 + .16 * aSeed.w) * max(1., css * 16.);
      pos.xz += vec2(vP.x,-vP.y*.84) * size;
      view = modelViewMatrix * vec4(pos,1.);
      if (still) impact = .32;
      alpha *= 1. - smoothstep(.34,1.,impact);
    }
    gl_Position = projectionMatrix * view;
    vDrop = vec4(fall ? -1. : impact, alpha, aSeed.z, pulse);
  }
`;

const RAIN_FRAGMENT = /* glsl */ `
  varying vec2 vP;
  varying vec4 vDrop;
  uniform float uDetail;
  float bead(vec2 p, float radius, float aa) {
    float d = length(p);
    return max(.40 * (1.-smoothstep(radius-aa,radius+aa,d)),
               1.-smoothstep(.012,.022+aa,abs(d-radius)));
  }
  void main() {
    vec2 p = vP;
    float t = vDrop.x, pulse = vDrop.w, alpha = vDrop.y;
    float aa = clamp(fwidth(p.x)*.62,.021,.19);
    vec3 tint = vec3(.105,.49,.285);
    if (t < 0.) {
      float core = 1. - smoothstep(.11,.63,abs(p.x+.09));
      float head = 1. - smoothstep(-.82,1.,p.y);
      float strand = core * (.37 + .63 * head);
      tint = mix(vec3(.008,.038,.021),vec3(.26,.74,.42),strand);
      alpha *= (.41 + .55 * pulse) * smoothstep(-1.,-.76,p.y) *
        (1.-smoothstep(.18,1.,p.y)) * (1.-smoothstep(.49,1.,abs(p.x)));
    } else {
      // Eccentric open wake, opposing ballistic ejecta and a tiny caustic rim.
      float r = .19 + .64*t;
      vec2 wake = vec2(p.x + .11*p.y,p.y*1.24);
      float arc = 1.-smoothstep(.024,.044+aa,abs(length(wake)-r));
      arc *= smoothstep(.04,.19,abs(wake.x + .32*wake.y + vDrop.z*.11));
      float height = 2.65 * t * (1.-t);
      vec2 spray = vec2(abs(p.x+.07) - (.09+.42*t), p.y-height + .23*p.x);
      float drops = bead(spray*vec2(1.28,.76),.074,aa) * (1.-smoothstep(.47,.87,t));
      float bubble = bead(p - vec2(.10,-.08),.082 + .060*t,aa);
      float fizz = max(drops, bubble * uDetail);
      tint = mix(vec3(.075,.38,.24),vec3(.47,.90,.32),fizz);
      alpha *= max(arc * .64, fizz) * (.66 + .34*pulse);
    }
    gl_FragColor = vec4(tint,alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function buildRain(mobile: boolean, focus: THREE.IUniform<THREE.Vector2>) {
  const geometry = new THREE.InstancedBufferGeometry();
  const quad = new THREE.PlaneGeometry();
  geometry.setIndex(quad.index);
  geometry.setAttribute('position',quad.getAttribute('position'));
  geometry.setAttribute('uv',quad.getAttribute('uv'));
  const capacity = mobile ? 164 : 384;
  const seeds = new Float32Array(capacity * 4);
  for (let i = 0; i < capacity; i++) {
    seeds[i*4] = (.13 + i*.754877666) % 1;
    seeds[i*4+1] = (.39 + i*.569840296) % 1;
    seeds[i*4+2] = periodicHash(i, 7, 512, 71);
    seeds[i*4+3] = periodicHash(i, 3, 512, 43);
  }
  geometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds,4));
  const uniforms = {
    uFocus: focus, uHeight: { value: 626 }, uBeatLength: { value: 1 }, uBounds: { value: new THREE.Vector4() },
    uWeather: { value: new THREE.Vector4() }, uReduced: { value: 0 }, uDetail: { value: 1 },
    uSpellRain: { value: new Float32Array(12) }, uWarning: { value: new Float32Array(6) },
  };
  const material = new THREE.ShaderMaterial({
    uniforms, vertexShader: RAIN_VERTEX, fragmentShader: RAIN_FRAGMENT,
    transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'marsh-acid-rain';
  mesh.frustumCulled = mesh.visible = false;
  mesh.renderOrder = -18;
  return { mesh, uniforms, capacity, warningTick: -Infinity };
}

export class EnvironmentBuilder {
  private readonly root = new THREE.Group();
  private readonly lighting = new THREE.Group();
  private readonly effects: AirBatch[] = [];
  private readonly focus = { value: new THREE.Vector2() };
  private readonly time = { value: 0 };
  private rain?: ReturnType<typeof buildRain>;
  private readonly occluded = { value: new Float32Array(12 * 4) };
  private readonly occludedCount = { value: 0 };
  private readonly eyeHeight = { value: 21 * Math.sqrt(.75) };
  private readonly floorBump = { value: 1 };
  private readonly heat = { value: new Float32Array(16) };
  private readonly pillarUniforms: THREE.Vector4[] = Array.from({ length: 8 }, () => new THREE.Vector4(0, 0, 1.4, 1));
  private stoneNoise?: THREE.DataTexture;
  private rainEnd = -Infinity;
  private baseKeyIntensity = 1.8;
  private readonly baseFogColor = new THREE.Color();
  private readonly stormFogColor = new THREE.Color(0x103d29);
  private key?: THREE.DirectionalLight;
  private fog?: THREE.FogExp2;
  private quality: GameSettings['graphicsQuality'] = 'high';
  private reduced = false;
  private tierShadows = true;
  private tierFloorBump = true;
  private tierVfxScale = 1;
  private shadowMapSize = MAX_SHADOW_SIZE;
  private shadowAnchorX = NaN;
  private shadowAnchorZ = NaN;
  private shadowDirty = true;

  constructor(private readonly scene: THREE.Scene, private readonly mobile: boolean,
    private readonly schedule?: AcidRainSchedule) {}

  build(layout: Layout, textures: ReadonlyMap<string, THREE.Texture>, warmup?: (node: THREE.Object3D) => void): void {
    const sprite = (suffix: string) => {
      const texture = textures.get('vfx_tex_' + suffix);
      if (!texture) throw new Error('场景粒子贴图缺失，请重试');
      return texture;
    };
    if (layout.pillars.length !== 8) throw new Error('场地石柱数据无效，请重新载入');
    const atmosphere = AIR[layout.id].map(style => ({ style, texture: sprite(style.texture) }));
    this.dispose();
    this.stoneNoise = createStoneNoiseTexture();
    for (let i = 0; i < 8; i++) {
      const p = layout.pillars[i];
      this.pillarUniforms[i].set(p.x, p.z, p.radius, 1);
    }
    this.root.name = 'arena-' + layout.id;
    this.scene.add(this.root);
    this.createLights(layout.id);
    const span = layout.max - layout.min;
    const center = (layout.max + layout.min) / 2;
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(span, span), this.surface(layout, 'floor'));
    floor.name = 'floor';
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(center, 0, center);
    floor.receiveShadow = true;
    this.root.add(floor);

    const columns = new THREE.InstancedMesh(pillarGeometry(layout.id), this.surface(layout, 'pillar'), layout.pillars.length);
    columns.name = 'pillars';
    const transform = new THREE.Matrix4();
    layout.pillars.forEach(({ x, z, radius }, i) => {
      columns.setMatrixAt(i, transform.makeScale(radius, 1, radius).setPosition(x, 0, z));
    });
    columns.castShadow = columns.receiveShadow = !this.mobile;
    columns.computeBoundingSphere();
    this.root.add(columns);

    const bays = Math.ceil(span / 4), length = span / bays;
    const walls = new THREE.InstancedMesh(wallBayGeometry(), this.surface(layout, 'wall'), bays * 4);
    walls.name = 'perimeter';
    const scale = new THREE.Vector3(length, 1, 1);
    for (let edge = 0; edge < 4; edge++) {
      const yaw = edge * Math.PI / 2;
      const sin = Math.sin(yaw), cos = Math.cos(yaw);
      for (let i = 0; i < bays; i++) {
        const along = length * (i + .5) - span / 2;
        const x = center + along * cos - sin * span / 2;
        const z = center - along * sin - cos * span / 2;
        walls.setMatrixAt(edge * bays + i, transform.makeRotationY(yaw).scale(scale).setPosition(x, 0, z));
      }
    }
    walls.castShadow = walls.receiveShadow = !this.mobile;
    walls.computeBoundingSphere();
    this.root.add(walls);
    for (const { style, texture } of atmosphere) this.addEmitter(layout, style, texture);
    if (layout.id === 'marsh') {
      this.rain = buildRain(this.mobile, this.focus);
      this.root.add(this.rain.mesh);
      warmup?.(this.rain.mesh);
    }
    this.focus.value.set(layout.spawn.x, layout.spawn.z);
    const texel = 40 / this.shadowMapSize;
    this.shadowAnchorX = Math.round(layout.spawn.x / texel) * texel;
    this.shadowAnchorZ = Math.round(layout.spawn.z / texel) * texel;
    this.lighting.position.set(this.shadowAnchorX, 0, this.shadowAnchorZ);
    this.shadowDirty = true;
    this.updateBudget();
  }

  private createLights(id: ArenaId): void {
    const { fog, sky, key, rim } = PRESETS[id];
    this.fog = new THREE.FogExp2(fog[0], fog[1]);
    this.baseFogColor.setHex(fog[0]);
    this.scene.fog = this.fog;
    this.scene.background = this.fog.color;
    this.key = new THREE.DirectionalLight(key[0], key[1]);
    this.baseKeyIntensity = key[1];
    this.key.position.set(key[2], key[3], key[4]);
    configureKeyShadow(this.key, 20, .2, 54);
    const back = new THREE.DirectionalLight(rim[0], rim[1]);
    back.position.set(rim[2], rim[3], rim[4]);
    this.lighting.add(new THREE.HemisphereLight(sky[0], sky[1], sky[2]), this.key, this.key.target, back, back.target);
    this.root.add(this.lighting);
  }

  private surface(layout: Layout, role: Surface): THREE.MeshStandardMaterial {
    const { floor, wall } = PRESETS[layout.id];
    const ground = role === 'floor';
    const material = new THREE.MeshStandardMaterial({
      color: ground ? floor[0] : wall, metalness: ground ? floor[2] : .12,
      roughness: ground ? floor[1] : .78, envMapIntensity: ground ? (layout.id === 'marsh' ? .25 : .41) : .65,
    });
    const id = layout.id;
    material.onBeforeRender = (_renderer, scene) => { material.envMap = scene.environment; };
    material.customProgramCacheKey = () => 'arena-v8-' + role + '-' + id;
    material.onBeforeCompile = shader => {
      shader.defines = { ...shader.defines, [id.toUpperCase()]: 1, ['ARENA_' + role.toUpperCase()]: 1 };
      Object.assign(shader.uniforms, {
        uFocus: this.focus, uTime: this.time, uOccluded: this.occluded,
        uOccludedCount: this.occludedCount, uEyeHeight: this.eyeHeight, uPillars: { value: this.pillarUniforms }, uHeatWaves: this.heat,
        uStoneNoise: { value: this.stoneNoise }, uFloorBump: this.floorBump,
      });
      shader.vertexShader = `
        varying vec3 vArenaPos;
        varying vec2 vArenaUv;
        #ifdef ARENA_PILLAR
          uniform vec4 uPillars[8];
          varying float vFire;
        #endif
      ` +
        shader.vertexShader.replace('#include <project_vertex>', `
          #include <project_vertex>
          vec4 arenaLocal = vec4(transformed, 1.);
          #ifdef USE_INSTANCING
            arenaLocal = instanceMatrix * arenaLocal;
          #endif
          vArenaPos = (modelMatrix * arenaLocal).xyz;
          vArenaUv = uv;
          #ifdef ARENA_FLOOR
            vArenaUv = gl_Position.xy;
          #endif
          #ifdef ARENA_PILLAR
            vArenaUv.y = length(position.xz);
            vFire = uPillars[gl_InstanceID].w;
          #endif
        `);
      shader.fragmentShader = SURFACE_INPUTS +
        shader.fragmentShader.replace('#include <color_fragment>', ground ? FLOOR_FINISH : MASONRY_FINISH);
      if (ground) {
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <roughnessmap_fragment>', `
            #include <roughnessmap_fragment>
            float finish = roughnessFactor + .12 - .61 * polish - .26 * rim + .15 * (.5 - wear);
            #ifdef FOUNDRY
              finish -= .37 * pin;
            #endif
            finish = mix(clamp(finish,.325,.88), .385 + .12 * (.5 - wear), wetness);
            roughnessFactor = mix(finish, .96, groove);
          `)
          .replace('#include <metalnessmap_fragment>', `
            #include <metalnessmap_fragment>
            #ifdef FOUNDRY
              metalnessFactor = mix(metalnessFactor,.74,pin);
            #endif
            metalnessFactor *= 1. - groove;
          `)
          .replace('#include <aomap_fragment>', `
            #include <aomap_fragment>
            // Clip coordinates follow the playfield on every aspect ratio.
            // Only shade the floor reflections, leaving fire and telegraphs clear.
            vec2 ndc = vArenaUv * gl_FragCoord.w;
            float falloff = 1. - .34 * smoothstep(.18,1.62,dot(ndc,ndc));
            float occlusion = contact * (1. - .79 * groove) * falloff;
            reflectedLight.directDiffuse *= falloff;
            reflectedLight.indirectDiffuse *= occlusion * .82;
            reflectedLight.indirectSpecular *= occlusion;
            reflectedLight.directSpecular *= occlusion * .86;
          `)
          .replace('#include <normal_fragment_maps>', `
            #include <normal_fragment_maps>
            if (uFloorBump > 0.5) {
              // Use the analytic slope across the bevel. Differentiating a
              // folded height field would flip the highlight at subpixel gaps.
              vec3 bevelNormal = mat3(viewMatrix) * vec3(slope.x, 0., slope.y);
              float heightField = (grain * .0022 + fineSample.a * .008 + wear * .031) * (1. - wetness);
              vec3 dx = dFdx(-vViewPosition), dy = dFdy(-vViewPosition);
              vec3 bx = cross(dy, normal), by = cross(normal, dx);
              float det = dot(dx, bx);
              vec2 grad = vec2(dFdx(heightField), dFdy(heightField));
              vec3 gradient = sign(det) * (grad.x * bx + grad.y * by);
              normal = normalize(normal + bevelNormal * .28 * (1. - wetness) - gradient / max(abs(det), .0000001));
            }
          `);
      } else {
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <roughnessmap_fragment>', `
            #include <roughnessmap_fragment>
            roughnessFactor = mix(.82 - .15 * wear, .35 + .10 * wear, max(lip,plate));
            #ifdef ARENA_PILLAR
              roughnessFactor = mix(roughnessFactor, .93, rebate);
            #endif
          `)
          .replace('#include <metalnessmap_fragment>', `
            #include <metalnessmap_fragment>
            metalnessFactor = mix(metalnessFactor, .59, plate);
          `)
          .replace('#include <aomap_fragment>', `
            #include <aomap_fragment>
            reflectedLight.indirectSpecular *= baseAO;
            reflectedLight.directSpecular *= baseAO;
          `);
      }
    };
    return material;
  }

  private addEmitter(layout: Layout, style: Atmosphere, texture: THREE.Texture): void {
    const capacity = this.mobile ? style.mobile : style.count;
    const geometry = new THREE.InstancedBufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    geometry.setIndex(quad.index);
    geometry.setAttribute('position', quad.getAttribute('position'));
    geometry.setAttribute('uv', quad.getAttribute('uv'));
    const seeds = new Float32Array(capacity * 4);
    for (let i = 0; i < capacity; i++) {
      const pillar = layout.pillars[i % layout.pillars.length];
      const fixed = style.type === 'sconce';
      seeds[4 * i] = fixed ? pillar.x : (i * .618033989 % 1) * 37;
      seeds[4 * i + 1] = fixed ? pillar.z : (i * .414213562 % 1) * 28;
      seeds[4 * i + 2] = (i * .732050808 + .27) % 1;
      seeds[4 * i + 3] = (i * .819172513 + .71) % 1;
    }
    geometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    const smoke = style.type === 'mist' || style.type === 'smoke';
    const material = new THREE.ShaderMaterial({
      vertexShader: AIR_VERTEX, fragmentShader: AIR_FRAGMENT, defines: { [style.type.toUpperCase()]: 1 },
      lights: true, transparent: true, depthWrite: false, toneMapped: true,
      blending: smoke ? THREE.NormalBlending : THREE.AdditiveBlending,
      uniforms: {
        ...THREE.UniformsUtils.clone(THREE.UniformsLib.lights),
        uFocus: this.focus, uTime: this.time, uSprite: { value: texture }, uTint: { value: new THREE.Color(style.color) },
        uOpacity: { value: style.opacity }, uSize: { value: new THREE.Vector2(...style.size) }, uSpeed: { value: style.speed },
      },
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.name = 'ambient-' + style.type;
    mesh.renderOrder = -20;
    this.root.add(mesh);
    this.effects.push({ mesh, capacity, opacity: style.opacity });
  }

  applySettings(settings: DeepReadonly<GameSettings>): void {
    this.quality = settings.graphicsQuality;
    this.reduced = settings.reducedMotion;
    this.updateBudget();
  }

  applyPerfTier(profile: TierProfile): void {
    this.tierShadows = profile.shadows;
    this.tierFloorBump = profile.floorBump;
    this.tierVfxScale = profile.vfxDensityScale;
    const size = environmentShadowSize(profile);
    if (size !== this.shadowMapSize) {
      this.shadowMapSize = size;
      this.shadowAnchorX = this.shadowAnchorZ = NaN;
    }
    this.updateBudget();
  }

  markShadowDirty(): void {
    this.shadowDirty = true;
  }

  consumeShadowDirty(): boolean {
    const dirty = this.shadowDirty;
    this.shadowDirty = false;
    return dirty;
  }

  private updateBudget(): void {
    const wantShadows = !this.mobile && this.quality !== 'low' && this.tierShadows;
    if (this.key && updateKeyShadow(this.key, wantShadows, this.shadowMapSize)) this.shadowDirty = true;
    this.floorBump.value = !this.mobile && this.quality === 'high' && this.tierFloorBump ? 1 : 0;
    const baseScale = this.reduced || this.quality === 'low' ? .3 : this.quality === 'medium' ? .65 : 1;
    const scale = Math.min(baseScale, this.tierVfxScale);
    for (const { mesh, capacity } of this.effects) {
      mesh.geometry.instanceCount = Math.max(1, Math.floor(capacity * scale));
    }
  }

  private updateOcclusion(world: WorldSnapshot, foot: Readonly<{ x: number; z: number }>, bounds?: Readonly<GroundCullBounds>): void {
    // Keep the per-fragment loop empty away from cover. Reserve early slots
    // for the boss and its parts before admitting ordinary silhouettes.
    let count = 0;
    const out = this.occluded.value;
    for (let pass = world.bossHud ? 0 : 1; pass <= 1 && count < 12; pass++) {
      for (const e of world.entities) {
        if (e.faction !== 'enemy' || e.animState === 'death' || e.hpRatio <= 0) continue;
        if (world.bossHud && (e.kind === 'boss' || e.kind === 'part') !== (pass === 0)) continue;
        if (bounds && (e.x < bounds.minX || e.x > bounds.maxX || e.z < bounds.minZ || e.z > bounds.maxZ)) continue;
        const radius = THREE.MathUtils.clamp(e.radius + .18, .42, 1.55);
        const reachX = Math.abs(foot.x-e.x) * 4.3 / this.eyeHeight.value + radius;
        for (const p of this.pillarUniforms) {
          const dz = p.y - e.z;
          if (dz < -p.z || dz > p.z + 4.3 || Math.abs(p.x - e.x) > p.z + reachX) continue;
          const i = count++ * 4;
          out[i] = e.x; out[i+1] = e.z; out[i+2] = radius; out[i+3] = Math.min(4.25,e.height);
          break;
        }
        if (count === 12) break;
      }
    }
    this.occludedCount.value = count;
  }

  render(world: WorldSnapshot, heatWaves?: Float32Array, player: Readonly<{ x: number; z: number }> = world.player,
    bounds?: Readonly<GroundCullBounds>, cssHeight = 626, interpolation = 0, eyeHeight = 21 * Math.sqrt(.75)): void {
    const { tick, ambientEvent } = world;
    if (heatWaves && !this.reduced) this.heat.value.set(heatWaves);
    else this.heat.value.fill(0);
    this.focus.value.set(player.x, player.z);
    this.time.value = this.reduced ? 0 : (tick + interpolation) / 60;
    this.eyeHeight.value = eyeHeight;
    this.updateOcclusion(world, player, bounds);
    const t = this.time.value;
    for (let i = 0; i < 8; i++) {
      this.pillarUniforms[i].w = 0.86 + 0.14 * Math.sin(t * 4.3 + i * 1.7) * Math.sin(t * 7.1 + i * 2.3);
    }
    // Debounce static combat shadow baking to >3.5m movement, texel-snapped to prevent edge swimming.
    const dx = player.x - this.shadowAnchorX;
    const dz = player.z - this.shadowAnchorZ;
    if (!Number.isFinite(this.shadowAnchorX) || dx * dx + dz * dz > 3.5 * 3.5) {
      const texel = 40 / this.shadowMapSize;
      this.shadowAnchorX = Math.round(player.x / texel) * texel;
      this.shadowAnchorZ = Math.round(player.z / texel) * texel;
      this.lighting.position.set(this.shadowAnchorX, 0, this.shadowAnchorZ);
      this.shadowDirty = true;
    }
    // Foundry warning geometry comes directly from world.telegraphs, alongside
    // all other hazards. The ambient event contains timing but no coordinates.
    if (!this.rain || world.arena !== 'marsh') return;
    if (ambientEvent?.kind === 'acidRain') this.rainEnd = ambientEvent.endTick;
    const phase = acidRainPhase(tick, ambientEvent, this.rainEnd, this.schedule);
    const { mesh, uniforms, capacity } = this.rain;
    const wet = phase.phase === 'rain', warning = phase.phase === 'warning';
    const drain = phase.phase === 'drain' && !this.reduced;
    mesh.visible = wet || warning || drain;
    const pulse = wet ? (this.reduced ? (phase.beat + 1) / phase.count
      : 1 - THREE.MathUtils.smoothstep(phase.sinceBeat + interpolation, 2, 23)) : 0;
    if (warning && this.rain.warningTick !== tick - phase.age) {
      this.rain.warningTick = tick - phase.age;
      // Stable world anchors for the whole warning, reflected inwards at walls.
      const sx = player.x > 0 ? -1 : 1, sz = player.z > 0 ? -1 : 1;
      const offsets = [[4.4,1.1],[1.3,4.5],[-3.6,-2.8]];
      for (const [i,[x,z]] of offsets.entries()) {
        const px = player.x + x*sx, pz = player.z + z*sz;
        uniforms.uWarning.value[2*i] = Math.abs(px) > 49 ? player.x + 4.1*sx : px;
        uniforms.uWarning.value[2*i+1] = Math.abs(pz) > 49 ? player.z + 3.3*sz : pz;
      }
    }
    const storm = wet ? 1 : drain ? 1 - phase.age / 30 : warning ? (this.reduced ? .35 : .45 * phase.age / 60) : 0;
    if (this.key && this.fog) {
      this.key.intensity = this.baseKeyIntensity * (1 - storm * .16);
      this.fog.color.copy(this.baseFogColor).lerp(this.stormFogColor, storm * .76 + pulse * .18);
      this.fog.density = PRESETS.marsh.fog[1] + storm * .006;
    }
    for (const { mesh: mist, opacity } of this.effects) {
      mist.material.uniforms.uOpacity.value = opacity * (1 + storm * 1.65 + pulse);
    }
    if (!mesh.visible) return;
    const scale = Math.min(this.tierVfxScale, this.quality === 'low' ? .3 : this.quality === 'medium' ? .65 : 1);
    mesh.geometry.instanceCount = warning ? 3 : this.reduced ? 24 : Math.floor(capacity * Math.max(.40, scale));
    uniforms.uHeight.value = cssHeight;
    uniforms.uReduced.value = Number(this.reduced);
    uniforms.uDetail.value = scale >= .45 || this.reduced ? 1 : .38;
    if (wet) {
      uniforms.uBeatLength.value = phase.duration / phase.count;
      uniforms.uWeather.value.y = phase.duration;
    }
    uniforms.uWeather.value.set(this.reduced ? 0 : phase.age + interpolation,
      uniforms.uWeather.value.y, warning ? 0 : wet ? 1 : 2, pulse);
    if (bounds) uniforms.uBounds.value.set(bounds.minX,bounds.minZ,bounds.maxX-bounds.minX,bounds.maxZ-bounds.minZ);
    else uniforms.uBounds.value.set(player.x-25,player.z-14,50,25);
    const local = uniforms.uSpellRain.value;
    local.fill(0);
    let i = 0;
    for (const effect of world.activeEffects) {
      if (effect.kind !== 'core_rain' || effect.radius <= 0) continue;
      local[i++] = effect.x; local[i++] = effect.z; local[i++] = effect.radius;
      if (i === local.length) break;
    }
  }

  dispose(): void {
    this.root.removeFromParent();
    this.root.traverse(node => {
      if (node instanceof THREE.InstancedMesh) node.dispose();
      if (node instanceof THREE.Mesh) {
        node.geometry.dispose();
        node.material.dispose();
      }
      if (node instanceof THREE.Light) node.dispose();
    });
    this.stoneNoise?.dispose();
    this.stoneNoise = undefined;
    // Sprite textures are borrowed from the facade's leases.
    if (this.fog && this.scene.fog === this.fog) this.scene.fog = null;
    if (this.fog && this.scene.background === this.fog.color) this.scene.background = null;
    this.lighting.clear();
    this.root.clear();
    this.key = undefined;
    this.fog = undefined;
    this.effects.length = 0;
    this.time.value = this.occludedCount.value = 0;
    this.rain = undefined;
    this.rainEnd = -Infinity;
    this.shadowAnchorX = this.shadowAnchorZ = NaN;
    this.shadowDirty = true;
  }
}

/* ==================== Live 3D Dark Sanctum Diorama Stage ==================== */

interface SanctuaryMood {
  fogColor: number;
  fogDensity: number;
  sky: number;
  ground: number;
  hemiIntensity: number;
  keyColor: number;
  keyIntensity: number;
  rimColor: number;
  rimIntensity: number;
  brazierColor: number;
  shaftColor: number;
  runeColor: number;
  emberColor: number;
  floorTint: number;
  wallTint: number;
}

const SANCTUARY_MOODS: Readonly<Record<ArenaId, SanctuaryMood>> = {
  crypt: {
    fogColor: 0x0c101c, fogDensity: 0.068,
    sky: 0x8ea8dc, ground: 0x1a1522, hemiIntensity: 0.88,
    keyColor: 0xffe9d4, keyIntensity: 2.15,
    rimColor: 0x62bcf4, rimIntensity: 1.75,
    brazierColor: 0xff943d, shaftColor: 0x7ba8e4, runeColor: 0xc69c58, emberColor: 0xff9b4a,
    floorTint: 0x2a2e3c, wallTint: 0x353746,
  },
  marsh: {
    fogColor: 0x081716, fogDensity: 0.082,
    sky: 0x70c8b8, ground: 0x11221e, hemiIntensity: 0.92,
    keyColor: 0xa8edd8, keyIntensity: 1.92,
    rimColor: 0x45d6c2, rimIntensity: 1.85,
    brazierColor: 0x6ce2b8, shaftColor: 0x4fd2ba, runeColor: 0x5cccb6, emberColor: 0x7be8c4,
    floorTint: 0x1d2d2a, wallTint: 0x293b37,
  },
  foundry: {
    fogColor: 0x180c0d, fogDensity: 0.066,
    sky: 0xc69a88, ground: 0x2c120d, hemiIntensity: 0.84,
    keyColor: 0xffcab0, keyIntensity: 2.20,
    rimColor: 0x70a0f8, rimIntensity: 1.65,
    brazierColor: 0xff6224, shaftColor: 0xff823e, runeColor: 0xe67c36, emberColor: 0xff7832,
    floorTint: 0x251f24, wallTint: 0x3c2926,
  },
  citadel: {
    fogColor: 0x130b20, fogDensity: 0.070,
    sky: 0xb598de, ground: 0x22152e, hemiIntensity: 0.90,
    keyColor: 0xe8dcff, keyIntensity: 2.15,
    rimColor: 0xf2bc5a, rimIntensity: 2.05,
    brazierColor: 0xf2b24a, shaftColor: 0xeab656, runeColor: 0xe8a848, emberColor: 0xf2be5e,
    floorTint: 0x2b233a, wallTint: 0x382e48,
  },
};

const ELEMENT_PALETTE: Readonly<Record<string, readonly [number, number]>> = {
  fire: [0xff6939, 0xfff0b8],
  water: [0x50c7ff, 0xd8f6ff],
  ice: [0xb9f3ff, 0xffffff],
  lightning: [0xb897ff, 0xf4ebff],
  default: [0xe8a848, 0xfff2c8],
};

function sanctuaryPedestalGeometry() {
  // Hard cut planes with two narrow bevels, no interpolated saucer normals.
  const profile = [
    [1.78,0],[1.78,.042],[1.736,.065],[1.61,.065],[1.61,.116],[1.57,.14],
    [1.29,.14],[1.27,.148],[1.27,.19],[1.235,.216],[1.19,.22],[0,.22],
  ];
  const lathe = new THREE.LatheGeometry(profile.map(([r,y]) => new THREE.Vector2(r,y)), 16);
  const geom = lathe.toNonIndexed();
  lathe.dispose();
  geom.computeVertexNormals();
  return geom;
}

function sanctuaryBrazierGeometry(): THREE.LatheGeometry {
  const profile: [number, number][] = [
    [0.34, 0.0], [0.33, 0.07], [0.27, 0.10], [0.24, 0.18], [0.16, 0.24],
    [0.12, 0.32], [0.10, 0.72], [0.15, 0.78], [0.18, 0.84],
    [0.36, 0.94], [0.42, 1.04], [0.40, 1.09], [0.35, 1.09],
    // Recessed just below the lip, then a low mound under the two flame roots.
    [0.33, 1.052], [0.29, 1.064], [0.17, 1.094], [0.0, 1.106],
  ];
  const geom = new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), 24);
  const pos = geom.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (y >= 0.30 && y <= 0.76) {
      const a = Math.atan2(z, x);
      const flute = 1 - 0.08 * (0.5 - 0.5 * Math.cos(a * 6));
      pos.setXYZ(i, x * flute, y, z * flute);
    }
  }
  geom.computeVertexNormals();
  return geom;
}

type Point2 = [number, number];

/** A single vertex-coloured relief batch. Recessed glass, deep reveals, ribs,
 * hanging metalwork and steps occupy separate depths inside the visible apse. */
function apseRelief(arena: ArenaId) {
  const positions: number[] = [], colors: number[] = [];
  const ink = new THREE.Color();
  const vertex = (x: number, y: number, z: number, color: number, light = 1) => {
    positions.push(x,y,z);
    ink.setHex(color).multiplyScalar(light);
    colors.push(ink.r,ink.g,ink.b);
  };
  function panel(points: Point2[], z: number, color: number, gradient = 0) {
    const shape = points.map(([x,y]) => new THREE.Vector2(x,y));
    for (const tri of THREE.ShapeUtils.triangulateShape(shape, [])) {
      for (const i of tri) {
        const {x,y} = shape[i];
        vertex(x,y,z,color,Math.max(.08,1 + gradient * (y-1)));
      }
    }
  }
  function band(a: Point2, b: Point2, width: number, z: number, color: number) {
    const dx = b[0]-a[0], dy = b[1]-a[1];
    const scale = width * .5 / Math.hypot(dx,dy);
    const x = -dy*scale, y = dx*scale;
    panel([[a[0]-x,a[1]-y],[a[0]+x,a[1]+y],[b[0]+x,b[1]+y],[b[0]-x,b[1]-y]],z,color);
  }
  function stroke(points: Point2[], width: number, z: number, color: number) {
    for (let i=1;i<points.length;i++) band(points[i-1],points[i],width,z,color);
  }
  function oval(x: number, y: number, rx: number, ry: number, z: number, color: number) {
    panel(Array.from({length: 36}, (_,i) => {
      const a = i*Math.PI/18;
      return [x+rx*Math.cos(a),y+ry*Math.sin(a)];
    }),z,color,.36);
  }
  function lancet(x: number, w: number, base: number, top: number): Point2[] {
    const shoulder = top - w*1.33;
    return [[x-w,base],[x-w,shoulder],[x-.94*w,shoulder+.32*w],[x-.75*w,top-.66*w],
      [x-.43*w,top-.32*w],[x,top],[x+.43*w,top-.32*w],[x+.75*w,top-.66*w],
      [x+.94*w,shoulder+.32*w],[x+w,shoulder],[x+w,base]];
  }
  const stone = {crypt:0x353e53,marsh:0x203635,foundry:0x422c2c,citadel:0x40334b}[arena];
  const edge = {crypt:0x52607a,marsh:0x507365,foundry:0x75432d,citadel:0x92653b}[arena];
  const night = 0x13141e;
  panel([[-3.5,0],[-3.5,3.8],[3.5,3.8],[3.5,0]],-4.05,stone,-.32);
  // Staggered sill stones, with physically receding tread and vertical riser.
  for (let i=0;i<3;i++) {
    const y = .085*(i+1), z = -2.16 - i*.31;
    for (let j=-3;j<3;j++) {
      const x = j*1.06 + (i%2)*.49;
      const k = x+1.047;
      panel([[x,y-.085],[x,y],[k,y],[k,y-.085]],z,night);
      const lit = arena === 'foundry' && (Math.abs(x+.52) < 1.76);
      for (const [a,b,c] of [[x,y,z],[k,y,z],[k,y,z-.31],[k,y,z-.31],[x,y,z-.31],[x,y,z]]) {
        const pool = Math.max(0,1-Math.abs(Math.abs(a)-1.06)*2);
        vertex(a,b,c,lit ? 0x98502c : stone,lit ? .27+pool*.78 : .58+.24*(j%2));
      }
      band([x,y],[k,y],.012,z+.004,lit ? 0x7e432c : edge);
    }
  }
  for (const side of [-1,1]) {
    const x = 1.23 * side;
    const outer = lancet(x,.84,.21,2.36);
    panel(outer,-3.93,night);
    stroke(outer,.135,-3.85,stone);
    stroke(lancet(x,.77,.24,2.30),.021,-3.80,edge);
    const open = lancet(x,.635,.26,2.13);
    const glass = {crypt:0x5279ab,marsh:0x367964,foundry:0x311b1b,citadel:0x82512c}[arena];
    panel(open,-3.66,glass,arena === 'marsh' || arena === 'foundry' ? -.82 : .54);
    stroke(open,.068,-3.60,night);
    stroke(lancet(x,.601,.26,2.095),.013,-3.58,edge);
    if (arena === 'crypt') {
      // A cold, partially intercepted moon and three slender lancets.
      if (side < 0) oval(x+.06,1.54,.265,.265,-3.52,0x9dc5e2);
      for (const lane of [-1,0,1]) {
        const cx = x + lane*.374;
        const rib = lancet(cx,.185,.25,lane ? 1.44 : 1.77);
        stroke(rib,.045,-3.38,0x192333);
        stroke(rib,.011,-3.34,0x577291);
      }
      for (const y of [.54,.97,1.29]) band([x-.58,y],[x+.58,y],.018,-3.32,0x26384c);
      for (let i=-2;i<=2;i++) {
        const px = x+i*.21;
        stroke([[px-.11,.80],[px,1.14],[px+.11,.80],[px,.48],[px-.11,.80]],.009,-3.30,0x354d64);
      }
    } else if (arena === 'marsh') {
      // Crooked suspension, torn bell lip and an independently visible clapper.
      const bell = (coords: Point2[]): Point2[] => coords.map(([u,v]) =>
        [x+u+.135*(v-1),v-u*.13]);
      const chainX = x+.083;
      for (let i=0;i<7;i++) {
        const y = 1.56+i*.105;
        const r = i%2 ? .016 : .042;
        stroke([[chainX-r,y],[chainX,y+.071],[chainX+r,y],[chainX,y-.071],[chainX-r,y]],.019,-3.32,0x191e1c);
      }
      if (side > 0) {
        band([x+.03,1.41],[x-.16,.49],.05,-3.30,0x1e2521);
        oval(x-.16,.52,.087,.115,-3.28,0x322b20);
        panel(bell([[-.47,.68],[-.39,.79],[-.30,.97],[-.26,1.31],[-.18,1.43],[-.08,1.47],
          [-.07,1.57],[.07,1.57],[.08,1.47],[.2,1.42],[.28,1.28],[.32,1.02],[.39,.81],
          [.49,.71],[.48,.64],[.26,.63],[.17,.87],[.08,.77],[.035,.63],[-.46,.61]]),-3.18,0x212822);
        stroke(bell([[-.46,.65],[-.03,.67],[.08,.82],[.14,.81],[.12,1.04],[.18,1.15]]),.018,-3.16,0x836039);
        stroke(bell([[-.44,.71],[-.32,.91],[-.26,1.24],[-.19,1.39],[-.085,1.44]]),.024,-3.15,0x63816a);
        for (const y of [1.28,1.33]) stroke(bell([[-.255,y],[0,y-.036],[.25,y]]),.013,-3.14,0x665634);
        stroke(bell([[.26,.68],[.46,.69]]),.027,-3.14,0x8b673a);
      } else {
        for (let i=0;i<3;i++) {
          const dx = -.39 + i*.355;
          const end = i === 1 ? .68 : 1.12 + .14*i;
          const top = i === 1 ? 1.54 : 1.82;
          for (let j=0;j<12;j++) {
            const y = top - j*.104;
            if (y < end) break;
            const cx = x+dx+.045*Math.sin(y*4.+i);
            const w = j%2 ? .015 : .036;
            stroke([[cx-w,y],[cx,y+.075],[cx+w,y],[cx,y-.066],[cx-w,y]],.016,-3.25,0x162923);
          }
        }
      }
      for (let i=0;i<15;i++) {
        const a = i*7.35, rx = x+.50*Math.sin(a);
        band([rx,.25],[rx+.12*Math.cos(a),.41+.23*Math.sin(i*.96)**2],.013,-3.08,0x1a302b);
      }
    } else if (arena === 'foundry') {
      const mouth: Point2[] = [[x-.62,.27],[x-.58,.92],[x-.35,1.20],[x+.35,1.20],[x+.58,.92],[x+.62,.27]];
      panel(mouth,-3.47,0xab4119,-.52);
      stroke(mouth,.125,-3.31,0x22191b);
      stroke(mouth,.024,-3.29,0x925335);
      for (let i=-2;i<=2;i++) {
        const px = x+i*.217;
        band([px,.255],[px,1.2-Math.abs(i)*.073],.139,-3.21,0x211a1c);
        band([px-.068,.26],[px-.068,1.18-Math.abs(i)*.073],.014,-3.19,0x94401a);
      }
      for (const dx of [-.23,.23]) {
        band([x+dx,.26],[x+dx,.79],.049,-3.13,0xea762d);
      }
      for (const y of [1.21,1.30,1.74]) {
        band([x-.68,y],[x+.68,y],.064,-3.28,0x261819);
        band([x-.66,y+.03],[x+.66,y+.03],.012,-3.26,0x79432c);
      }
      for (const dx of [-1,1]) {
        const brace: Point2[] = [[x+.72*dx,.68],[x+.49*dx,1.28],[x+.23*dx,1.65],[x+.23*dx,2.6]];
        stroke(brace,.15,-3.14,0x291e20);
        stroke(brace,.026,-3.11,0x67402d);
      }
    } else {
      // Asymmetric occultation, broken gilt tracery and raking diagonal leads.
      if (side > 0) {
        for (let i=0;i<18;i++) {
          const a=i*Math.PI/9;
          const ray = (r: number): Point2 => [x+Math.cos(a)*r,1.34+Math.sin(a)*r];
          band(ray(.42),ray(i%2 ? .48 : .56),.012,-3.51,0xc18b42);
        }
        oval(x,1.34,.412,.412,-3.46,0xd3a04e);
        oval(x+.095,1.43,.392,.392,-3.41,0x201a29);
      }
      for (let i=-1;i<=1;i++) {
        const cx = x+i*.34;
        const top = side>0 ? .86+.12*Math.abs(i) : 1.76-.43*Math.abs(i);
        stroke(lancet(cx,.166,.25,top),.047,-3.24,0x241b29);
        stroke(lancet(cx,.151,.25,top-.024),.012,-3.21,0xaf8242);
      }
      for (let i=0;i<4;i++) {
        const q = x-.48+i*.22;
        stroke([[q,.32],[q+.36,.78],[q+.38,side>0?.87:1.39]],.023,-3.15,night);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
  geometry.computeBoundingSphere();
  return geometry;
}

interface StageRigBone {
  bone: THREE.Bone;
  bind: THREE.Quaternion;
  position: THREE.Vector3;
  ax: THREE.Vector3;
  ay: THREE.Vector3;
  az: THREE.Vector3;
}

interface StageCharacter {
  lease: ModelLease;
  root: THREE.Group;
  body: THREE.Group;
  bones: Map<string, StageRigBone>;
  materials: THREE.Material[];
  staffOrb?: { hand: THREE.Bone; local: THREE.Vector3 };
}

const stageScratchA = new THREE.Vector3();
const stageScratchB = new THREE.Vector3();
const stageColorA = new THREE.Color();
const stageColorB = new THREE.Color();
const STAGE_RAD = Math.PI / 180;

function buildStageCharacter(
  lease: ModelLease,
  targetHeight: number,
  isHero: boolean,
  roughDefault: number,
): StageCharacter {
  // AssetLoader owns the unique skinned instance and releases its skeleton.
  // Clone only the materials that receive the stage lighting treatment.
  const clone = lease.scene;
  clone.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(clone, true);
  const measuredHeight = Math.max(0.01, bounds.max.y - bounds.min.y);
  const factor = targetHeight / measuredHeight;
  const root = new THREE.Group();
  const body = new THREE.Group();
  body.scale.setScalar(factor);
  body.position.set(0, -bounds.min.y * factor, 0);
  body.add(clone);
  root.add(body);

  const bones = new Map<string, StageRigBone>();
  const materials: THREE.Material[] = [];
  let staffOrb: StageCharacter['staffOrb'];

  const rootQuatInv = clone.getWorldQuaternion(new THREE.Quaternion()).invert();
  const bindQuat = new THREE.Quaternion();

  clone.traverse(node => {
    if (node instanceof THREE.Bone) {
      node.getWorldQuaternion(bindQuat).premultiply(rootQuatInv).invert();
      bones.set(node.name, {
        bone: node,
        bind: node.quaternion.clone(),
        position: node.position.clone(),
        ax: new THREE.Vector3(1, 0, 0).applyQuaternion(bindQuat),
        ay: new THREE.Vector3(0, 1, 0).applyQuaternion(bindQuat),
        az: new THREE.Vector3(0, 0, 1).applyQuaternion(bindQuat),
      });
    }
    if (!(node instanceof THREE.Mesh)) return;
    node.castShadow = true;
    node.receiveShadow = true;
    const patch = (src: THREE.Material) => {
      const mat = src instanceof THREE.MeshStandardMaterial ? src.clone() : new THREE.MeshStandardMaterial({ color: 0x888888 });
      mat.metalness = mat.metalness < 1 ? mat.metalness : 0.04;
      mat.roughness = THREE.MathUtils.clamp((mat.roughness ?? roughDefault) * (isHero ? .84 : .90), .22, 1);
      if (mat instanceof THREE.MeshPhysicalMaterial) mat.specularIntensity = Math.max(.45, mat.specularIntensity);
      mat.envMapIntensity = isHero ? 1.30 : 1.18;
      mat.fog = false;
      // With an implicit scene probe r174 substitutes scene.environmentIntensity.
      // Borrow the current PMREM explicitly, including after a context restore.
      mat.onBeforeRender = (_renderer, scene) => { mat.envMap = scene.environment; };
      mat.customProgramCacheKey = () => isHero ? 'ds_sanctuary_hero_v2' : 'ds_sanctuary_pet_v2';
      mat.onBeforeCompile = shader => {
        if (isHero) {
          // The GLB has a single painted atlas. Separate amber metal and
          // saturated violet gems in linear colour, leaving pale skin and cloth soft.
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <roughnessmap_fragment>', `
              #include <roughnessmap_fragment>
              vec3 paint = diffuseColor.rgb;
              float gilt = smoothstep(.045,.19,paint.g - 1.45*paint.b) * smoothstep(.06,.24,paint.r - paint.b);
              float jewel = smoothstep(.055,.22,min(paint.b,paint.r) - paint.g) * smoothstep(.09,.38,paint.b);
              roughnessFactor = clamp(mix(roughnessFactor,.22,max(gilt,jewel)),.22,1.);
            `)
            .replace('#include <metalnessmap_fragment>', `
              #include <metalnessmap_fragment>
              metalnessFactor = mix(metalnessFactor,.48,gilt);
            `);
        }
        shader.fragmentShader = shader.fragmentShader.replace('#include <aomap_fragment>', `
          #include <aomap_fragment>
          // Let the high-intensity probe pick out the polished details while
          // preserving the painted shadow values of cloth and skin under AgX.
          reflectedLight.indirectDiffuse *= .68;
          reflectedLight.indirectSpecular *= mix(1.,.46,smoothstep(.27,.73,roughnessFactor));
        `).replace('#include <opaque_fragment>', `
          outgoingLight = max(vec3(0.),mix(vec3(luminance(outgoingLight)),outgoingLight,1.26));
          outgoingLight *= mix(vec3(.50),vec3(1.),smoothstep(vec3(.025),vec3(.65),outgoingLight));
          float softSkin = smoothstep(.32,.73,diffuseColor.r) * smoothstep(.16,.45,diffuseColor.g)
            * (1.-smoothstep(.0,.15,diffuseColor.b-diffuseColor.r));
          outgoingLight += softSkin * diffuseColor.rgb * vec3(.21,.15,.107) * (1.-metalnessFactor);
          float fresnel = pow(1. - saturate(dot(normal,normalize(vViewPosition))), 2.32);
          float amber = smoothstep(-.12,.93,dot(normal.xy,vec2(-.98,.18)));
          float arcane = smoothstep(-.08,.91,dot(normal.xy,vec2(.72,.69)));
          vec3 rimLight = vec3(1.0, 0.72, 0.36) * amber + vec3(0.46, 0.74, 1.0) * arcane;
          outgoingLight += rimLight * fresnel * ${isHero ? '.44' : '.31'};
          // Warm diffuse wrap under the brim and around the shaded cheeks.
          float shade = 1. - smoothstep(.12,.68,luminance(totalDiffuse) / max(.04,luminance(diffuseColor.rgb)));
          outgoingLight += diffuseColor.rgb * vec3(.17,.073,.042) * shade * (1. - metalnessFactor);
          #include <opaque_fragment>
        `);
      };
      materials.push(mat);
      return mat;
    };
    node.material = Array.isArray(node.material) ? node.material.map(patch) : patch(node.material);
    if (!isHero || !(node instanceof THREE.SkinnedMesh)) return;
    const handIndex = node.skeleton.bones.findIndex(bone => bone.name === 'Hand_L');
    if (handIndex >= 0) {
      // Centre of hero-4's orb in mesh bind space. The highest hand vertex
      // is on the crescent above it. Convert once and follow the rigid grip.
      const local = new THREE.Vector3(-.718915, 1.240345, .2946)
        .applyMatrix4(node.bindMatrix).applyMatrix4(node.skeleton.boneInverses[handIndex]);
      staffOrb = { hand: node.skeleton.bones[handIndex], local };
    }
  });

  return { lease, root, body, bones, materials, staffOrb };
}

function disposeStageCharacter(ch: StageCharacter): void {
  ch.root.removeFromParent();
  for (const m of ch.materials) m.dispose();
  ch.lease.release();
}

const SANCTUARY_RUNE_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv * 2.0 - 1.0;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SANCTUARY_RUNE_FRAGMENT = /* glsl */ `
  uniform sampler2D uRune;
  uniform float uTime;
  uniform vec3 uAccent;
  uniform vec3 uElement;
  varying vec2 vUv;
  mat2 rot2(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
  float stroke(float d, float width, float px) {
    float aa = max(.0008,.55 * px);
    return smoothstep(-aa,aa,d+width) - smoothstep(-aa,aa,d-width);
  }
  void main() {
    float r = length(vUv);
    float a = atan(vUv.y, vUv.x + .00001);
    float radialPx = fwidth(r);
    // Derive tangential coverage before wrapping the dial at twelve sectors.
    float tangentPx = dot(abs(vUv.yx),fwidth(vUv)) / max(.01,r);
    float outer = stroke(r-.951,.006,radialPx) + .58*stroke(r-.803,.004,radialPx);
    float inner = stroke(r-.575,.008,radialPx) + .54*stroke(r-.535,.0038,radialPx);
    float meridian = abs(sin(6.*a)) * r / 6.;
    float ticks = stroke(sin(30.*a)*r/30.,.0045,tangentPx)
      * (1.-smoothstep(.013,.013+radialPx,abs(r-.912)));
    float starD = min(meridian + .30*abs(r-.875),.36*meridian + abs(r-.875));
    float stars = 1. - smoothstep(.009,.009+.55*(radialPx+tangentPx),starD);
    // Interlocked lozenges turn inside the fixed, engraved outer scale.
    float turn = a + uTime * .045;
    float braid = abs(r-.686) + .103*abs(sin(turn*6.)) - .094;
    float filigree = stroke(braid,.0048,max(fwidth(braid),.65*radialPx));
    vec2 rotUv = rot2(-uTime * .061) * vUv * .62 + .5;
    float sigil = texture2D(uRune,rotUv).a * (1.-smoothstep(.65,.79,r));
    float glow = exp(-48.*(r-.56)*(r-.56));
    float pulse = .96 + .04*sin(uTime*1.3-r*3.);
    vec3 amber = vec3(1.,.49,.12);
    vec3 gold = mix(amber,uAccent,.32);
    vec3 col = mix(gold,mix(amber,uElement,.18),1.-smoothstep(.50,.77,r));
    col *= 1. + .62*inner + .85*stars;
    float alpha = (.31*outer + .42*inner + .26*ticks + .52*stars + .24*filigree
      + .14*sigil + .073*glow) * pulse * smoothstep(.17,.46,r) * (1.-smoothstep(.96,1.,r));
    if (alpha < 0.004) discard;
    gl_FragColor = vec4(col, min(.78,alpha));
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const SANCTUARY_INSTANCED_UV_VERTEX = /* glsl */ `
  attribute float aPhase;
  varying vec2 vUv;
  flat varying float vPhase;
  void main() {
    vUv = uv;
    vPhase = aPhase;
    gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  }
`;

const SANCTUARY_SHAFT_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform vec3 uColor;
  varying vec2 vUv;
  flat varying float vPhase;
  void main() {
    gl_FragColor = vec4(0.0);
    float x = abs(vUv.x - 0.5) * 2.0;
    float across = pow(max(0.0, 1.0 - x), 2.3);
    float vert = smoothstep(0.0, 0.22, vUv.y) * (1.0 - smoothstep(0.58, 1.0, vUv.y));
    float shimmer = 0.76 + 0.24 * sin(vUv.x * 9.0 + vUv.y * 3.5 - uTime * 0.55 + vPhase);
    float alpha = across * vert * shimmer * .056;
    if (alpha < 0.002) discard;
    gl_FragColor = vec4(uColor * 1.15, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const SANCTUARY_EMBER_VERTEX = /* glsl */ `
  attribute vec4 aSeed;
  uniform float uTime;
  varying vec2 vUv;
  varying float vAlpha;
  flat varying float vKind;
  void main() {
    float speed = aSeed.w > 0.5 ? 0.38 : 0.11;
    float t = uTime;
    float life = fract(aSeed.z + t * speed * (0.72 + 0.45 * fract(aSeed.w * 7.3)));
    vec3 center = vec3(0.0);
    float size = 0.09;
    if (aSeed.w > 0.5) {
      // Rising brazier flame & cinder sparks anchored on the two flanking braziers.
      float side = aSeed.x < 0.0 ? -1.55 : 1.55;
      float swirl = life * 3.8 + aSeed.z * 18.0;
      float spread = 0.08 + life * 0.24;
      center = vec3(side + cos(swirl) * spread, 1.06 + life * 2.25, -0.95 + sin(swirl) * spread);
      size = mix(.066,.018,life) * (0.75 + 0.5 * fract(aSeed.y * 13.1));
    } else {
      // Slow drifting Sanctum atmospheric embers & arcane dust motes.
      float driftX = sin(t * 0.55 + aSeed.z * 21.0) * 0.35;
      float driftZ = cos(t * 0.42 + aSeed.w * 19.0) * 0.28;
      center = vec3(aSeed.x + driftX, 0.28 + life * 3.6, aSeed.y + driftZ);
      size = mix(0.06, 0.13, fract(aSeed.z * 9.7));
    }
    vec4 view = modelViewMatrix * vec4(center, 1.0);
    view.xy += position.xy * size;
    gl_Position = projectionMatrix * view;
    vUv = uv;
    vKind = aSeed.w;
    vAlpha = smoothstep(0.0, 0.16, life) * (1.0 - smoothstep(0.66, 1.0, life)) * (aSeed.w > 0.5 ? .51 : .26);
  }
`;

const SANCTUARY_EMBER_FRAGMENT = /* glsl */ `
  uniform sampler2D uEmber;
  uniform sampler2D uGlow;
  uniform vec3 uColor;
  uniform vec3 uElement;
  varying vec2 vUv;
  varying float vAlpha;
  flat varying float vKind;
  void main() {
    gl_FragColor = vec4(0.0);
    float isBrazier = step(0.5, vKind);
    vec4 tex = mix(texture2D(uGlow, vUv), texture2D(uEmber, vUv), isBrazier);
    float feather = 1.0 - smoothstep(0.36, 0.5, length(vUv - 0.5));
    vec3 tint = mix(mix(uColor, uElement, 0.42), mix(uColor * 1.45, vec3(1.0, 0.94, 0.78) * 1.55, tex.r * 0.55), isBrazier);
    float alpha = clamp(pow(max(0.0, tex.a), 1.2) * feather * vAlpha, 0.0, 0.92);
    if (alpha < 0.003) discard;
    gl_FragColor = vec4(tint, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const SANCTUARY_ORB_VERTEX = /* glsl */ `
  uniform float uSize;
  varying vec2 vUv;
  void main() {
    vec4 view = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    // Put the glow just above the front of the 8.4 cm gem, retaining depth tests.
    view.z += .087;
    view.xy += position.xy * uSize;
    gl_Position = projectionMatrix * view;
    vUv = uv;
  }
`;

const SANCTUARY_MOTE_VERTEX = /* glsl */ `
  attribute float aSize;
  varying vec2 vUv;
  void main() {
    vec4 view = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    view.xy += position.xy * aSize;
    gl_Position = projectionMatrix * view;
    vUv = uv;
  }
`;

const SANCTUARY_ORB_FRAGMENT = /* glsl */ `
  uniform sampler2D uGlow;
  uniform sampler2D uStar;
  uniform float uTime;
  uniform vec3 uColor;
  uniform vec3 uCore;
  varying vec2 vUv;
  mat2 rot2(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
  void main() {
    gl_FragColor = vec4(0.0);
    vec2 p = vUv * 2.0 - 1.0;
    float d = length(p);
    if (d > 1.0) discard;
    vec4 glow = texture2D(uGlow, vUv);
    vec2 stUv = rot2(uTime * .43) * (vUv - 0.5) + 0.5;
    vec4 star = texture2D(uStar, stUv);
    float pulse = .86 + .045 * sin(uTime * 3.4);
    float halo = (.5 * glow.a + .5 * exp(-4.8*d*d)) * (1. - smoothstep(.58,1.,d));
    vec2 spot = p - vec2(-.085,.10);
    float corePin = exp(-dot(spot,spot)*112.);
    float starRays = star.a * (1. - smoothstep(.12,.88,d));
    vec3 col = uColor * (1.06 + .42 * halo) + uCore * (1.02 * corePin + .48 * starRays);
    float alpha = min(.84, (halo * .26 + corePin * .54 + starRays * .24) * pulse);
    if (alpha < 0.003) discard;
    gl_FragColor = vec4(col, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const SANCTUARY_FLAME_FRAGMENT = /* glsl */ `
  uniform sampler2D uEmber;
  uniform float uTime;
  uniform vec3 uColor;
  varying vec2 vUv;
  flat varying float vPhase;
  void main() {
    gl_FragColor = vec4(0.0);
    vec2 uv = vUv;
    uv.x += 0.08 * sin(uv.y * 8.5 - uTime * 6.5 + vPhase) * uv.y;
    vec4 tex = texture2D(uEmber, uv);
    float h = uv.y;
    float x = uv.x - .5;
    float flame = .18 * (1. - smoothstep(.19,.92,h));
    float wick = 1. - smoothstep(.01,flame+.026,abs(x + .042*sin(h*10.+vPhase)));
    wick *= .61 + .39*smoothstep(.008,.055,abs(x-.016*sin(h*12.+vPhase)));
    float fork = 1. - smoothstep(.006,.089,abs(abs(x) - .18 + .075*h));
    fork *= (1. - smoothstep(.26,.68,h)) * (.48+.52*tex.r);
    float mask = max(wick, fork) * smoothstep(.02,.17,h) * (1.-smoothstep(.44,.98,h));
    float core = wick * (1. - smoothstep(.17,.47,h));
    float left = 1. - step(3.,vPhase);
    vec3 flameTint = mix(uColor,vec3(1.,.235,.032),.78*left);
    vec3 col = mix(flameTint * (1.06 + .64*tex.r),vec3(2.4,1.03,.18),core);
    float alpha = mask * (.58+.31*tex.a) * (.95+.05*sin(uTime*7.+vPhase));
    if (alpha < 0.004) discard;
    gl_FragColor = vec4(col, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export interface SanctuaryPreviewOptions {
  arena: ArenaId;
  starterElement?: string | null;
  petAssetId?: string | null;
  dt: number;
  visible?: boolean;
}

/** Isolated 3D Gothic Sanctum diorama rendered during Sanctuary without touching combat Scene/Camera/R. */
export class SanctuaryStage {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(34, 16 / 9, 0.15, 60);
  private readonly fog = new THREE.FogExp2(SANCTUARY_MOODS.crypt.fogColor, SANCTUARY_MOODS.crypt.fogDensity);
  private readonly hemi = new THREE.HemisphereLight(0x8ea8dc, 0x1a1522, 0.88);
  private readonly key = new THREE.DirectionalLight(0xcce0ff, 2.15);
  private readonly rim = new THREE.DirectionalLight(0x62bcf4, 1.75);
  private readonly brazierLights: THREE.PointLight[];
  private readonly staffLight = new THREE.PointLight(0xe8a848, .22, 1.38, 1.55);
  private readonly faceFill = new THREE.PointLight(0xffe1c6, 2.62, 5.2, 1.4);
  private readonly petContact = { value: new THREE.Vector3() };
  private readonly floorMat: THREE.MeshStandardMaterial;
  private readonly wallMat: THREE.MeshStandardMaterial;
  private readonly pillarGroup = new THREE.Group();
  private readonly reliefMaterial = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
  private relief?: THREE.Mesh;
  private readonly stageArena = { value: 0 };
  private readonly runeUniforms: Record<string, THREE.IUniform>;
  private readonly emberUniforms: Record<string, THREE.IUniform>;
  private readonly orbUniforms: Record<string, THREE.IUniform>;
  private readonly shaftUniforms: Record<string, THREE.IUniform>;
  private readonly flameUniforms: Record<string, THREE.IUniform>;
  private readonly staffOrbMesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly orbMoteMesh: THREE.InstancedMesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly orbMoteCount: number;
  private readonly moteMatrix = new THREE.Matrix4();
  private readonly disposables: { dispose(): void }[] = [];

  private pillarMesh?: THREE.InstancedMesh;
  private pillarArena?: ArenaId;
  private hero?: StageCharacter;
  private heroLoading = false;
  private pet?: StageCharacter;
  private desiredPetId: string | null = null;
  private loadedPetId: string | null = null;
  private petEpoch = 0;
  private clock = 0;
  private initialized = false;
  private reduced = false;
  private disposed = false;
  private shadowDirty = true;
  private retryAfter = 0;
  private retryPet = false;
  private retryHero = false;
  private needsRender = true;

  private readonly curBrazier = new THREE.Color(SANCTUARY_MOODS.crypt.brazierColor);
  private readonly curShaft = new THREE.Color(SANCTUARY_MOODS.crypt.shaftColor);
  private readonly curRune = new THREE.Color(SANCTUARY_MOODS.crypt.runeColor);
  private readonly curEmber = new THREE.Color(SANCTUARY_MOODS.crypt.emberColor);
  private readonly curFloor = new THREE.Color(SANCTUARY_MOODS.crypt.floorTint);
  private readonly curWall = new THREE.Color(SANCTUARY_MOODS.crypt.wallTint);
  private readonly curElem = new THREE.Color(ELEMENT_PALETTE.default[0]);
  private readonly curCore = new THREE.Color(ELEMENT_PALETTE.default[1]);

  constructor(
    private readonly assets: AssetLoader,
    textures: ReadonlyMap<string, THREE.Texture>,
    private readonly mobile: boolean,
  ) {
    this.scene.fog = this.fog;
    this.scene.background = this.fog.color;
    this.scene.environmentIntensity = .57;
    this.key.position.set(-4.5, 8.4, 5.2);
    configureKeyShadow(this.key, 3.15, 4, 17);
    updateKeyShadow(this.key, !mobile, MAX_SHADOW_SIZE);
    this.rim.position.set(5.2, 4.4, -6.2);
    this.scene.add(this.hemi, this.key, this.key.target, this.rim, this.rim.target);

    this.brazierLights = (mobile ? [] : [-1.55, 1.55]).map(x => {
      const l = new THREE.PointLight(SANCTUARY_MOODS.crypt.brazierColor, 0, 5.5, 1.8);
      l.position.set(x, x < 0 ? 1.58 : 1.43, x < 0 ? -.79 : -.95);
      this.scene.add(l);
      return l;
    });
    this.staffLight.position.set(0.45, 1.62, 0.25);
    this.faceFill.position.set(0.13, 1.32, 2.38);
    this.scene.add(this.staffLight, this.faceFill);

    // 1. Weathered Sanctum stone floor extending gracefully into arena fog.
    const floorGeom = new THREE.PlaneGeometry(34, 34);
    this.floorMat = new THREE.MeshStandardMaterial({
      color: this.curFloor, roughness: 0.72, metalness: 0.08, envMapIntensity: 0.72,
    });
    const patina = createStoneNoiseTexture();
    this.disposables.push(this.reliefMaterial,patina);
    // Baked masonry and glass share one material across all four reliefs.
    // Glass is recessed behind the tracery. Only the tread receives furnace spill.
    this.reliefMaterial.customProgramCacheKey = () => 'sanctuary-apse';
    this.reliefMaterial.onBeforeCompile = shader => {
      shader.uniforms.uPatina = { value: patina };
      shader.uniforms.uArena = this.stageArena;
      shader.vertexShader = 'varying vec3 vRelief;\n' + shader.vertexShader.replace('#include <begin_vertex>', `
        #include <begin_vertex>
        vRelief = position;
      `);
      shader.fragmentShader = `
        varying vec3 vRelief;
        uniform sampler2D uPatina;
        uniform float uArena;
      ` + shader.fragmentShader.replace('#include <color_fragment>', `
        #include <color_fragment>
        vec2 p = vec2(vRelief.x,vRelief.y - vRelief.z*.31);
        vec4 rock = texture2D(uPatina,p*vec2(.28,.49));
        vec4 fog = texture2D(uPatina,p*vec2(.106,.27) + rock.ag*.054);
        vec2 windowUV = vec2(abs(p.x)-1.23,vRelief.y-1.29);
        float cavity = smoothstep(.32,.82,length(windowUV*vec2(1.2,.69)));
        float aged = .53 + .36*rock.r + .25*rock.b + .24*rock.g;
        float light = 1.-smoothstep(.06,.64,abs(windowUV.x));
        diffuseColor.rgb *= aged * (.88 - .46*cavity);
        if (vRelief.z < -3.49) {
          float cloud = smoothstep(.21,.75,.52*fog.g + .31*rock.r + .17*rock.g);
          float litSide = uArena == 0. ? -1. : 1.;
          float falloff = 1.-smoothstep(.18,.96,length(vec2(p.x-litSide*1.23,vRelief.y-1.48)));
          float panes = smoothstep(.0,.083,abs(fract((p.x+p.y*.57)*3.3)-.5));
          diffuseColor.rgb *= (.40 + .62*cloud + .24*falloff) * (.87 + .13*panes);
          if (uArena == 0.) {
            diffuseColor.rgb += vec3(.049,.097,.176)*falloff*cloud;
          } else if (uArena == 1.) {
            diffuseColor.rgb += vec3(.013,.095,.059)*cloud*light*(1.-smoothstep(.32,1.3,vRelief.y));
          } else if (uArena == 3.) {
            diffuseColor.rgb += vec3(.18,.074,.012)*falloff*cloud;
          }
        }
        if (vRelief.y < .26 && vRelief.z > -3.12) {
          float spill = abs(abs(p.x)-1.23-.22*(vRelief.z+3.));
          float lip = smoothstep(.68,.99,fract(vRelief.y/.085+.985));
          float glow = .28 + .52*rock.g + lip*.35;
          if (uArena == 2.) {
            diffuseColor.rgb *= .25;
            diffuseColor.rgb += vec3(.40,.079,.008)*glow*
              (.33*(1.-smoothstep(.06,.44,spill))+.67*(1.-smoothstep(.028,.095,spill)));
          } else {
            vec3 tint = uArena == 0. ? vec3(.029,.046,.092) : uArena == 1. ? vec3(.008,.064,.035) : vec3(.094,.047,.008);
            diffuseColor.rgb += tint*light*glow*(.29+.71*lip);
          }
        }
        if (uArena == 2. && vRelief.y >= .26) {
          float draft = smoothstep(.26,1.13,vRelief.y);
          diffuseColor.rgb *= (1. - .54*draft) * (.67+.46*rock.g);
          diffuseColor.rgb += vec3(.071,.009,.001)*light*(1.-draft)*fog.g;
        }
      `);
    };
    this.floorMat.customProgramCacheKey = () => 'ds_sanctuary_floor_v3';
    this.floorMat.onBeforeCompile = shader => {
      shader.uniforms.uArena = this.stageArena;
      shader.vertexShader = 'varying vec3 vSancPos;\n' + shader.vertexShader.replace('#include <project_vertex>', `
        #include <project_vertex>
        vSancPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
      `);
      shader.fragmentShader = `
        varying vec3 vSancPos;
        uniform float uArena;
        float sHash(vec2 p) {
          vec3 a = fract(vec3(p.xyx) * vec3(.1031,.1030,.0973));
          a += dot(a, a.yzx + 33.33);
          return fract((a.x + a.y) * a.z);
        }
        float sNoise(vec2 p) {
          vec2 f = fract(p), b = floor(p); f = f * f * (3. - 2. * f);
          return mix(mix(sHash(b), sHash(b + vec2(1,0)), f.x), mix(sHash(b + vec2(0,1)), sHash(b + 1.), f.x), f.y);
        }
      ` + shader.fragmentShader.replace('#include <color_fragment>', `
        vec2 g = vSancPos.xz;
        float r = length(g);
        float w1 = sNoise(g * .45);
        float w2 = sNoise(g * 1.9 + w1 * 1.4);
        vec2 tile = g / 1.55;
        tile.x += .5 * mod(floor(tile.y), 2.);
        vec2 loc = abs(fract(tile) - .5);
        float seam = .5 - max(loc.x, loc.y);
        float rel = smoothstep(.004, .017 + .58*max(fwidth(g.x),fwidth(g.y)), seam);
        float slab = .72 + .32 * sHash(floor(tile)) + .24 * (w2 - .45);
        float vig = 1. - smoothstep(3.5, 13.5, r);
        diffuseColor.rgb *= slab * (.30 + .70 * rel) * (.22 + .78 * vig);
        float underStep = smoothstep(1.72,1.96,r);
        diffuseColor.rgb *= .36 + .64*underStep;
        totalEmissiveRadiance += vec3(.037,.014,.003)*rel*underStep*(1.-smoothstep(1.8,2.68,r));
        float spill = (1.-smoothstep(-2.3,.44,g.y)) * (.36+.64*rel);
        float aperture = abs(g.x) - (1.23 + .22*(g.y+3.));
        if (uArena == 2.) {
          totalEmissiveRadiance += vec3(.30,.051,.008)*spill*(1.-smoothstep(.036,.15,abs(aperture)));
        } else if (uArena == 1.) {
          totalEmissiveRadiance += vec3(.012,.11,.068)*spill*smoothstep(.19,.72,w2);
        } else {
          float pane = g.x + .61*g.y;
          float lead = smoothstep(.043,.083,abs(fract(pane*1.85)-.5));
          vec3 glass = uArena == 0. ? vec3(.032,.067,.15) : vec3(.17,.091,.018);
          totalEmissiveRadiance += glass*spill*lead*(1.-smoothstep(.32,.69,abs(aperture)));
        }
      `);
    };
    const floor = new THREE.Mesh(floorGeom, this.floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.scene.add(floor);
    this.disposables.push(floorGeom, this.floorMat);

    // 2. Carved obsidian stepped altar dais under the Mage & Pet.
    const pedGeom = sanctuaryPedestalGeometry();
    const pedMat = new THREE.MeshStandardMaterial({
      color: 0x28232c, roughness: .69, metalness: .07, envMapIntensity: .68,
    });
    pedMat.customProgramCacheKey = () => 'ds_sanctuary_pedestal_v3';
    pedMat.onBeforeCompile = shader => {
      shader.uniforms.uPatina = { value: patina };
      shader.uniforms.uPetContact = this.petContact;
      shader.vertexShader = 'varying vec3 vPedPos;\n' + shader.vertexShader.replace('#include <project_vertex>', `
        #include <project_vertex>
        vPedPos = position;
      `);
      shader.fragmentShader = 'varying vec3 vPedPos; uniform sampler2D uPatina; uniform vec3 uPetContact;\n' + shader.fragmentShader.replace('#include <color_fragment>', `
        float pr = length(vPedPos.xz);
        float angle = atan(vPedPos.z, vPedPos.x + .00001);
        float y = vPedPos.y;
        float px = max(.002,.55*fwidth(pr));
        float bevel = smoothstep(.19,.20,y)*(1.-smoothstep(.211,.217,y));
        float trim = bevel * (.52+.48*smoothstep(.13,.38,abs(sin(angle*3.+.38))));
        float ledge = min(abs(pr-1.322),abs(pr-1.49));
        float inlay = 1.-smoothstep(.003,.009+px,ledge);
        float notch = abs(sin(angle*24.))*pr/24.;
        float tooth = (1.-smoothstep(.003,.007+px,notch)) * (1.-smoothstep(.036,.048+px,abs(pr-1.405)));
        trim = max(trim,.79*inlay + .46*tooth);
        float joint = (1. - smoothstep(.003,.013,abs(y-.146))) * smoothstep(1.2,1.31,pr);
        vec4 chips = texture2D(uPatina,vPedPos.xz*.81);
        float veins = 1. - smoothstep(.014,.034,abs(chips.a-.47));
        float split = (1.-smoothstep(.01,.033,abs(sin(angle*4.+.80)))) * smoothstep(1.18,1.3,pr);
        diffuseColor.rgb *= (.51+.55*chips.b+.51*chips.g) * (1.-.76*joint) * (1.-.22*veins-.61*split);
        diffuseColor.rgb = mix(diffuseColor.rgb,vec3(.25,.121,.035)*(.69+.53*chips.g),trim);
        vec2 shoes = vec2(abs(vPedPos.x)-.17,vPedPos.z-.075);
        vec2 pet = (vPedPos.xz-uPetContact.xy)*vec2(1.,.84);
        float contact = 1. - max(.74*exp(-dot(shoes,shoes)*29.),uPetContact.z*.79*exp(-dot(pet,pet)*12.));
        diffuseColor.rgb *= contact;
        float spill = exp(-7.*(pr-.68)*(pr-.68)) * smoothstep(.12,.49,pr);
        totalEmissiveRadiance += vec3(.055,.021,.004)*spill*contact*(.65+.55*chips.r);
      `).replace('#include <roughnessmap_fragment>', `
        #include <roughnessmap_fragment>
        roughnessFactor = mix(roughnessFactor - .22*chips.g + .21*veins,.29,trim);
      `).replace('#include <metalnessmap_fragment>', `
        #include <metalnessmap_fragment>
        metalnessFactor = mix(metalnessFactor,.78,trim);
      `).replace('#include <aomap_fragment>', `
        #include <aomap_fragment>
        reflectedLight.indirectDiffuse *= contact;
        reflectedLight.indirectSpecular *= contact;
      `);
    };
    const pedestal = new THREE.Mesh(pedGeom, pedMat);
    pedestal.receiveShadow = true;
    pedestal.castShadow = !mobile;
    this.scene.add(pedestal);
    this.disposables.push(pedGeom, pedMat);

    // 3. Glowing etched arcane rune circle on the upper dais slab.
    const runeTex = textures.get('vfx_tex_arcane_rune') ?? null;
    const emberTex = textures.get('vfx_tex_fire_ember') ?? null;
    const glowTex = textures.get('vfx_tex_soft_glow') ?? null;
    const starTex = textures.get('vfx_tex_prism_star') ?? null;

    this.runeUniforms = {
      uRune: { value: runeTex }, uTime: { value: 0 },
      uAccent: { value: this.curRune }, uElement: { value: this.curElem },
    };
    const runeGeom = new THREE.PlaneGeometry(2.26, 2.26);
    const runeMat = new THREE.ShaderMaterial({
      uniforms: this.runeUniforms,
      vertexShader: SANCTUARY_RUNE_VERTEX, fragmentShader: SANCTUARY_RUNE_FRAGMENT,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: true,
    });
    const runeDisc = new THREE.Mesh(runeGeom, runeMat);
    runeDisc.rotation.x = -Math.PI / 2;
    runeDisc.position.y = 0.226;
    runeDisc.renderOrder = 3;
    this.scene.add(runeDisc);
    this.disposables.push(runeGeom, runeMat);

    // 4. Curved Gothic arcade apse backdrop using shared wallBayGeometry().
    this.wallMat = new THREE.MeshStandardMaterial({
      color: this.curWall, roughness: 0.78, metalness: 0.14, envMapIntensity: 0.65,
    });
    const bayGeom = wallBayGeometry();
    const bays = 7;
    const apse = new THREE.InstancedMesh(bayGeom, this.wallMat, bays);
    const mat4 = new THREE.Matrix4();
    const sc = new THREE.Vector3(2.35, 1.55, 1.0);
    for (let i = 0; i < bays; i++) {
      const a = Math.PI * (0.14 + 0.72 * i / (bays - 1));
      const r = 6.2;
      const x = Math.cos(a) * r;
      const z = -Math.sin(a) * r + 0.6;
      const yaw = Math.atan2(-x, -z) + Math.PI;
      apse.setMatrixAt(i, mat4.makeRotationY(yaw).scale(sc).setPosition(x, 0, z));
    }
    apse.receiveShadow = true;
    apse.computeBoundingSphere();
    this.scene.add(apse);
    this.disposables.push(bayGeom, this.wallMat, apse);

    // 5. Flanking Gothic pillars (swapped dynamically per ArenaId).
    this.scene.add(this.pillarGroup);
    this.rebuildPillars('crypt');

    // 6. Sculpted bronze braziers + glowing coal beds + live billboard fire tongues.
    const brazierGeom = sanctuaryBrazierGeometry();
    const brazierMat = new THREE.MeshStandardMaterial({
      color: 0x98613b, roughness: .335, metalness: .84, envMapIntensity: 1.08,
    });
    // The coals are part of the lathe, so the near rim and grate occlude them
    // at the same depth as the metal. No translucent glow card across the bowl.
    brazierMat.customProgramCacheKey = () => 'sanctuary-bronze-embers-v1';
    brazierMat.onBeforeCompile = shader => {
      shader.vertexShader = 'varying vec3 vBowl;\n' + shader.vertexShader.replace('#include <begin_vertex>', `
        #include <begin_vertex>
        vBowl = position;
      `);
      shader.fragmentShader = STONE_AND_EMBERS + 'varying vec3 vBowl;\n' + shader.fragmentShader
        .replace('#include <color_fragment>', `
          #include <color_fragment>
          float r = length(vBowl.xz);
          float bed = smoothstep(1.02,1.05,vBowl.y) * (1. - smoothstep(.316,.34,r));
          float rim = smoothstep(1.025,1.088,vBowl.y) * (1. - bed);
          float hammer = mineral(vBowl.xz * 32. + vBowl.y * vec2(13.,27.));
          diffuseColor.rgb *= (.80 + .36 * hammer) * (1. - .91 * bed);
          diffuseColor.rgb *= 1. + rim * vec3(.28,.52,.39);
          totalEmissiveRadiance += vec3(.065,.017,.002) * rim;
          float radialAA = 2. * fwidth(r);
          if (bed > 0.) {
            totalEmissiveRadiance += bed * emberBed(vBowl.xz * 2.8,r/.33,radialAA,vec3(1.,.32,.038));
          }
        `)
        .replace('#include <roughnessmap_fragment>', `
          #include <roughnessmap_fragment>
          roughnessFactor = mix(roughnessFactor + .17 * (.5 - hammer) - .06 * rim, .92, bed);
        `)
        .replace('#include <metalnessmap_fragment>', `
          #include <metalnessmap_fragment>
          metalnessFactor *= 1. - bed;
        `);
    };
    // Four dark bronze teeth break the glow at each bowl's inner rim.
    const tooth = new THREE.ExtrudeGeometry(new THREE.Shape([
      new THREE.Vector2(-.034,0),new THREE.Vector2(.034,0),new THREE.Vector2(.012,.104),
      new THREE.Vector2(0,.146),new THREE.Vector2(-.022,.09),
    ]), { depth: .022, bevelSegments: 1, bevelSize: .006, bevelThickness: .005 });
    const grate = new THREE.InstancedMesh(tooth,brazierMat,8);
    for (let i=0;i<8;i++) {
      const angle = (i%4-1.5)*.36;
      const x = (i<4 ? -1.55 : 1.55) + .346*Math.sin(angle);
      grate.setMatrixAt(i, mat4.makeRotationY(angle).setPosition(x,1.061,-.95+.346*Math.cos(angle)));
    }
    this.scene.add(grate);
    this.disposables.push(grate,tooth);
    const flameGeom = new THREE.PlaneGeometry(.66, .81);
    const flamePhases = new Float32Array(4);
    flameGeom.setAttribute('aPhase', new THREE.InstancedBufferAttribute(flamePhases, 1));
    this.flameUniforms = {
      uEmber: { value: emberTex }, uTime: { value: 0 }, uColor: { value: this.curBrazier },
    };
    const flameMat = new THREE.ShaderMaterial({
      uniforms: this.flameUniforms,
      vertexShader: SANCTUARY_INSTANCED_UV_VERTEX, fragmentShader: SANCTUARY_FLAME_FRAGMENT,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      blending: THREE.NormalBlending, toneMapped: true, forceSinglePass: true,
    });
    const flameMesh = new THREE.InstancedMesh(flameGeom, flameMat, 4);
    flameMesh.renderOrder = 10;
    flameMesh.frustumCulled = false;
    let flameIdx = 0;
    for (const [idx, x] of ([-1.55, 1.55] as const).entries()) {
      const brazier = new THREE.Mesh(brazierGeom, brazierMat);
      // Offset the coal pattern by one flute while keeping the bronze silhouette.
      brazier.rotation.y = idx * Math.PI / 3;
      brazier.position.set(x, 0, -0.95);
      brazier.castShadow = !mobile;
      brazier.receiveShadow = true;
      this.scene.add(brazier);

      for (let layer = 0; layer < 2; layer++) {
        flamePhases[flameIdx] = idx * 3.1 + layer * 1.7;
        const height = (idx ? .84 : 1) * (layer ? .65 : 1);
        mat4.makeRotationY(layer ? -.51 : .18).scale(new THREE.Vector3(.81,height,1))
          .setPosition(x + (layer ? .107 : -.052),1.005+.405*height,layer ? -.89 : -.97);
        flameMesh.setMatrixAt(flameIdx++, mat4);
      }
    }
    flameMesh.instanceMatrix.needsUpdate = true;
    this.scene.add(flameMesh);
    this.disposables.push(brazierGeom, brazierMat, flameGeom, flameMat, flameMesh);

    // 7. Subtle diagonal volumetric light shafts (single instanced draw).
    const shaftGeom = new THREE.PlaneGeometry(1.75, 6.8);
    const shaftSpecs: [number, number, number, number][] = [
      [-1.35, 3.2, -2.55, -0.26], [-0.25, 3.4, -3.25, -0.22],
      [0.95, 3.3, -2.85, -0.24], [2.10, 3.1, -2.45, -0.28],
    ];
    const shaftPhases = new Float32Array(shaftSpecs.length);
    shaftGeom.setAttribute('aPhase', new THREE.InstancedBufferAttribute(shaftPhases, 1));
    this.shaftUniforms = { uTime: { value: 0 }, uColor: { value: this.curShaft } };
    const shaftMat = new THREE.ShaderMaterial({
      uniforms: this.shaftUniforms,
      vertexShader: SANCTUARY_INSTANCED_UV_VERTEX, fragmentShader: SANCTUARY_SHAFT_FRAGMENT,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending, toneMapped: true,
    });
    const shaftMesh = new THREE.InstancedMesh(shaftGeom, shaftMat, shaftSpecs.length);
    shaftMesh.renderOrder = 6;
    shaftMesh.frustumCulled = false;
    for (const [i, [sx, sy, sz, rz]] of shaftSpecs.entries()) {
      shaftPhases[i] = i * 1.9;
      mat4.makeRotationZ(rz).setPosition(sx, sy, sz);
      shaftMesh.setMatrixAt(i, mat4);
    }
    shaftMesh.instanceMatrix.needsUpdate = true;
    this.scene.add(shaftMesh);
    this.disposables.push(shaftGeom, shaftMat, shaftMesh);

    // 8. Drifting Sanctuary embers & rising brazier sparks (instanced billboards).
    const count = mobile ? 26 : 52;
    const emberGeom = new THREE.InstancedBufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    emberGeom.setIndex(quad.index);
    emberGeom.setAttribute('position', quad.getAttribute('position'));
    emberGeom.setAttribute('uv', quad.getAttribute('uv'));
    const seeds = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      const isBrazier = i < Math.floor(count * 0.55);
      seeds[4 * i] = isBrazier ? (i % 2 === 0 ? -1 : 1) : (((i * 0.618034) % 1) - 0.5) * 6.4;
      seeds[4 * i + 1] = isBrazier ? ((i * 0.73205) % 1) : -3.4 + ((i * 0.41421) % 1) * 4.8;
      seeds[4 * i + 2] = (i * 0.754877 + 0.17) % 1;
      seeds[4 * i + 3] = isBrazier ? 0.55 + ((i * 0.317) % 0.45) : ((i * 0.271) % 0.45);
    }
    emberGeom.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    emberGeom.instanceCount = count;
    this.emberUniforms = {
      uTime: { value: 0 },
      uEmber: { value: emberTex }, uGlow: { value: glowTex },
      uColor: { value: this.curEmber }, uElement: { value: this.curElem },
    };
    const emberMat = new THREE.ShaderMaterial({
      uniforms: this.emberUniforms,
      vertexShader: SANCTUARY_EMBER_VERTEX, fragmentShader: SANCTUARY_EMBER_FRAGMENT,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: true,
    });
    const embers = new THREE.Mesh(emberGeom, emberMat);
    embers.frustumCulled = false;
    embers.renderOrder = 14;
    this.scene.add(embers);
    this.disposables.push(quad, emberGeom, emberMat);

    // 9. Glowing elemental staff orb + orbiting elemental motes (pure camera-facing billboards, zero spheres).
    const orbQuad = new THREE.PlaneGeometry(1, 1);
    this.orbUniforms = {
      uGlow: { value: glowTex }, uStar: { value: starTex },
      uTime: { value: 0 }, uSize: { value: .43 },
      uColor: { value: this.curElem }, uCore: { value: this.curCore },
    };
    const orbMat = new THREE.ShaderMaterial({
      uniforms: this.orbUniforms,
      vertexShader: SANCTUARY_ORB_VERTEX, fragmentShader: SANCTUARY_ORB_FRAGMENT,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: true,
    });
    this.staffOrbMesh = new THREE.Mesh(orbQuad, orbMat);
    this.staffOrbMesh.visible = false;
    this.staffOrbMesh.frustumCulled = false;
    this.staffOrbMesh.renderOrder = 22;
    this.scene.add(this.staffOrbMesh);
    this.disposables.push(orbQuad, orbMat);

    this.orbMoteCount = mobile ? 3 : 5;
    const moteGeom = new THREE.PlaneGeometry(1, 1);
    const moteSizes = new Float32Array(this.orbMoteCount);
    for (let i = 0; i < this.orbMoteCount; i++) moteSizes[i] = .085 + (i % 2) * .018;
    moteGeom.setAttribute('aSize', new THREE.InstancedBufferAttribute(moteSizes, 1));
    const moteMat = new THREE.ShaderMaterial({
      uniforms: this.orbUniforms,
      vertexShader: SANCTUARY_MOTE_VERTEX, fragmentShader: SANCTUARY_ORB_FRAGMENT,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: true,
    });
    this.orbMoteMesh = new THREE.InstancedMesh(moteGeom, moteMat, this.orbMoteCount);
    this.orbMoteMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.orbMoteMesh.visible = false;
    this.orbMoteMesh.frustumCulled = false;
    this.orbMoteMesh.renderOrder = 23;
    this.scene.add(this.orbMoteMesh);
    this.disposables.push(moteGeom, moteMat, this.orbMoteMesh);
  }

  private rebuildPillars(arena: ArenaId): void {
    if (this.pillarArena === arena && this.pillarMesh) return;
    if (this.pillarMesh) {
      this.pillarMesh.removeFromParent();
      this.pillarMesh.geometry.dispose();
      this.pillarMesh.dispose();
      this.pillarMesh = undefined;
    }
    this.relief?.removeFromParent();
    this.relief?.geometry.dispose();
    this.stageArena.value = { crypt: 0, marsh: 1, foundry: 2, citadel: 3 }[arena];
    this.relief = new THREE.Mesh(apseRelief(arena), this.reliefMaterial);
    this.relief.name = 'apse-' + arena;
    this.pillarGroup.add(this.relief);
    const geom = pillarGeometry(arena);
    const coords: [number, number, number][] = [
      [-2.10, -1.95, 0.54], [2.10, -1.95, 0.54],
      [-4.05, -3.35, 0.62], [4.05, -3.35, 0.62],
    ];
    const mesh = new THREE.InstancedMesh(geom, this.wallMat, coords.length);
    const m = new THREE.Matrix4();
    coords.forEach(([x, z, r], i) => {
      mesh.setMatrixAt(i, m.makeScale(r, 1.15, r).setPosition(x, 0, z));
    });
    mesh.castShadow = !this.mobile;
    mesh.receiveShadow = true;
    mesh.computeBoundingSphere();
    this.pillarGroup.add(mesh);
    this.pillarMesh = mesh;
    this.pillarArena = arena;
    this.shadowDirty = true;
    this.needsRender = true;
  }

  private ensureHero(): void {
    if (this.hero || this.heroLoading || this.disposed || (this.retryHero && !this.retryDue())) return;
    this.retryHero = false;
    this.heroLoading = true;
    void this.assets.acquireModel('hero-4').then(lease => {
      this.heroLoading = false;
      if (this.disposed) { lease.release(); return; }
      const ch = buildStageCharacter(lease, 1.85, true, 0.72);
      ch.root.position.set(0, 0.22, 0);
      ch.root.rotation.y = 0.16;
      this.scene.add(ch.root);
      this.hero = ch;
      this.shadowDirty = true;
      this.needsRender = true;
    }, () => {
      this.heroLoading = false;
      this.retryHero = true;
      this.retryAfter = performance.now() + 2000;
    });
  }

  retryDue(): boolean {
    return (this.retryHero || this.retryPet) && performance.now() >= this.retryAfter;
  }

  private ensurePet(petAssetId: string | null | undefined): void {
    const next = petAssetId && petAssetId.trim() ? petAssetId.trim() : null;
    if (next === this.desiredPetId && !(this.retryPet && this.retryDue())) return;
    this.retryPet = false;
    this.desiredPetId = next;
    const epoch = ++this.petEpoch;
    if (!next) {
      if (this.pet) {
        disposeStageCharacter(this.pet);
        this.pet = undefined;
        this.loadedPetId = null;
        this.shadowDirty = true;
        this.needsRender = true;
      }
      return;
    }
    if (this.pet) {
      this.pet.root.visible = this.loadedPetId === next;
      this.shadowDirty = true;
      if (this.pet.root.visible) return;
    }
    void this.assets.acquireModel(next).then(lease => {
      if (this.disposed || epoch !== this.petEpoch || this.desiredPetId !== next) {
        lease.release();
        return;
      }
      const ch = buildStageCharacter(lease, 0.90, false, 0.74);
      if (this.pet) disposeStageCharacter(this.pet);
      ch.root.position.set(-1.15, 0.14, 0.22);
      ch.root.rotation.y = 0.42;
      this.scene.add(ch.root);
      this.pet = ch;
      this.loadedPetId = next;
      this.shadowDirty = true;
      this.needsRender = true;
    }, () => {
      if (this.disposed || epoch !== this.petEpoch) return;
      this.retryPet = true;
      this.retryAfter = performance.now() + 2000;
    });
  }

  setReducedMotion(reduced: boolean): void {
    if (this.reduced !== reduced) this.markDirty();
    this.reduced = reduced;
  }

  applyPerfTier(profile: TierProfile): void {
    if (updateKeyShadow(this.key, !this.mobile && profile.shadows, environmentShadowSize(profile))) this.markDirty();
  }

  markDirty(): void {
    this.shadowDirty = true;
    this.needsRender = true;
  }

  consumeNeedsRender(): boolean {
    const dirty = this.needsRender;
    this.needsRender = false;
    return dirty;
  }

  consumeShadowDirty(): boolean {
    const dirty = this.shadowDirty;
    this.shadowDirty = false;
    return dirty;
  }

  update(opts: SanctuaryPreviewOptions, canvasWidth: number, canvasHeight: number): void {
    if (this.disposed) return;
    const dt = THREE.MathUtils.clamp(Number.isFinite(opts.dt) ? opts.dt : 0, 0, 0.05);
    if (!this.reduced) this.clock += dt;
    const t = this.reduced ? 0 : this.clock;

    this.ensureHero();
    this.ensurePet(opts.petAssetId);
    const pet = this.pet?.root;
    this.petContact.value.set(pet?.position.x ?? 0, pet?.position.z ?? 0, pet?.visible ? 1 : 0);
    this.rebuildPillars(opts.arena);

    // Smooth arena mood transition (snaps cleanly on very first preview frame).
    const mood = SANCTUARY_MOODS[opts.arena] ?? SANCTUARY_MOODS.crypt;
    const blend = this.reduced || !this.initialized || dt <= 0 ? 1 : 1 - Math.exp(-5.0 * dt);
    this.initialized = true;
    this.fog.color.lerp(stageColorA.setHex(mood.fogColor), blend);
    this.fog.density = THREE.MathUtils.lerp(this.fog.density, mood.fogDensity, blend);
    this.hemi.color.lerp(stageColorA.setHex(mood.sky), blend);
    this.hemi.groundColor.lerp(stageColorA.setHex(mood.ground), blend);
    this.hemi.intensity = THREE.MathUtils.lerp(this.hemi.intensity, mood.hemiIntensity, blend);
    this.key.color.lerp(stageColorA.setHex(mood.keyColor), blend);
    this.key.intensity = THREE.MathUtils.lerp(this.key.intensity, mood.keyIntensity, blend);
    this.rim.color.lerp(stageColorA.setHex(mood.rimColor), blend);
    this.rim.intensity = THREE.MathUtils.lerp(this.rim.intensity, mood.rimIntensity, blend);
    this.curBrazier.lerp(stageColorA.setHex(mood.brazierColor), blend);
    this.curShaft.lerp(stageColorA.setHex(mood.shaftColor), blend);
    this.curRune.lerp(stageColorA.setHex(mood.runeColor), blend);
    this.curEmber.lerp(stageColorA.setHex(mood.emberColor), blend);
    this.curFloor.lerp(stageColorA.setHex(mood.floorTint), blend);
    this.curWall.lerp(stageColorA.setHex(mood.wallTint), blend);
    this.floorMat.color.copy(this.curFloor);
    this.wallMat.color.copy(this.curWall);

    // Smooth starter element tint for the glowing staff orb & altar rune core.
    const elemKey = (opts.starterElement ?? '').toLowerCase();
    const [elemHex, coreHex] = ELEMENT_PALETTE[elemKey] ?? ELEMENT_PALETTE.default;
    this.curElem.lerp(stageColorA.setHex(elemHex), blend);
    this.curCore.lerp(stageColorB.setHex(coreHex), blend);
    this.staffLight.color.copy(this.curElem);

    // Flickering warm brazier lights (calmer under reducedMotion).
    const flickAmp = this.reduced ? 0 : .065;
    for (const [i, light] of this.brazierLights.entries()) {
      const f = 1 + flickAmp * (0.6 * Math.sin(t * 6.4 + i * 2.7) + 0.4 * Math.sin(t * 11.3 + i * 4.1));
      light.color.copy(this.curBrazier);
      if (i === 0) light.color.lerp(stageColorA.setHex(0xff9236), .79);
      light.intensity = (i ? 1.34 : 2.74) * f;
    }

    // Only model, architecture or tier changes invalidate the baked shadow.
    this.runeUniforms.uTime.value = t;
    this.emberUniforms.uTime.value = t;
    this.orbUniforms.uTime.value = t;
    this.shaftUniforms.uTime.value = t;
    this.flameUniforms.uTime.value = t;

    // Warm, well-framed Gothic Sanctum altar camera (pitch 20 deg, generous full-body distance).
    const aspect = Math.max(0.35, canvasWidth / Math.max(1, canvasHeight));
    if (this.camera.aspect !== aspect) {
      this.camera.aspect = aspect;
      this.camera.updateProjectionMatrix();
    }
    const pitch = 20 * STAGE_RAD;
    const dist = 7.35;
    const targetY = 0.92;
    this.camera.position.set(0, targetY + dist * Math.sin(pitch), dist * Math.cos(pitch));
    this.camera.lookAt(0, targetY, 0);
    this.camera.updateMatrixWorld();

    // Animate live 3D Mage gentle breathing/idle poise + attach glowing elemental staff orb.
    if (this.hero) {
      const breath = Math.sin(t * 1.85);
      const sway = Math.sin(t * 0.92);
      const staffWave = Math.sin(t * 1.35);
      for (const j of this.hero.bones.values()) {
        j.bone.quaternion.copy(j.bind);
        j.bone.position.copy(j.position);
        switch (j.bone.name) {
          case 'Chest':
            stageScratchA.copy(j.ay).applyQuaternion(j.bind);
            j.bone.position.addScaledVector(stageScratchA, 0.011 * breath);
            j.bone.rotateOnAxis(j.ax, (1.8 * breath + 1.5) * STAGE_RAD)
              .rotateOnAxis(j.az, 1.8 * sway * STAGE_RAD);
            break;
          case 'Spine':
            j.bone.rotateOnAxis(j.ay, 2.2 * sway * STAGE_RAD);
            break;
          case 'Head':
            j.bone.rotateOnAxis(j.ay, (-4.0 + 2.6 * Math.sin(t * 0.62)) * STAGE_RAD)
              .rotateOnAxis(j.ax, (1.2 * breath + 5.0) * STAGE_RAD);
            break;
          case 'UpperArm_L':
            j.bone.rotateOnAxis(j.az, (11 + 1.8 * staffWave) * STAGE_RAD)
              .rotateOnAxis(j.ax, (-18 + 3.2 * staffWave) * STAGE_RAD);
            break;
          case 'ForeArm_L':
            j.bone.rotateOnAxis(j.ax, (-14 + 2.4 * staffWave) * STAGE_RAD);
            break;
          case 'UpperArm_R':
            j.bone.rotateOnAxis(j.az, (-12 - 1.4 * sway) * STAGE_RAD)
              .rotateOnAxis(j.ax, (-4 + 2.8 * breath) * STAGE_RAD);
            break;
          case 'ForeArm_R':
            j.bone.rotateOnAxis(j.ax, (-18 + 2.2 * breath) * STAGE_RAD);
            break;
        }
      }
      this.hero.root.updateMatrixWorld(true);
      if (this.hero.staffOrb) {
        const { hand, local } = this.hero.staffOrb;
        stageScratchB.copy(local).applyMatrix4(hand.matrixWorld);
      } else {
        stageScratchB.set(0.45, 1.66, 0.25);
      }
      this.staffOrbMesh.visible = true;
      this.staffOrbMesh.position.copy(stageScratchB);
      this.staffLight.position.copy(stageScratchB);
      this.staffLight.intensity = .22 + .018 * Math.sin(t * 3.4);
      this.orbMoteMesh.visible = !this.reduced;
      if (this.orbMoteMesh.visible) {
        for (let i = 0; i < this.orbMoteCount; i++) {
          const a = t * (1.8 + 0.3 * i) + i * (Math.PI * 2 / this.orbMoteCount);
          const rad = 0.20 + 0.05 * Math.sin(t * 2.3 + i);
          this.moteMatrix.makeTranslation(
            stageScratchB.x + Math.cos(a) * rad,
            stageScratchB.y + Math.sin(a * 1.4 + i) * 0.13,
            stageScratchB.z + Math.sin(a) * rad,
          );
          this.orbMoteMesh.setMatrixAt(i, this.moteMatrix);
        }
        this.orbMoteMesh.instanceMatrix.needsUpdate = true;
      }
    }

    // Animate Companion Pet idle breathing, curious head sway, and tail wag.
    if (this.pet?.root.visible) {
      const petBreath = Math.sin(t * 2.35);
      const tailCycle = t * 6.2;
      this.pet.root.position.y = 0.14 + 0.010 * (0.5 + 0.5 * petBreath);
      for (const j of this.pet.bones.values()) {
        j.bone.quaternion.copy(j.bind);
        j.bone.position.copy(j.position);
        switch (j.bone.name) {
          case 'Body':
            j.bone.rotateOnAxis(j.ax, 0.025 + 0.018 * petBreath);
            break;
          case 'Head':
            j.bone.rotateOnAxis(j.ay, 0.14 * Math.sin(t * 0.95 + 0.8))
              .rotateOnAxis(j.az, 0.06 * Math.sin(t * 0.72));
            break;
          case 'Tail':
            j.bone.rotateOnAxis(j.ay, 0.56 * Math.sin(tailCycle));
            break;
          case 'TailTip':
            j.bone.rotateOnAxis(j.ay, 0.68 * Math.sin(tailCycle - 1.0));
            break;
        }
      }
      this.pet.root.updateMatrixWorld(true);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.petEpoch++;
    if (this.hero) {
      disposeStageCharacter(this.hero);
      this.hero = undefined;
    }
    if (this.pet) {
      disposeStageCharacter(this.pet);
      this.pet = undefined;
    }
    if (this.pillarMesh) {
      this.pillarMesh.removeFromParent();
      this.pillarMesh.geometry.dispose();
      this.pillarMesh.dispose();
      this.pillarMesh = undefined;
    }
    this.relief?.geometry.dispose();
    for (const l of this.brazierLights) {
      l.removeFromParent();
      l.dispose();
    }
    this.staffLight.removeFromParent();
    this.staffLight.dispose();
    this.faceFill.removeFromParent();
    this.faceFill.dispose();
    this.hemi.dispose();
    this.key.dispose();
    this.rim.dispose();
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.scene.clear();
    this.scene.fog = null;
    this.scene.background = null;
    this.scene.environment = null;
  }
}
