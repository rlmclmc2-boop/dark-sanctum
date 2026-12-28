import * as THREE from 'three';
import type { ArenaId, ArenaLayout, DeepReadonly, GameSettings, WorldSnapshot } from '../types/game';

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
  const segments = 48;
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
    uniform vec3 uPillars[8];
    uniform vec4 uHeatWaves[4];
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
  float wear = mineral(ground * .73) * .65 + mineral(ground * 4.7) * .35;
  float grain = mineral(ground * 13.6);
  vec2 tile = ground / 2.1;
  #if defined(CRYPT) || defined(MARSH)
    tile.y *= 1.4;
    tile.x += .5 * mod(floor(tile.y), 2.);
    tile += (wear-.5) * .027;
  #elif defined(CITADEL)
    tile = mat2(.7071,.7071,-.7071,.7071) * tile;
  #endif
  vec2 local = abs(fract(tile)-.5);
  float seam = .5 - max(local.x, local.y);
  float aa = max(.004, fwidth(seam)*.65);
  float relief = smoothstep(.002, aa + .013, seam);
  float rim = lineMask(seam-.021, .0035, aa) * relief;
  float variation = .74 + .25 * stoneHash(floor(tile)) + .27 * (wear-.35) + .14 * (grain-.5);
  diffuseColor.rgb *= variation * (.28+.72*relief) + .24*rim;
  // Subtle architectural sanctuary threshold grooves around origin for subconscious spatial anchoring.
  float originDist = length(ground);
  float ringDist = min(abs(originDist - 5.8), abs(originDist - 14.5));
  float groove = lineMask(ringDist, .04, max(.012, fwidth(originDist) * .85));
  diffuseColor.rgb *= 1. - .18 * groove;
  #if defined(CRYPT) || defined(CITADEL)
    float ringBevel = lineMask(ringDist - .055, .016, max(.01, fwidth(originDist) * .85));
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.068, .048, .024), .04 * ringBevel * relief);
  #endif
  float wetness = 0.;
  #ifdef FOUNDRY
    float rivet = length(local - .433);
    diffuseColor.rgb *= 1. - .5 * lineMask(rivet-.023, .005, aa);
    float fissure = lineMask(seam, .005, aa) * smoothstep(.48,.74,wear);
    float forgePulse = .19 + .07 * sin(uTime * 1.8 + wear * 6.0);
    totalEmissiveRadiance += vec3(.1946,.0232,.00605) * forgePulse * fissure;
  #elif defined(CITADEL)
    float brass = lineMask(seam-.069,.003,aa) * smoothstep(.21,.66,wear);
    float studs = lineMask(length(local-.43),.024,aa);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.058,.042,.022), .64*max(brass,studs));
    float shaft = smoothstep(.91,1.,cos(ground.x*.59+ground.y*.27)) * (.5+.5*wear);
    totalEmissiveRadiance += vec3(.011,.006,.002) * shaft;
  #elif defined(MARSH)
    wetness = smoothstep(.25,.58,wear);
    float wave = sin(ground.y*11.+ground.x*2.+wear*7.+uTime*.7);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.014,.038,.033) * (1.+.14*wave), wetness*.92);
    if (uRipple > 0. || uRain > 0.) {
      vec2 cell = mat2(.94,.342,-.342,.94) * ground*.31;
      vec2 cellId = floor(cell);
      float birth = stoneHash(cellId);
      float phase = fract(uTime*1.25+birth);
      vec2 jitter = vec2(stoneHash(cellId+4.7),stoneHash(cellId-25.3))-.5;
      float size = (.15 + .26 * phase) * (.65+uRipple*.35);
      vec2 rippleUv = (fract(cell)-.5-jitter*.56)/size + .5;
      float ripple = texture2D(uWater,rippleUv).a * sin(phase*3.14159265);
      ripple *= smoothstep(.23,.54,stoneHash(cellId-2.1)) * smoothstep(1.,3.,distance(ground,uFocus));
      totalEmissiveRadiance += vec3(.023,.074,.062) * ripple * max(uRipple, uRain*.23);
    }
  #else
    float crack = lineMask(wear-.38,.004,.018) * smoothstep(.38,.78,grain);
    diffuseColor.rgb *= 1.-crack*.42;
  #endif
  // Contact plinth AO and baked warm/verdigris brazier pools using the eight column disks.
  float clearance = 100.;
  for (int i=0; i<8; ++i) {
    clearance = min(clearance, length(vArenaPos.xz - uPillars[i].xy) - uPillars[i].z);
  }
  diffuseColor.rgb *= .32 + .68 * smoothstep(0., .65, clearance);
  #ifdef CRYPT
    totalEmissiveRadiance += vec3(.11, .045, .012) * pow(max(0., 1. - smoothstep(0., 2.9, clearance)), 2.2) * (.65 + .35 * relief);
  #elif defined(MARSH)
    totalEmissiveRadiance += vec3(.018, .058, .050) * pow(max(0., 1. - smoothstep(0., 2.4, clearance)), 2.2) * (.65 + .35 * relief);
  #elif defined(FOUNDRY)
    totalEmissiveRadiance += vec3(.13, .028, .007) * pow(max(0., 1. - smoothstep(0., 2.8, clearance)), 2.2) * (.65 + .35 * relief);
  #elif defined(CITADEL)
    totalEmissiveRadiance += vec3(.088, .052, .016) * pow(max(0., 1. - smoothstep(0., 2.7, clearance)), 2.2) * (.65 + .35 * relief);
  #endif
  // Gentle perimeter wall AO darkening within 3.5m of the +/-50m boundary.
  float wallClear = 50. - max(abs(vArenaPos.x), abs(vArenaPos.z));
  diffuseColor.rgb *= .54 + .46 * smoothstep(0., 3.5, wallClear);
  diffuseColor.rgb = clamp(diffuseColor.rgb, vec3(.014), vec3(.125));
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
  private readonly heat = { value: new Float32Array(16) };
  private rainEnd = -Infinity;
  private baseKeyIntensity = 1.8;
  private readonly baseFogColor = new THREE.Color();
  private readonly stormFogColor = new THREE.Color(0x071214);
  private key?: THREE.DirectionalLight;
  private fog?: THREE.FogExp2;
  private quality: GameSettings['graphicsQuality'] = 'high';
  private reduced = false;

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
    this.lighting.position.set(layout.spawn.x, 0, layout.spawn.z);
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
    shadow.mapSize.set(1024, 1024);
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
    const pillars = layout.pillars.map(p => new THREE.Vector3(p.x, p.z, p.radius));
    const id = layout.id;
    material.customProgramCacheKey = () => 'arena-v3-' + role + '-' + id;
    material.onBeforeCompile = shader => {
      shader.defines = { ...shader.defines, [id.toUpperCase()]: 1, ['ARENA_' + role.toUpperCase()]: 1 };
      Object.assign(shader.uniforms, {
        uFocus: this.focus, uTime: this.time, uRain: this.rain, uRipple: this.ripple,
        uWater: { value: ripple }, uPillars: { value: pillars }, uHeatWaves: this.heat,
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
            roughnessFactor = clamp(roughnessFactor + .1*(.5-wear) - wetness*.36, .18, 1.);
          `)
          .replace('#include <normal_fragment_maps>', `
            #include <normal_fragment_maps>
            float heightField = (relief * .026 + grain*.005 + wear*.018) * (1.-.82*wetness);
            vec3 dx = dFdx(-vViewPosition), dy = dFdy(-vViewPosition);
            vec3 bx = cross(dy,normal), by = cross(normal,dx);
            float det = dot(dx,bx);
            vec3 gradient = sign(det)*(dFdx(heightField)*bx + dFdy(heightField)*by);
            normal = normalize(max(abs(det),.0000001)*normal - gradient);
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

  private updateBudget(): void {
    if (this.key) this.key.castShadow = !this.mobile && this.quality === 'high';
    const scale = this.reduced || this.quality === 'low' ? .3 : this.quality === 'medium' ? .65 : 1;
    for (const { mesh, capacity } of this.effects) {
      mesh.geometry.instanceCount = Math.max(1, Math.floor(capacity * scale));
    }
  }

  render(world: WorldSnapshot, heatWaves?: Float32Array, player: Readonly<{ x: number; z: number }> = world.player): void {
    const { tick, ambientEvent } = world;
    if (heatWaves && !this.reduced) this.heat.value.set(heatWaves);
    else this.heat.value.fill(0);
    this.focus.value.set(player.x, player.z);
    this.lighting.position.set(player.x, 0, player.z);
    this.time.value = this.reduced ? 0 : tick / 60;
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
  }
}
