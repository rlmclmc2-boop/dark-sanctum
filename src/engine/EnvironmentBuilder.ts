import * as THREE from 'three';
import type { ArenaId, ArenaLayout, DeepReadonly, GameSettings, WorldSnapshot } from '../types/game';

const PRESETS = {
  crypt: {
    fog: [0x12131c, 0.0135], sky: [0x9fb4dc, 0x2d2326, 1.08],
    key: [0xc8d8f5, 1.95, -9, 17, 6], rim: [0x6cc4ff, 1.25, 6, 7, -10],
    torch: [0xff9648, 4.6, 7.5], floor: [0x2a2b34, 0.84, 0.04], wall: 0x3a3842,
  },
  marsh: {
    fog: [0x0f191a, 0.0145], sky: [0x8fc9bc, 0x1e2a24, 1.12],
    key: [0xb4e3d4, 1.8, -8, 17, 7], rim: [0x5dd1cc, 1.2, 7, 6, -9],
    torch: [0xffb961, 4.4, 7.2], floor: [0x212e2c, 0.44, 0.08], wall: 0x2f3c37,
  },
  foundry: {
    fog: [0x171012, 0.013], sky: [0xc4a8a0, 0x361d17, 1.02],
    key: [0xffccb3, 1.9, -9, 17, 5], rim: [0x8aaeff, 1.38, 6, 7, -10],
    torch: [0xff7a3b, 4.2, 7], floor: [0x242126, 0.62, 0.16], wall: 0x3b2c2a,
  },
  citadel: {
    fog: [0x130f1c, 0.014], sky: [0xb39cd9, 0x2a1f30, 1.22],
    key: [0xdfd4ff, 1.9, -10, 16, 5], rim: [0xe8b45a, 1.55, 9, 6, -8],
    torch: [0xffb366, 4.8, 7.5], floor: [0x2d263a, 0.62, 0.09], wall: 0x352d42,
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
  diffuseColor.rgb *= variation * (.36+.64*relief) + .18*rim;
  float wetness = 0.;
  #ifdef FOUNDRY
    float rivet = length(local - .433);
    diffuseColor.rgb *= 1. - .5 * lineMask(rivet-.023, .005, aa);
    float fissure = lineMask(seam, .005, aa) * smoothstep(.48,.74,wear);
    totalEmissiveRadiance += vec3(.1946,.0232,.00605) * .22 * fissure;
  #elif defined(CITADEL)
    float brass = lineMask(seam-.069,.003,aa) * smoothstep(.21,.66,wear);
    float studs = lineMask(length(local-.43),.024,aa);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.046,.033,.018), .64*max(brass,studs));
    float shaft = smoothstep(.91,1.,cos(ground.x*.59+ground.y*.27)) * (.5+.5*wear);
    totalEmissiveRadiance += vec3(.011,.006,.002) * shaft;
  #elif defined(MARSH)
    wetness = smoothstep(.25,.58,wear);
    float wave = sin(ground.y*11.+ground.x*2.+wear*7.+uTime*.7);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.012,.033,.029) * (1.+.14*wave), wetness*.92);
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
  // Contact darkening uses the same eight disks as the column instances.
  float clearance = 100.;
  for (int i=0; i<8; ++i) {
    clearance = min(clearance, length(vArenaPos.xz - uPillars[i].xy) - uPillars[i].z);
  }
  diffuseColor.rgb *= .38 + .62 * smoothstep(0.,.85,clearance);
  diffuseColor.rgb = min(diffuseColor.rgb, vec3(.0466));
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
    #ifdef FOUNDRY
      plate = max(plate, lineMask(h-2.95,.084,.012));
      totalEmissiveRadiance += vec3(.28,.045,.006) * channel * smoothstep(.7,1.45,h);
      totalEmissiveRadiance += vec3(.34,.048,.005) * step(3.2,h) * step(h,3.24) * (.4 + wear);
    #elif defined(CRYPT)
      float lancet = step(.8,h) * (1. - smoothstep(2.74,2.84,h+face*1.5));
      diffuseColor.rgb *= 1. - .56 * lancet * (1.-smoothstep(.2,.29,face));
      totalEmissiveRadiance += vec3(.45,.115,.024) * lancet * lineMask(face,.033,.03);
    #elif defined(MARSH)
      plate = max(plate, lineMask(h-1.6,.055,.015));
      diffuseColor.rgb *= mix(vec3(.62,1.,.78), vec3(1.), wear);
      float split = lineMask(fract(a*3.) - .42 - wear*.21,.008,.01);
      diffuseColor.rgb *= 1.-split*.8*step(h,2.84);
    #else
      plate = max(plate,lineMask(h-4.112,.056,.016));
      totalEmissiveRadiance += vec3(.38,.175,.04) * plate;
      diffuseColor.rgb *= 1. - step(4.18,h)*.75;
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
    { type: 'dust', texture: 'soft_glow', count: 90, mobile: 36, color: 0x9ec5ff, size: [.08,.18], opacity: .42, speed: .07 },
    { type: 'sconce', texture: 'fire_ember', count: 32, mobile: 16, color: 0xffaa5c, size: [.08,.18], opacity: .45, speed: .6 },
  ],
  marsh: [
    { type: 'mist', texture: 'smoke_steam', count: 38, mobile: 16, color: 0x9fd9c4, size: [1.0,1.85], opacity: .13, speed: .08 },
    { type: 'rain', texture: 'soft_glow', count: 80, mobile: 32, color: 0x74d8c8, size: [.025,.85], opacity: .24, speed: 1.65 },
  ],
  foundry: [
    { type: 'cinder', texture: 'fire_ember', count: 85, mobile: 32, color: 0xff8a3d, size: [.06,.14], opacity: .55, speed: .3 },
    { type: 'smoke', texture: 'smoke_steam', count: 16, mobile: 6, color: 0x3a2824, size: [.7,1.2], opacity: .18, speed: .11 },
  ],
  citadel: [
    { type: 'ash', texture: 'prism_star', count: 80, mobile: 32, color: 0xe8a848, size: [.07,.16], opacity: .45, speed: .09 },
    { type: 'shaft', texture: 'soft_glow', count: 6, mobile: 3, color: 0xe8a848, size: [2.5,18], opacity: .040, speed: .02 },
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
      ground += vec2(sin(9.*aSeed.z+life),cos(14.*aSeed.z-life))*.62;
      y = 3.65 + life*.85;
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
    vec4 sprite = texture2D(uSprite,vTex);
    vec3 tint = uTint;
    #ifdef ASH
      if (vShade < .45) tint = vec3(.332,.195,1.);
    #elif defined(MIST)
      tint *= mix(.38,1.,vShade);
    #endif
    gl_FragColor = vec4((tint + vScatter)*sprite.rgb, sprite.a*vAlpha);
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
    this.scene.fog = this.fog;
    this.scene.background = this.fog.color;
    this.key = new THREE.DirectionalLight(key[0], key[1]);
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
    material.customProgramCacheKey = () => 'arena-v2-' + role + '-' + id;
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
            roughnessFactor = clamp(roughnessFactor + .1*(.5-wear) + wetness*.06, .25, 1.);
          `)
          .replace('#include <normal_fragment_maps>', `
            #include <normal_fragment_maps>
            float heightField = (relief * .018 + grain*.004 + wear*.016) * (1.-.81*wetness);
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
      lights: true, transparent: true, depthWrite: false, toneMapped: smoke,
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
