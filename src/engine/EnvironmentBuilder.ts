import * as THREE from 'three';
import { clone as cloneSkeleton } from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { ArenaId, ArenaLayout, DeepReadonly, GameSettings, WorldSnapshot } from '../types/game';
import type { AssetLoader, ModelLease } from './AssetLoader';
import type { TierProfile } from './SceneManager';

const PRESETS = {
  crypt: {
    fog: [0x0e1018, 0.0155], sky: [0x8ea6d4, 0x1e1922, 0.78],
    key: [0xd4e2ff, 1.85, -10, 18, 7], rim: [0x68b8f0, 1.15, 8, 7, -11],
    torch: [0xff9f52, 3.8, 7.2], floor: [0x2b2e3a, 0.74, 0.05], wall: 0x363642,
  },
  marsh: {
    fog: [0x0b1516, 0.0170], sky: [0x7dbdb0, 0x14201c, 0.82],
    key: [0xb8e6d8, 1.65, -9, 17, 8], rim: [0x52c7be, 1.18, 8, 6, -10],
    torch: [0xffc270, 3.6, 6.8], floor: [0x1e2c2a, 0.38, 0.09], wall: 0x2b3935,
  },
  foundry: {
    fog: [0x150d0f, 0.0148], sky: [0xb89c94, 0x2b1410, 0.74],
    key: [0xffd2ba, 1.80, -9, 17, 6], rim: [0x7ca2f2, 1.30, 7, 7, -11],
    torch: [0xff7d3d, 3.5, 6.8], floor: [0x232026, 0.54, 0.18], wall: 0x3a2a28,
  },
  citadel: {
    fog: [0x110c1a, 0.0158], sky: [0xa992cf, 0x211728, 0.84],
    key: [0xe4dcff, 1.82, -11, 16, 6], rim: [0xe8b254, 1.48, 10, 6, -9],
    torch: [0xffb96e, 4.0, 7.2], floor: [0x2a2338, 0.56, 0.11], wall: 0x342c42,
  },
} as const;

// The player lantern competes for a spare spell-light slot so the entire arena
// stays within the mobile light budget, even during an extraction.
export function arenaLantern(id: ArenaId) {
  return PRESETS[id].torch;
}

type Layout = DeepReadonly<ArenaLayout>;
type Surface = 'floor' | 'pillar' | 'wall';

// Radius as a fraction of the collider, then height in metres. The same
// one-metre profile is scaled independently by each supplied XZ radius.
const PROFILES: Record<ArenaId, [number, number][]> = {
  crypt: [[0.82, 0.52], [0.77, 0.72], [0.69, 0.76], [0.64, 3.18], [0.72, 3.24],
    [0.72, 3.33], [0.88, 3.55], [0.89, 3.75], [0.74, 3.8], [0.67, 3.66], [0, 3.66]],
  marsh: [[0.72, 0.5], [0.55, 0.86], [0.52, 1.44], [0.86, 1.52], [0.86, 1.68],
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
    vertex.setXYZ(i, vertex.getX(i) * scale, y - fracture, vertex.getZ(i) * scale);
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
        // A: organic ridge crack FBM centered around 0.5 (abs(a - 0.5) in GLSL gives sub-texel crisp cracks)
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

const SURFACE_INPUTS = /* glsl */ `
  varying vec3 vArenaPos;
  varying vec2 vArenaUv;
  uniform vec2 uFocus;
  uniform float uTime;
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
  float lineMask(float distanceToLine, float w, float aa) {
    return 1. - smoothstep(w, w + aa, abs(distanceToLine));
  }
  #ifdef ARENA_FLOOR
    uniform vec4 uPillars[8];
    uniform vec4 uHeatWaves[4];
    uniform sampler2D uStoneNoise;
    uniform float uFloorBump;
    #ifdef MARSH
      uniform float uRain;
      uniform float uRipple;
      uniform sampler2D uWater;
    #endif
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
  float midWear = texture2D(uStoneNoise, ground * .0625 + vec2(macroWear * .168, -macroWear * .138)).g;
  vec4 fineSample = texture2D(uStoneNoise, ground * .30625 + vec2(midWear * .24, -macroWear * .19));
  float wear = clamp(.44 * macroWear + .56 * midWear, 0., 1.);
  float grain = fineSample.b;
  float originDist = length(ground);
  // Weathered radial stone walkways connecting the central arcane seal toward all eight pillars.
  float cardPath = min(abs(ground.x), abs(ground.y));
  float diagPath = min(abs(ground.x - ground.y), abs(ground.x + ground.y)) * .7071068;
  float pathDist = min(cardPath, diagPath);
  float fwPath = max(.012, fwidth(pathDist));
  float walkFade = smoothstep(4.7, 5.5, originDist) * (1. - smoothstep(37., 46., originDist));
  float walkWeather = smoothstep(.22, .56, .82 - macroWear * .52);
  float walkMask = (1. - smoothstep(1.06, 1.38, pathDist)) * walkFade * walkWeather;
  float curbLine = lineMask(pathDist - 1.24, .035, max(.014, fwPath * .9)) * walkFade * walkWeather;
  // Irregular staggered stone courses with merged ashlar double-slabs (zero checkerboard repetition).
  vec2 tile = ground / 2.25;
  #if defined(CRYPT) || defined(MARSH)
    tile.y *= 1.34;
    float rowIdx = floor(tile.y);
    float rowScale = mix(.80, 1.26, stoneHash(vec2(rowIdx, 19.7)));
    float rowShift = stoneHash(vec2(rowIdx, 7.13)) * 2.1;
    tile.x = tile.x * rowScale + rowShift;
    tile += (midWear - .5) * .038;
  #elif defined(CITADEL)
    tile = mat2(.7071, .7071, -.7071, .7071) * (ground / 2.15);
    tile += (midWear - .5) * .022;
  #else
    tile = ground / 2.35;
    float rowIdxF = floor(tile.y);
    tile.x += .5 * mod(rowIdxF, 2.) + (stoneHash(vec2(rowIdxF, 5.1)) - .5) * .28;
  #endif
  vec2 cellId = floor(tile);
  vec2 cellLocal = fract(tile) - .5;
  vec2 local = abs(cellLocal);
  float mergeRight = step(.60, stoneHash(cellId + vec2(3.1, 11.7)));
  float mergeLeft = step(.60, stoneHash(cellId + vec2(2.1, 11.7)));
  float suppressX = cellLocal.x > 0. ? mergeRight : mergeLeft;
  #ifdef FOUNDRY
    suppressX *= .45;
  #endif
  float seamX = mix(.5 - local.x, .5, suppressX);
  float seamY = .5 - local.y;
  float seam = min(seamX, seamY);
  vec2 slabKey = vec2(cellId.x - (cellLocal.x < 0. ? mergeLeft : 0.), cellId.y);
  float aa = max(.004, fwidth(seam) * .65);
  float relief = smoothstep(.002, aa + .014, seam);
  float rim = lineMask(seam - .022, .0038, aa) * relief;
  float slabTone = stoneHash(slabKey);
  float slabTemp = stoneHash(slabKey + vec2(41.2, 13.7));
  vec3 slabHue = mix(vec3(.90, .95, 1.07), vec3(1.08, .97, .88), slabTemp);
  float macroPatch = .72 + .52 * macroWear;
  float variation = (.66 + .36 * slabTone + .26 * (midWear - .42) + .14 * (grain - .5)) * macroPatch;
  diffuseColor.rgb *= slabHue * variation * (.26 + .74 * relief) + .22 * rim;
  // Walkways carry slightly smoother worn flagstones with chiseled stone curbs.
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.08, 1.04, .98) + vec3(.004, .003, .002), walkMask * .42);
  diffuseColor.rgb *= 1. - .34 * curbLine;
  diffuseColor.rgb += vec3(.018, .014, .010) * lineMask(pathDist - 1.18, .016, fwPath) * walkFade * walkWeather * relief;
  // Organic cracked flagstone veins driven by domain-warped pre-baked FBM ridges.
  float crackField = abs(fineSample.a - .5);
  float crackLine = (1. - smoothstep(.007, .026, crackField)) * smoothstep(.32, .70, midWear);
  diffuseColor.rgb *= 1. - .50 * crackLine;
  // Sculpted central arcane inlay seal at origin (0, 0) + distant compass ring (distance-gated).
  float fwOrig = max(.012, fwidth(originDist) * .85);
  float groove = abs(originDist - 14.5) < .25 ? lineMask(originDist - 14.5, .042, fwOrig) : 0.;
  if (originDist < 5.65) {
    float sealOuter = lineMask(originDist - 5.15, .048, fwOrig);
    float sealMid = lineMask(originDist - 4.60, .026, fwOrig);
    float sealInner = lineMask(originDist - 2.35, .034, fwOrig);
    float sealAngle = atan(ground.y, ground.x + .00001);
    float spokeWave = abs(sin(sealAngle * 4.));
    float sealSpokes = (1. - smoothstep(.018, .045, spokeWave)) * smoothstep(2.35, 2.55, originDist) * (1. - smoothstep(4.50, 4.70, originDist));
    float sealBand = smoothstep(2.1, 2.4, originDist) * (1. - smoothstep(5.05, 5.25, originDist));
    float runeTicks = lineMask(originDist - 4.88, .12, fwOrig) * smoothstep(.58, .76, sin(sealAngle * 24.));
    groove = max(groove, max(max(sealOuter, max(sealMid, sealInner)), sealSpokes * .75));
    diffuseColor.rgb *= 1. - .26 * groove;
    vec3 inlayTint = vec3(.082, .058, .028);
    #ifdef MARSH
      inlayTint = vec3(.026, .062, .054);
    #elif defined(FOUNDRY)
      inlayTint = vec3(.095, .044, .020);
    #elif defined(CITADEL)
      inlayTint = vec3(.098, .070, .032);
    #endif
    float inlayMask = max(lineMask(originDist - 5.21, .020, fwOrig), max(lineMask(originDist - 2.41, .016, fwOrig), runeTicks * .65));
    diffuseColor.rgb = mix(diffuseColor.rgb, inlayTint * (.75 + .5 * relief), clamp(inlayMask * .62 + sealSpokes * .28, 0., .65));
    totalEmissiveRadiance += inlayTint * (.16 * runeTicks + .08 * sealSpokes * sealBand) * (.65 + .35 * sin(uTime * 1.4 + originDist));
  } else if (groove > 0.) {
    diffuseColor.rgb *= 1. - .26 * groove;
  }
  float wetness = 0.;
  #ifdef FOUNDRY
    float rivet = length(local - .433);
    diffuseColor.rgb *= 1. - .52 * lineMask(rivet - .023, .005, aa);
    float charPatch = smoothstep(.56, .82, macroWear);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.014, .012, .013), charPatch * .52);
    float fissure = max(lineMask(seam, .005, aa), crackLine * .75) * smoothstep(.46, .74, wear);
    float forgePulse = .22 + .09 * sin(uTime * 1.9 + wear * 6.5);
    totalEmissiveRadiance += vec3(.22, .030, .007) * forgePulse * fissure;
  #elif defined(CITADEL)
    float brass = lineMask(seam - .069, .0035, aa) * smoothstep(.20, .66, wear);
    float studs = lineMask(length(local - .43), .024, aa);
    float giltPatch = smoothstep(.64, .88, midWear) * relief * .38;
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.076, .054, .024), clamp(.68 * max(brass, studs) + giltPatch, 0., .72));
    float shaft = smoothstep(.89, 1., cos(ground.x * .54 + ground.y * .26)) * (.5 + .5 * wear);
    totalEmissiveRadiance += vec3(.018, .011, .004) * shaft;
  #elif defined(MARSH)
    float mossPatch = smoothstep(.46, .76, 1. - macroWear) * (.45 + .55 * (1. - relief));
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.018, .036, .026), mossPatch * .55);
    wetness = smoothstep(.32, .62, macroWear * .62 + midWear * .38);
    float wave = sin(ground.y * 11. + ground.x * 2. + wear * 7. + uTime * .7);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.013, .039, .034) * (1. + .16 * wave), wetness * .92);
    if (uRipple > 0. || uRain > 0.) {
      vec2 cell = mat2(.94, .342, -.342, .94) * ground * .31;
      vec2 rCellId = floor(cell);
      float birth = stoneHash(rCellId);
      float phase = fract(uTime * 1.25 + birth);
      vec2 jitter = vec2(stoneHash(rCellId + 4.7), stoneHash(rCellId - 25.3)) - .5;
      float size = (.15 + .26 * phase) * (.65 + uRipple * .35);
      vec2 rippleUv = (fract(cell) - .5 - jitter * .56) / size + .5;
      float ripple = texture2D(uWater, rippleUv).a * sin(phase * 3.14159265);
      ripple *= smoothstep(.23, .54, stoneHash(rCellId - 2.1)) * smoothstep(1., 3., distance(ground, uFocus));
      totalEmissiveRadiance += vec3(.026, .082, .068) * ripple * max(uRipple, uRain * .24);
    }
  #else
    float cryptMoss = smoothstep(.56, .82, macroWear) * (1. - .55 * relief);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.019, .030, .038), cryptMoss * .55);
    float ashDust = smoothstep(.62, .88, 1. - macroWear) * grain;
    diffuseColor.rgb += vec3(.006, .007, .009) * ashDust;
  #endif
  // Contact plinth AO and CPU-hoisted flickering brazier light pools around the eight column disks.
  float clearance = 100.;
  float brazierPool = 0.;
  for (int i=0; i<8; ++i) {
    vec4 pil = uPillars[i];
    vec2 dp = vArenaPos.xz - pil.xy;
    float maxR = pil.z + 4.1;
    float d2 = dot(dp, dp);
    if (d2 < maxR * maxR) {
      float pDist = sqrt(d2) - pil.z;
      clearance = min(clearance, pDist);
      float fall = 1. - smoothstep(0., 4.1, pDist);
      brazierPool += fall * fall * pil.w;
    }
  }
  brazierPool = min(brazierPool, 1.35);
  diffuseColor.rgb *= .28 + .72 * smoothstep(0., .72, clearance);
  #ifdef CRYPT
    totalEmissiveRadiance += vec3(.165, .068, .018) * brazierPool * (.62 + .38 * relief);
  #elif defined(MARSH)
    totalEmissiveRadiance += vec3(.026, .086, .072) * brazierPool * (.62 + .38 * relief);
  #elif defined(FOUNDRY)
    totalEmissiveRadiance += vec3(.195, .044, .010) * brazierPool * (.62 + .38 * relief);
  #elif defined(CITADEL)
    totalEmissiveRadiance += vec3(.145, .084, .024) * brazierPool * (.62 + .38 * relief);
  #endif
  // Stronger perimeter vignette & wall AO darkening within 7.5m of the +/-50m boundary.
  float wallClear = 50. - max(abs(vArenaPos.x), abs(vArenaPos.z));
  float cornerVignette = 1. - .22 * smoothstep(42., 68., originDist);
  diffuseColor.rgb *= (.36 + .64 * smoothstep(0., 7.5, wallClear)) * cornerVignette;
  diffuseColor.rgb = clamp(diffuseColor.rgb, vec3(.012), vec3(.145));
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
  diffuseColor.rgb *= (.68 + .42*wear) * (.44 + .56*smoothstep(0.,.7,h));
  #ifdef ARENA_PILLAR
    float face = abs(fract(a*8.)-.5);
    float channel = lineMask(face-.36, .022, .035) * step(.64,h) * step(h,3.25);
    float bands = max(lineMask(h-.34,.04,.018),lineMask(h-3.18,.052,.02));
    float plate = max(channel,bands);
    float capBevel = smoothstep(3.2, 3.85, h);
    diffuseColor.rgb *= 1. + .22 * capBevel * (1. - .35 * wear);
    #ifdef FOUNDRY
      plate = max(plate, lineMask(h-2.95,.084,.012));
      totalEmissiveRadiance += vec3(.28,.045,.006) * channel * smoothstep(.7,1.45,h);
      totalEmissiveRadiance += vec3(.34,.048,.005) * step(3.2,h) * step(h,3.24) * (.4 + wear);
    #elif defined(CRYPT)
      float lancet = step(.8,h) * (1. - smoothstep(2.74,2.84,h+face*1.5));
      float brazierFalloff = smoothstep(.95, 2.35, h) * (1. - smoothstep(2.65, 3.05, h));
      diffuseColor.rgb *= 1. - .56 * lancet * (1.-smoothstep(.2,.29,face));
      totalEmissiveRadiance += vec3(.38,.12,.025) * lancet * brazierFalloff * lineMask(face,.033,.03);
    #elif defined(MARSH)
      plate = max(plate, lineMask(h-1.6,.055,.015));
      diffuseColor.rgb *= mix(vec3(.62,1.,.78), vec3(1.), wear);
      float split = lineMask(fract(a*3.) - .42 - wear*.21,.008,.01);
      diffuseColor.rgb *= 1.-split*.8*step(h,2.84);
    #else
      plate = max(plate,lineMask(h-4.112,.056,.016));
      totalEmissiveRadiance += vec3(.38,.175,.04) * plate;
      diffuseColor.rgb *= 1. - step(4.18,h)*.65;
    #endif
  #else
    float arch = 2.14 + .86 * pow(1.-abs(2.*a-1.),.58);
    float plate = max(lineMask(h-arch,.052,.03),lineMask(abs(a-.5)-.44,.019,.012));
    float recess = smoothstep(.06,.12,min(a,1.-a)) * step(.53,h) * step(h,arch);
    diffuseColor.rgb *= 1. - .77 * recess;
    #ifdef CITADEL
      totalEmissiveRadiance += vec3(.122,.06,.015)*plate;
    #endif
  #endif
  diffuseColor.rgb = mix(diffuseColor.rgb,vec3(.166,.084,.033)*(.4+.6*wear),plate);
  {
    vec2 delta = vArenaPos.xz - uFocus;
    float screenY = .8660254 * delta.y - .5 * h;
    float fade = ${CUTAWAY.max} * smoothstep(${CUTAWAY.depth},.58,delta.y) * smoothstep(.35,.72,h)
      * (1.-smoothstep(.46,${CUTAWAY.halfWidth},abs(delta.x)))
      * (1.-smoothstep(.59,${CUTAWAY.halfHeight},abs(screenY+${CUTAWAY.center})));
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
  type: 'dust' | 'cinder' | 'mist' | 'rain' | 'shaft' | 'ash' | 'sconce' | 'smoke';
}

const AIR: Record<ArenaId, Atmosphere[]> = {
  crypt: [
    { type: 'dust', texture: 'soft_glow', count: 40, mobile: 18, color: 0x8094b8, size: [.06,.14], opacity: .16, speed: .055 },
    { type: 'sconce', texture: 'fire_ember', count: 16, mobile: 8, color: 0xff9b4a, size: [.05,.11], opacity: .28, speed: .45 },
  ],
  marsh: [
    { type: 'mist', texture: 'smoke_steam', count: 28, mobile: 12, color: 0x9fd9c4, size: [1.0,1.85], opacity: .10, speed: .08 },
    { type: 'rain', texture: 'soft_glow', count: 68, mobile: 28, color: 0x74d8c8, size: [.025,.85], opacity: .20, speed: 1.65 },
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
      #elif defined(RAIN)
        stretch = uSize;
        tilt = -.14;
        y = 6. * (1.-life);
      #elif defined(SHAFT)
        stretch = uSize;
        tilt = .49;
        y = 3.;
      #endif
      #ifdef MIST
        y = .35 + life*.31;
      #endif
      // A wrapping, world-anchored field avoids dragging rain along with a blink.
      vec2 span = vec2(37.,28.);
      ground = mod(ground - uFocus + span*.5,span) - span*.5 + uFocus;
      #ifndef RAIN
        ground.x += sin(aSeed.z*24. + uTime*.62)*.26;
      #endif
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
    gl_FragColor = vec4((tint + vScatter)*sprite.rgb, softAlpha*vAlpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

interface AirBatch {
  mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  capacity: number;
  rain: boolean;
}

export class EnvironmentBuilder {
  private readonly root = new THREE.Group();
  private readonly lighting = new THREE.Group();
  private readonly effects: AirBatch[] = [];
  private readonly focus = { value: new THREE.Vector2() };
  private readonly time = { value: 0 };
  private readonly rain = { value: 0 };
  private readonly ripple = { value: 0 };
  private readonly floorBump = { value: 1 };
  private readonly heat = { value: new Float32Array(16) };
  private readonly pillarUniforms: THREE.Vector4[] = Array.from({ length: 8 }, () => new THREE.Vector4(0, 0, 1.4, 1));
  private stoneNoise?: THREE.DataTexture;
  private rainEnd = -Infinity;
  private baseKeyIntensity = 1.8;
  private readonly baseFogColor = new THREE.Color();
  private readonly stormFogColor = new THREE.Color(0x071214);
  private key?: THREE.DirectionalLight;
  private fog?: THREE.FogExp2;
  private quality: GameSettings['graphicsQuality'] = 'high';
  private reduced = false;
  private tierShadows = true;
  private tierFloorBump = true;
  private tierVfxScale = 1;
  private shadowMapSize: 512 | 1024 = 1024;
  private shadowAnchorX = NaN;
  private shadowAnchorZ = NaN;
  private shadowDirty = true;

  constructor(private readonly scene: THREE.Scene, private readonly mobile: boolean) {}

  build(layout: Layout, textures: ReadonlyMap<string, THREE.Texture>): void {
    const sprite = (suffix: string) => {
      const texture = textures.get('vfx_tex_' + suffix);
      if (!texture) throw new Error('场景粒子贴图缺失，请重试');
      return texture;
    };
    if (layout.pillars.length !== 8) throw new Error('场地石柱数据无效，请重新载入');
    const atmosphere = AIR[layout.id].map(style => ({ style, texture: sprite(style.texture) }));
    const ripple = layout.id === 'marsh' ? sprite('water_ripple') : undefined;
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
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(span, span), this.surface(layout, 'floor', ripple));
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
    const shadow = this.key.shadow;
    shadow.mapSize.set(this.shadowMapSize, this.shadowMapSize);
    Object.assign(shadow.camera, { left: -20, right: 20, bottom: -20, top: 20, near: .2, far: 54 });
    shadow.camera.updateProjectionMatrix();
    shadow.bias = -.00025;
    shadow.normalBias = .025;
    const back = new THREE.DirectionalLight(rim[0], rim[1]);
    back.position.set(rim[2], rim[3], rim[4]);
    this.lighting.add(new THREE.HemisphereLight(sky[0], sky[1], sky[2]), this.key, this.key.target, back, back.target);
    this.root.add(this.lighting);
  }

  private surface(layout: Layout, role: Surface, ripple?: THREE.Texture): THREE.MeshStandardMaterial {
    const { floor, wall } = PRESETS[layout.id];
    const ground = role === 'floor';
    const material = new THREE.MeshStandardMaterial({
      color: ground ? floor[0] : wall, metalness: ground ? floor[2] : .12,
      roughness: ground ? floor[1] : .78, envMapIntensity: .65,
    });
    const id = layout.id;
    material.customProgramCacheKey = () => 'arena-v5-' + role + '-' + id;
    material.onBeforeCompile = shader => {
      shader.defines = { ...shader.defines, [id.toUpperCase()]: 1, ['ARENA_' + role.toUpperCase()]: 1 };
      Object.assign(shader.uniforms, {
        uFocus: this.focus, uTime: this.time, uRain: this.rain, uRipple: this.ripple,
        uWater: { value: ripple }, uPillars: { value: this.pillarUniforms }, uHeatWaves: this.heat,
        uStoneNoise: { value: this.stoneNoise }, uFloorBump: this.floorBump,
      });
      shader.vertexShader = 'varying vec3 vArenaPos; varying vec2 vArenaUv;\n' +
        shader.vertexShader.replace('#include <project_vertex>', `
          #include <project_vertex>
          vec4 arenaLocal = vec4(transformed, 1.);
          #ifdef USE_INSTANCING
            arenaLocal = instanceMatrix * arenaLocal;
          #endif
          vArenaPos = (modelMatrix * arenaLocal).xyz;
          vArenaUv = uv;
        `);
      shader.fragmentShader = SURFACE_INPUTS +
        shader.fragmentShader.replace('#include <color_fragment>', ground ? FLOOR_FINISH : MASONRY_FINISH);
      if (ground) {
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <roughnessmap_fragment>', `
            #include <roughnessmap_fragment>
            roughnessFactor = clamp(roughnessFactor + .16 * (.5 - wear) - walkMask * .08 - wetness * .40, .16, 1.);
          `)
          .replace('#include <normal_fragment_maps>', `
            #include <normal_fragment_maps>
            if (uFloorBump > 0.5) {
              float heightField = (relief * .030 + grain * .006 + wear * .020 - crackLine * .018 - groove * .014 - curbLine * .014) * (1. - .82 * wetness);
              vec3 dx = dFdx(-vViewPosition), dy = dFdy(-vViewPosition);
              vec3 bx = cross(dy, normal), by = cross(normal, dx);
              float det = dot(dx, bx);
              vec3 gradient = sign(det) * (dFdx(heightField) * bx + dFdy(heightField) * by);
              normal = normalize(max(abs(det), .0000001) * normal - gradient);
            }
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
    mesh.visible = style.type !== 'rain';
    this.root.add(mesh);
    this.effects.push({ mesh, capacity, rain: style.type === 'rain' });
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
    const wantShadows = !this.mobile && this.quality !== 'low' && this.tierShadows;
    if (this.key) {
      if (this.key.castShadow !== wantShadows) {
        this.key.castShadow = wantShadows;
        if (wantShadows) this.shadowDirty = true;
      }
      if (wantShadows && this.shadowMapSize !== profile.shadowSize) {
        this.shadowMapSize = profile.shadowSize;
        this.key.shadow.mapSize.set(profile.shadowSize, profile.shadowSize);
        this.key.shadow.map?.dispose();
        this.key.shadow.map = null;
        this.shadowDirty = true;
      }
    } else {
      this.shadowMapSize = profile.shadowSize;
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
    if (this.key) {
      if (wantShadows && !this.key.castShadow) this.shadowDirty = true;
      this.key.castShadow = wantShadows;
    }
    this.floorBump.value = !this.mobile && this.quality === 'high' && this.tierFloorBump ? 1 : 0;
    const baseScale = this.reduced || this.quality === 'low' ? .3 : this.quality === 'medium' ? .65 : 1;
    const scale = Math.min(baseScale, this.tierVfxScale);
    for (const { mesh, capacity } of this.effects) {
      mesh.geometry.instanceCount = Math.max(1, Math.floor(capacity * scale));
    }
  }

  render(world: WorldSnapshot, heatWaves?: Float32Array, player: Readonly<{ x: number; z: number }> = world.player): void {
    const { tick, ambientEvent } = world;
    if (heatWaves && !this.reduced) this.heat.value.set(heatWaves);
    else this.heat.value.fill(0);
    this.focus.value.set(player.x, player.z);
    this.time.value = this.reduced ? tick / 120 : tick / 60;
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
    if (world.arena !== 'marsh') return;
    const rain = ambientEvent?.kind === 'acidRain' ? ambientEvent : null;
    const active = rain !== null && tick >= rain.startTick && tick < rain.endTick;
    if (rain) this.rainEnd = rain.endTick;
    const until = rain ? rain.startTick - tick : 1200 - tick % 1200;
    const warning = until > 0 && until <= 60;
    const ending = tick >= this.rainEnd && tick < this.rainEnd + 30;
    this.rain.value = active ? 1 : 0;
    this.ripple.value = warning || ending || (active && tick - rain.startTick < 30) ? 1 : 0;
    if (this.key && this.fog) {
      const targetIntensity = active ? this.baseKeyIntensity * 0.80 : this.baseKeyIntensity;
      this.key.intensity += (targetIntensity - this.key.intensity) * 0.08;
      this.fog.color.lerp(active ? this.stormFogColor : this.baseFogColor, 0.08);
    }
    for (const batch of this.effects) if (batch.rain) batch.mesh.visible = active;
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
    this.time.value = this.rain.value = this.ripple.value = 0;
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

function sanctuaryPedestalGeometry(): THREE.LatheGeometry {
  const profile: [number, number][] = [
    [1.82, 0.0], [1.78, 0.05], [1.62, 0.07], [1.60, 0.14], [1.50, 0.14],
    [1.24, 0.145], [1.20, 0.205], [1.14, 0.22], [0.0, 0.22],
  ];
  const geom = new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), 32);
  const pos = geom.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r > 0.3 && y > 0.04 && y < 0.215) {
      const a = Math.atan2(z, x);
      const oct = 1 - 0.025 * Math.pow(Math.abs(Math.sin(a * 4)), 1.6);
      pos.setXYZ(i, x * oct, y, z * oct);
    }
  }
  geom.computeVertexNormals();
  return geom;
}

function sanctuaryBrazierGeometry(): THREE.LatheGeometry {
  const profile: [number, number][] = [
    [0.34, 0.0], [0.33, 0.07], [0.27, 0.10], [0.24, 0.18], [0.16, 0.24],
    [0.12, 0.32], [0.10, 0.72], [0.15, 0.78], [0.18, 0.84],
    [0.36, 0.94], [0.42, 1.04], [0.40, 1.09], [0.35, 1.09],
    [0.32, 1.02], [0.24, 0.96], [0.0, 0.96],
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
  skeletons: THREE.Skeleton[];
  staffTip?: { mesh: THREE.SkinnedMesh; index: number };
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
  const clone = cloneSkeleton(lease.scene) as THREE.Group;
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
  const skeletons: THREE.Skeleton[] = [];
  let staffTip: { mesh: THREE.SkinnedMesh; index: number } | undefined;
  let tipHeight = -Infinity;

  const rootQuatInv = clone.getWorldQuaternion(new THREE.Quaternion()).invert();
  const bindQuat = new THREE.Quaternion();
  const vtx = new THREE.Vector3();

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
      mat.roughness = THREE.MathUtils.clamp(mat.roughness || roughDefault, 0.28, 1);
      mat.envMapIntensity = 0.85;
      mat.customProgramCacheKey = () => isHero ? 'ds_sanctuary_hero_v1' : 'ds_sanctuary_pet_v1';
      mat.onBeforeCompile = shader => {
        shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', `
          vec3 sView = normalize(vViewPosition);
          float sNdv = clamp(abs(dot(normal, sView)), 0.0, 1.0);
          float sRim = pow(1.0 - sNdv, 2.7);
          float sUp = 0.45 + 0.55 * clamp(normal.y, 0.0, 1.0);
          outgoingLight += ${isHero
            ? 'vec3(0.42, 0.72, 1.0) * sRim * sUp * 0.48 + vec3(0.28, 0.19, 0.09) * pow(1.0 - sNdv, 3.8) * 0.36'
            : 'vec3(0.32, 0.64, 0.92) * sRim * sUp * 0.34'};
          #include <opaque_fragment>
        `);
      };
      materials.push(mat);
      return mat;
    };
    node.material = Array.isArray(node.material) ? node.material.map(patch) : patch(node.material);
    if (!(node instanceof THREE.SkinnedMesh)) return;
    skeletons.push(node.skeleton);
    if (!isHero) return;
    const { position, skinIndex, skinWeight } = node.geometry.attributes;
    for (let i = 0; i < position.count; i++) {
      let dom = 0;
      for (let j = 1; j < 4; j++) {
        if (skinWeight.getComponent(i, j) > skinWeight.getComponent(i, dom)) dom = j;
      }
      const bName = node.skeleton.bones[skinIndex.getComponent(i, dom)].name;
      if (bName !== 'Hand_L') continue;
      node.getVertexPosition(i, vtx).applyMatrix4(node.matrixWorld);
      if (vtx.y > tipHeight) {
        tipHeight = vtx.y;
        staffTip = { mesh: node, index: i };
      }
    }
  });

  return { lease, root, body, bones, materials, skeletons, staffTip };
}

function disposeStageCharacter(ch: StageCharacter): void {
  ch.root.removeFromParent();
  for (const s of ch.skeletons) s.dispose();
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
  void main() {
    gl_FragColor = vec4(0.0);
    float r = length(vUv);
    if (r > 1.0) discard;
    float a = atan(vUv.y, vUv.x + 0.00001);
    float aa = max(0.006, fwidth(r) * 1.1);
    float outerRing = 1.0 - smoothstep(0.012, 0.012 + aa, abs(r - 0.91));
    float innerRing = 1.0 - smoothstep(0.010, 0.010 + aa, abs(r - 0.67));
    float coreRing = 1.0 - smoothstep(0.009, 0.009 + aa, abs(r - 0.34));
    float ticks = (1.0 - smoothstep(0.018, 0.018 + aa, abs(sin(a * 4.0)) * r))
                * smoothstep(0.67, 0.70, r) * (1.0 - smoothstep(0.91, 0.94, r));
    vec2 rotUv = rot2(uTime * 0.18) * vUv * 0.56 + 0.5;
    float sigil = texture2D(uRune, rotUv).a * smoothstep(0.18, 0.32, r) * (1.0 - smoothstep(0.84, 0.93, r));
    vec2 revUv = rot2(-uTime * 0.28) * vUv * 0.78 + 0.5;
    float innerSigil = texture2D(uRune, revUv).a * (1.0 - smoothstep(0.55, 0.68, r));
    float pulse = 0.84 + 0.16 * sin(uTime * 1.9 - r * 4.0);
    float wash = exp(-r * r * 3.2) * 0.24;
    float ringGlow = max(outerRing * 1.05, max(innerRing * 0.85, max(coreRing * 0.65, ticks * 0.72)));
    float glyphGlow = sigil * 0.72 + innerSigil * 0.52;
    vec3 col = mix(uAccent * 1.18, uElement * 1.38, clamp(innerSigil * 0.7 + coreRing * 0.8 + wash * 1.6, 0.0, 1.0));
    col += mix(uAccent, uElement, 0.55) * 0.55 * ringGlow;
    float alpha = clamp((ringGlow + glyphGlow + wash) * pulse * (1.0 - smoothstep(0.94, 1.0, r)), 0.0, 0.92);
    if (alpha < 0.004) discard;
    gl_FragColor = vec4(col, alpha);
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
    float alpha = across * vert * shimmer * 0.105;
    if (alpha < 0.002) discard;
    gl_FragColor = vec4(uColor * 1.15, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const SANCTUARY_EMBER_VERTEX = /* glsl */ `
  attribute vec4 aSeed;
  uniform float uTime;
  uniform float uReduced;
  varying vec2 vUv;
  varying float vAlpha;
  flat varying float vKind;
  void main() {
    float speed = aSeed.w > 0.5 ? 0.38 : 0.11;
    float t = uTime * (uReduced > 0.5 ? 0.35 : 1.0);
    float life = fract(aSeed.z + t * speed * (0.72 + 0.45 * fract(aSeed.w * 7.3)));
    vec3 center = vec3(0.0);
    float size = 0.09;
    if (aSeed.w > 0.5) {
      // Rising brazier flame & cinder sparks anchored on the two flanking braziers.
      float side = aSeed.x < 0.0 ? -1.55 : 1.55;
      float swirl = life * 3.8 + aSeed.z * 18.0;
      float spread = 0.08 + life * 0.24;
      center = vec3(side + cos(swirl) * spread, 1.06 + life * 2.25, -0.95 + sin(swirl) * spread);
      size = mix(0.11, 0.03, life) * (0.75 + 0.5 * fract(aSeed.y * 13.1));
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
    vAlpha = smoothstep(0.0, 0.16, life) * (1.0 - smoothstep(0.66, 1.0, life)) * (aSeed.w > 0.5 ? 0.82 : 0.36);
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
    vec2 stUv = rot2(uTime * 0.9) * (vUv - 0.5) + 0.5;
    vec4 star = texture2D(uStar, stUv);
    float pulse = 0.90 + 0.10 * sin(uTime * 3.4);
    float halo = pow(max(0.0, glow.a), 1.25) * (1.0 - smoothstep(0.55, 1.0, d));
    float corePin = exp(-d * d * 18.0);
    float starRays = star.a * (1.0 - smoothstep(0.35, 0.92, d)) * 0.72;
    vec3 col = uColor * (0.95 + 0.55 * halo) + uCore * (1.55 * corePin + 0.85 * starRays);
    float alpha = clamp((halo * 0.72 + corePin * 0.95 + starRays * 0.65) * pulse, 0.0, 0.96);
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
    float d = length((uv - vec2(0.5, 0.36)) * vec2(1.45, 1.12));
    float core = exp(-d * d * 7.5);
    float lick = (0.72 + 0.28 * sin(uTime * 8.2 + vPhase + uv.y * 5.0));
    vec3 col = mix(uColor * 1.25, vec3(1.0, 0.95, 0.76) * 1.75, clamp(core * 0.88 + tex.r * 0.32, 0.0, 1.0));
    float mask = max(tex.a * 0.82, core * 0.78) * (1.0 - smoothstep(0.42, 0.95, d)) * smoothstep(0.0, 0.16, uv.y);
    float alpha = clamp(mask * lick * 0.88, 0.0, 0.94);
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
  private readonly staffLight = new THREE.PointLight(0xe8a848, 3.2, 4.8, 2);
  private readonly faceFill = new THREE.PointLight(0xffe6cc, 2.8, 7.2, 1.4);
  private readonly floorMat: THREE.MeshStandardMaterial;
  private readonly wallMat: THREE.MeshStandardMaterial;
  private readonly pillarGroup = new THREE.Group();
  private readonly runeUniforms: Record<string, THREE.IUniform>;
  private readonly emberUniforms: Record<string, THREE.IUniform>;
  private readonly orbUniforms: Record<string, THREE.IUniform>;
  private readonly shaftUniforms: Record<string, THREE.IUniform>;
  private readonly flameUniforms: Record<string, THREE.IUniform>;
  private readonly coalMat: THREE.MeshBasicMaterial;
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
  private shadowFrameCounter = 0;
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
    this.key.position.set(-4.5, 9.5, 5.2);
    this.key.castShadow = !mobile;
    this.key.shadow.mapSize.set(512, 512);
    Object.assign(this.key.shadow.camera, { left: -4.5, right: 4.5, bottom: -4.5, top: 4.5, near: 0.5, far: 20 });
    this.key.shadow.camera.updateProjectionMatrix();
    this.key.shadow.bias = -0.0004;
    this.key.shadow.normalBias = 0.02;
    this.rim.position.set(5.2, 4.4, -6.2);
    this.scene.add(this.hemi, this.key, this.key.target, this.rim, this.rim.target);

    this.brazierLights = [-1.55, 1.55].map(x => {
      const l = new THREE.PointLight(SANCTUARY_MOODS.crypt.brazierColor, 5.4, 7.6, 1.8);
      l.position.set(x, 1.48, -0.95);
      this.scene.add(l);
      return l;
    });
    this.staffLight.position.set(0.45, 1.62, 0.25);
    this.faceFill.position.set(0.35, 1.32, 2.75);
    this.scene.add(this.staffLight, this.faceFill);

    // 1. Weathered Sanctum stone floor extending gracefully into arena fog.
    const floorGeom = new THREE.PlaneGeometry(34, 34);
    this.floorMat = new THREE.MeshStandardMaterial({
      color: this.curFloor, roughness: 0.72, metalness: 0.08, envMapIntensity: 0.72,
    });
    this.floorMat.customProgramCacheKey = () => 'ds_sanctuary_floor_v1';
    this.floorMat.onBeforeCompile = shader => {
      shader.vertexShader = 'varying vec3 vSancPos;\n' + shader.vertexShader.replace('#include <project_vertex>', `
        #include <project_vertex>
        vSancPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
      `);
      shader.fragmentShader = `
        varying vec3 vSancPos;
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
        float rel = smoothstep(.005, .024, seam);
        float slab = .72 + .32 * sHash(floor(tile)) + .24 * (w2 - .45);
        float vig = 1. - smoothstep(3.5, 13.5, r);
        diffuseColor.rgb *= slab * (.30 + .70 * rel) * (.22 + .78 * vig);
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
      color: 0x201c28, roughness: 0.56, metalness: 0.16, envMapIntensity: 0.85,
    });
    pedMat.customProgramCacheKey = () => 'ds_sanctuary_pedestal_v1';
    pedMat.onBeforeCompile = shader => {
      shader.vertexShader = 'varying vec3 vPedPos;\n' + shader.vertexShader.replace('#include <project_vertex>', `
        #include <project_vertex>
        vPedPos = position;
      `);
      shader.fragmentShader = 'varying vec3 vPedPos;\n' + shader.fragmentShader.replace('#include <color_fragment>', `
        float pr = length(vPedPos.xz);
        float bronzeTrim = smoothstep(.018, .0, abs(vPedPos.y - .205)) + smoothstep(.016, .0, abs(vPedPos.y - .135));
        float bevel = smoothstep(.04, .0, abs(pr - 1.15)) * smoothstep(.18, .22, vPedPos.y);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.22, .15, .07), clamp((bronzeTrim + bevel) * .72, 0., .75));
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
      color: 0x3b2c1e, roughness: 0.42, metalness: 0.68, envMapIntensity: 0.95,
    });
    const coalGeom = new THREE.PlaneGeometry(0.60, 0.60);
    this.coalMat = new THREE.MeshBasicMaterial({
      color: this.curBrazier.clone().multiplyScalar(1.55), map: glowTex,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: true,
    });
    const flameGeom = new THREE.PlaneGeometry(0.68, 0.95);
    const flamePhases = new Float32Array(4);
    flameGeom.setAttribute('aPhase', new THREE.InstancedBufferAttribute(flamePhases, 1));
    this.flameUniforms = {
      uEmber: { value: emberTex }, uTime: { value: 0 }, uColor: { value: this.curBrazier },
    };
    const flameMat = new THREE.ShaderMaterial({
      uniforms: this.flameUniforms,
      vertexShader: SANCTUARY_INSTANCED_UV_VERTEX, fragmentShader: SANCTUARY_FLAME_FRAGMENT,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending, toneMapped: true,
    });
    const flameMesh = new THREE.InstancedMesh(flameGeom, flameMat, 4);
    flameMesh.renderOrder = 10;
    flameMesh.frustumCulled = false;
    let flameIdx = 0;
    for (const [idx, x] of ([-1.55, 1.55] as const).entries()) {
      const brazier = new THREE.Mesh(brazierGeom, brazierMat);
      brazier.position.set(x, 0, -0.95);
      brazier.castShadow = !mobile;
      brazier.receiveShadow = true;
      this.scene.add(brazier);

      const coal = new THREE.Mesh(coalGeom, this.coalMat);
      coal.rotation.x = -Math.PI / 2;
      coal.position.set(x, 1.04, -0.95);
      coal.renderOrder = 4;
      this.scene.add(coal);

      for (let layer = 0; layer < 2; layer++) {
        flamePhases[flameIdx] = idx * 3.1 + layer * 1.7;
        mat4.makeRotationY((layer === 0 ? 0.22 : -0.58) + idx * 0.12).setPosition(x, 1.44, -0.95);
        flameMesh.setMatrixAt(flameIdx++, mat4);
      }
    }
    flameMesh.instanceMatrix.needsUpdate = true;
    this.scene.add(flameMesh);
    this.disposables.push(brazierGeom, brazierMat, coalGeom, this.coalMat, flameGeom, flameMat, flameMesh);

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
      uTime: { value: 0 }, uReduced: { value: 0 },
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
      uTime: { value: 0 }, uSize: { value: 0.62 },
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
    for (let i = 0; i < this.orbMoteCount; i++) moteSizes[i] = 0.13 + (i % 2) * 0.04;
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
    if (this.hero || this.heroLoading || this.disposed) return;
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
    });
  }

  private ensurePet(petAssetId: string | null | undefined): void {
    const next = petAssetId && petAssetId.trim() ? petAssetId.trim() : null;
    if (next === this.desiredPetId) return;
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
    if (this.loadedPetId === next && this.pet) return;
    void this.assets.acquireModel(next).then(lease => {
      if (this.disposed || epoch !== this.petEpoch || this.desiredPetId !== next) {
        lease.release();
        return;
      }
      if (this.pet) disposeStageCharacter(this.pet);
      const ch = buildStageCharacter(lease, 0.90, false, 0.74);
      ch.root.position.set(-1.15, 0.14, 0.22);
      ch.root.rotation.y = 0.42;
      this.scene.add(ch.root);
      this.pet = ch;
      this.loadedPetId = next;
      this.shadowDirty = true;
      this.needsRender = true;
    }, () => {
      /* Ignore transient missing pet asset without blocking preview frame. */
    });
  }

  setReducedMotion(reduced: boolean): void {
    this.reduced = reduced;
    this.emberUniforms.uReduced.value = reduced ? 1 : 0;
  }

  applyPerfTier(profile: TierProfile): void {
    const wantShadow = !this.mobile && profile.shadows;
    if (this.key.castShadow !== wantShadow) {
      this.key.castShadow = wantShadow;
      if (wantShadow) this.shadowDirty = true;
      this.needsRender = true;
    }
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
    this.clock += dt;
    const t = this.clock;

    this.ensureHero();
    this.ensurePet(opts.petAssetId);
    this.rebuildPillars(opts.arena);

    // Smooth arena mood transition (snaps cleanly on very first preview frame).
    const mood = SANCTUARY_MOODS[opts.arena] ?? SANCTUARY_MOODS.crypt;
    const blend = !this.initialized || dt <= 0 ? 1 : 1 - Math.exp(-5.0 * dt);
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
    this.coalMat.color.copy(this.curBrazier).multiplyScalar(1.55);

    // Smooth starter element tint for the glowing staff orb & altar rune core.
    const elemKey = (opts.starterElement ?? '').toLowerCase();
    const [elemHex, coreHex] = ELEMENT_PALETTE[elemKey] ?? ELEMENT_PALETTE.default;
    this.curElem.lerp(stageColorA.setHex(elemHex), blend);
    this.curCore.lerp(stageColorB.setHex(coreHex), blend);
    this.staffLight.color.copy(this.curElem);

    // Flickering warm brazier lights (calmer under reducedMotion).
    const flickAmp = this.reduced ? 0.04 : 0.16;
    for (const [i, light] of this.brazierLights.entries()) {
      const f = 1 + flickAmp * (0.6 * Math.sin(t * 6.4 + i * 2.7) + 0.4 * Math.sin(t * 11.3 + i * 4.1));
      light.color.copy(this.curBrazier);
      light.intensity = 5.4 * f;
    }

    // Update shader clocks and throttle shadow map refreshes to every 12 rendered frames.
    this.runeUniforms.uTime.value = t;
    this.emberUniforms.uTime.value = t;
    this.orbUniforms.uTime.value = t;
    this.shaftUniforms.uTime.value = t;
    this.flameUniforms.uTime.value = t;
    if (++this.shadowFrameCounter >= 12) {
      this.shadowFrameCounter = 0;
      this.shadowDirty = true;
    }

    // Warm, well-framed Gothic Sanctum altar camera (pitch 20 deg, generous full-body distance).
    const aspect = Math.max(0.35, canvasWidth / Math.max(1, canvasHeight));
    const pitch = 20 * STAGE_RAD;
    const dist = aspect < 1 ? 7.80 + (1 - aspect) * 2.4 : aspect < 1.45 ? 7.50 + (1.45 - aspect) * 1.0 : 7.35;
    const swayX = this.reduced ? 0 : Math.sin(t * 0.34) * 0.08;
    const swayY = this.reduced ? 0 : Math.cos(t * 0.27) * 0.025;
    const targetY = 0.92;
    this.camera.position.set(swayX, targetY + dist * Math.sin(pitch) + swayY, dist * Math.cos(pitch));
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
      if (this.hero.staffTip) {
        const { mesh, index } = this.hero.staffTip;
        mesh.getVertexPosition(index, stageScratchB).applyMatrix4(mesh.matrixWorld);
        stageScratchB.y += 0.04;
      } else {
        stageScratchB.set(0.45, 1.66, 0.25);
      }
      this.staffOrbMesh.visible = true;
      this.staffOrbMesh.position.copy(stageScratchB);
      this.staffLight.position.copy(stageScratchB);
      this.staffLight.intensity = 3.5 + 0.45 * Math.sin(t * 3.4);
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
    if (this.pet) {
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
