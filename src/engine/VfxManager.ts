import * as THREE from 'three';
import type {
  DamageType, DeepReadonly, FloatingTextEvent, GameSettings, Rarity, RenderEntitySnapshot, RenderLootDropSnapshot,
  RenderProjectileSnapshot, RenderTelegraphSnapshot, RenderVfxEvent, WorldSnapshot,
} from '../types/game';
import { SpellLights } from './SceneManager';
import type { AssetLoader } from './AssetLoader';

export const VFX_CAPS = Object.freeze({
  fullProjectiles: 180, streaks: 60, arcs: 64, rings: 48, bursts: 256, loot: 32, telegraphs: 96, masks: 64,
  desktop: { points: 4096, smoke: 1536, billboards: 1024 },
  mobile: { points: 1600, smoke: 640, billboards: 448 },
});
export const VFX_TEXTURES = [
  'vfx_tex_fire_ember', 'vfx_tex_frost_crystal', 'vfx_tex_water_ripple', 'vfx_tex_lightning_arc',
  'vfx_tex_arcane_rune', 'vfx_tex_smoke_steam', 'vfx_tex_prism_star', 'vfx_tex_soft_glow',
] as const;
const MASKS = [
  'vfx_blossom_canopy', 'vfx_breath_cone', 'vfx_dome_shield', 'vfx_pillar_vortex',
  'vfx_shock_crown', 'vfx_slash_crescent', 'vfx_thrust_lance',
] as const;
type Mask = typeof MASKS[number];
const [CANOPY, BREATH, DOME, VORTEX, CROWN, SLASH, LANCE] = MASKS;
const FIRE = 0, ICE = 1, WATER = 2, ARC = 3, SMOKE = 5, STAR = 6, GLOW = 7;
const CYAN = 0x50c7ff, GOLD = 0xf6d783, BRONZE = 0xc69c58, FROST = 0x87e7ff, VIOLET = 0xb897ff;
const TAU = 2 * Math.PI;
const torsoBursts = new Set([
  'core_ember', 'core_icelance', 'core_tidebolt', 'vaporize', 'melt', 'melt_shatter',
  'freeze', 'shatter', 'overload', 'superconduct', 'electro_charged',
]);
const dustColors = {
  crypt: [0x514752, 0x28242e], marsh: [0x3f4b3d, 0x232c24],
  foundry: [0x51423d, 0x282220], citadel: [0x4c4058, 0x27202e],
} as const;
const clamp = (n: number) => Math.min(1, Math.max(0, n));
const fract = (n: number) => n - Math.floor(n);
// Decouple radial velocity from golden-angle spacing so particles do not form a single spiral.
const scatter = (i: number) => fract(Math.sin(i * 78.233 + 15.481) * 43758.5453);
const palette: Record<DamageType, [number, number, number]> = {
  fire: [0xff6939, 0xfff0b8, FIRE], water: [CYAN, 0xd8f6ff, WATER], ice: [0xb9f3ff, 0xffffff, ICE],
  lightning: [VIOLET, 0xf4ebff, ARC], physical: [0xf4eee4, 0xffffff, GLOW],
  arcane: [0xc96dff, GOLD, STAR], poison: [0x97d864, 0xd5ffab, GLOW], dark: [0xa566cf, VIOLET, GLOW],
};

const plasmaNoise = `
  float cellHash(vec2 p) {
    vec3 q=fract(p.xyx*vec3(.1031,.1030,.0973));
    q+=dot(q,q.yzx+33.33);
    return fract((q.x+q.y)*q.z);
  }
  float noise2(vec2 p) {
    vec2 i=floor(p),f=fract(p); f=f*f*(3.-2.*f);
    return mix(mix(cellHash(i),cellHash(i+vec2(1,0)),f.x),
               mix(cellHash(i+vec2(0,1)),cellHash(i+1.),f.x),f.y);
  }
  float fbm(vec2 p) {
    mat2 m=mat2(1.64,1.21,-1.21,1.64);
    float n=.57*noise2(p); p=m*p+13.1;
    n+=.285*noise2(p); p=m*p+7.7;
    return n+.145*noise2(p);
  }
`;

const vertexHeader = `
  attribute vec4 aP, aV, aS, aC;
  flat varying vec4 vS, vC;
  varying vec2 vUv;
  uniform float uPixels, uTime;
  mat2 turn(float t){float s=sin(t),c=cos(t);return mat2(c,s,-s,c);}
`;
const fragmentHeader = plasmaNoise + `
  flat varying vec4 vS, vC;
  varying vec2 vUv;
  uniform float uTime;
  uniform sampler2D tFire, tIce, tWater, tArc, tRune, tSmoke, tStar, tGlow;
  vec3 tint(float h){
    vec3 rgb = mod(floor(h/vec3(65536.,256.,1.)),256.)/255.;
    return sRGBTransferEOTF(vec4(rgb,1.)).rgb;
  }
  float band(float d,float w,float aa){return 1.-smoothstep(w,w+aa,abs(d));}
  mat2 turn(float t){float s=sin(t),c=cos(t);return mat2(c,s,-s,c);}
`;
const finish = `
    if(gl_FragColor.a<0.002) discard;
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

// The same four packed attributes describe transient and persistent draws.
// Points use ordinary vertex buffers. All strips and quads advance once per instance.
class Batch {
  readonly geometry = new THREE.InstancedBufferGeometry();
  readonly material: THREE.ShaderMaterial;
  readonly object: THREE.Points | THREE.Mesh;
  private readonly attrs: THREE.BufferAttribute[] = [];
  count = 0;

  constructor(parent: THREE.Object3D, readonly capacity: number, key: string,
    uniforms: Record<string, THREE.IUniform>, vertex: string, fragment: string,
    order: number, normal = false, segments = 1, points = false, overlay = false) {
    const g = this.geometry;
    if (points) {
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(capacity * 3), 3));
      g.instanceCount = 1;
    } else {
      const plane = new THREE.PlaneGeometry(1, 1, segments);
      g.setIndex(plane.index);
      g.setAttribute('position', plane.attributes.position);
      g.setAttribute('uv', plane.attributes.uv);
      g.instanceCount = 0;
    }
    for (const name of ['aP', 'aV', 'aS', 'aC']) {
      const data = new Float32Array(capacity * 4);
      const a = points ? new THREE.BufferAttribute(data, 4) : new THREE.InstancedBufferAttribute(data, 4);
      g.setAttribute(name, a.setUsage(THREE.DynamicDrawUsage));
      this.attrs.push(a);
    }
    this.material = new THREE.ShaderMaterial({
      uniforms, vertexShader: vertexHeader + vertex, fragmentShader: fragmentHeader + fragment + finish,
      blending: normal ? THREE.NormalBlending : THREE.AdditiveBlending,
      transparent: true, depthWrite: false, depthTest: !overlay, toneMapped: key === 'points_norm',
      side: THREE.DoubleSide, forceSinglePass: true,
    });
    this.material.customProgramCacheKey = () => 'ds_vfx_' + key + '_v2';
    this.object = points ? new THREE.Points(g, this.material) : new THREE.Mesh(g, this.material);
    this.object.name = this.material.customProgramCacheKey();
    this.object.frustumCulled = false;
    this.object.renderOrder = order;
    this.object.visible = false;
    parent.add(this.object);
  }

  push(x: number, y: number, z: number, w: number, vx: number, vy: number, vz: number, age: number,
    a: number, b: number, c: number, d: number, color: number, alpha: number, second = 0, mix = 0) {
    if (this.count >= this.capacity || alpha <= 0) return;
    const i = this.count++;
    this.attrs[0].setXYZW(i, x, y, z, w);
    this.attrs[1].setXYZW(i, vx, vy, vz, age);
    this.attrs[2].setXYZW(i, a, b, c, d);
    this.attrs[3].setXYZW(i, color, alpha, second, mix);
  }

  flush() {
    this.object.visible = this.count > 0;
    if (!this.count) return;
    for (const attr of this.attrs) {
      attr.clearUpdateRanges();
      attr.addUpdateRange(0, this.count * 4);
      attr.needsUpdate = true;
    }
    if (this.object instanceof THREE.Points) this.geometry.setDrawRange(0, this.count);
    else this.geometry.instanceCount = this.count;
  }

  dispose() {
    this.object.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}

// Attached glows follow the source exactly. Detached particles live in ParticleField.
const pointVertex = `
  void main(){
    vec4 eye = modelViewMatrix*vec4(aP.xyz,1.);
    gl_Position = projectionMatrix*eye;
    gl_PointSize = clamp(aP.w*uPixels*projectionMatrix[1][1]/max(.01,-eye.z),1.,192.);
    vUv = vec2(0.);
    vS = aS;
    vC = aC;
  }
`;
const velocityVertex = `
  void main(){
    vec4 eye=modelViewMatrix*vec4(aP.xyz,1.);
    vec2 v=mat3(modelViewMatrix)[0].xy*aV.x + mat3(modelViewMatrix)[1].xy*aV.y + mat3(modelViewMatrix)[2].xy*aV.z;
    vec2 dir=length(v)>.0001 ? normalize(v) : vec2(0.,1.);
    eye.xy += dir*(uv.y-.5-aS.z)*aP.w + vec2(dir.y,-dir.x)*(uv.x-.5)*aS.y;
    gl_Position=projectionMatrix*eye;
    vUv=uv; vS=vec4(aS.x,aS.w,0.,0.); vC=aC;
  }
`;
// ANGLE's D3D11 backend can warn about the return value of a sampler helper
// with early returns. Select into an initialized local in each fragment main.
const sampleSprite = `
    vec2 dx=dFdx(sampleUv), dy=dFdy(sampleUv);
    if(spriteKind<.5) tex=textureGrad(tFire,sampleUv,dx,dy);
    else if(spriteKind<1.5) tex=textureGrad(tIce,sampleUv,dx,dy);
    else if(spriteKind<2.5) tex=textureGrad(tWater,sampleUv,dx,dy);
    else if(spriteKind<3.5) tex=textureGrad(tArc,sampleUv.yx,dx.yx,dy.yx);
    else if(spriteKind<4.5) tex=textureGrad(tRune,sampleUv,dx,dy);
    else if(spriteKind<5.5) tex=textureGrad(tSmoke,sampleUv,dx,dy);
    else if(spriteKind<6.5) tex=textureGrad(tStar,sampleUv,dx,dy);
    else tex=textureGrad(tGlow,sampleUv,dx,dy);
`;
const spriteFragment = `
  void main(){
    gl_FragColor=vec4(0.);
    vec2 st=vec2(0.);
    vec4 tex=vec4(0.);
    #ifdef POINT_SPRITE
      st=vec2(gl_PointCoord.x,1.-gl_PointCoord.y);
    #else
      st=vUv;
    #endif
    vec2 uv=turn(vS.y)*(st-.5)+.5;
    vec2 sampleUv=uv;
    float spriteKind=vS.x;
    ${sampleSprite}
    vec3 color=mix(tint(vC.x),tint(vC.z),vC.w);
    float feather=1.-smoothstep(.39,.5,length(uv-.5));
    float lum=max(tex.r,max(tex.g,tex.b));
    float n=fbm(uv*4.+vec2(0.,-uTime*2.6));
    float heat=pow(max(0.,1.-length(st-.5)*2.),2.);
    float a=tex.a*(.65+.58*n)+heat*.28;
    gl_FragColor=vec4(mix(color*(.56+lum),vec3(1.,.94,.78),heat*.77),a*vC.y*feather);
`;

// Each slot uses five texels of immutable emission data. The simulation ping-pongs
// position/age and velocity/generation together, so a reused slot cannot inherit momentum.
const stepVertex = `
  void main(){gl_Position=vec4(position.xy*2.,0.,1.);}
`;
const stepFragment = `
  uniform highp sampler2D uSpawn, uPos, uVel;
  uniform int uRows;
  uniform float uStep;
  uniform bool uReset;
  layout(location=0) out vec4 nextPos;
  layout(location=1) out vec4 nextVel;
  void main(){
    nextPos=vec4(0.); nextVel=vec4(0.);
    ivec2 i=ivec2(gl_FragCoord.xy), stepRow=ivec2(0,uRows);
    vec4 seed=texelFetch(uSpawn,i,0);
    vec4 p=texelFetch(uPos,i,0), v=texelFetch(uVel,i,0);
    vec4 physics=texelFetch(uSpawn,i+2*stepRow,0);
    if(uReset || v.w!=seed.w){
      p=vec4(seed.xyz,0.);
      v=vec4(texelFetch(uSpawn,i+stepRow,0).xyz,seed.w);
    }else if(p.w<physics.w){
      float dt=uStep;
      p.w+=dt;
      float phase=p.w*4.6+seed.w*.37;
      // Curl of a travelling trigonometric potential in the ground plane.
      vec2 curl=vec2(cos(p.z*2.4-phase),-sin(p.x*2.4+phase));
      v.xz+=curl*(physics.z*dt);
      v.y-=physics.y*dt;
      v.xyz*=exp(-physics.x*dt);
      p.xyz+=v.xyz*dt;
      if(p.y<.035 && v.y<0.){
        p.y=.035+(.035-p.y)*.32;
        v.y*=-.32; v.xz*=.71;
      }
    }
    nextPos=p; nextVel=v;
  }
`;
const particleUniforms = `
  uniform highp sampler2D uSpawn,uPos,uVel;
  uniform int uRows,uOffset,uCols;
  flat varying vec4 vS,vC;
  varying vec2 vUv;
`;
const particleVertex = particleUniforms + `
  void main(){
    int slot=gl_InstanceID+uOffset;
    ivec2 i=ivec2(slot%uCols,slot/uCols),row=ivec2(0,uRows);
    vec4 p=texelFetch(uPos,i,0),physics=texelFetch(uSpawn,i+2*row,0);
    vUv=vec2(0.); vS=vec4(0.); vC=vec4(0.);
    if(p.w>=physics.w){gl_Position=vec4(2.,2.,2.,1.);return;}
    vec4 velocity=texelFetch(uVel,i,0);
    vec4 scale=texelFetch(uSpawn,i+3*row,0);
    vec4 colors=texelFetch(uSpawn,i+4*row,0);
    float t=p.w/physics.w;
    float spin=texelFetch(uSpawn,i+row,0).w+scale.z*p.w;
    float size=mix(scale.x,scale.y,t*(2.-t));
    vec4 eye=modelViewMatrix*vec4(p.xyz,1.);
    vec2 vel=(mat3(modelViewMatrix)*velocity.xyz).xy;
    float speed=length(vel);
    float stretch=(colors.w==5.?0.:min(3.6,speed*.19)*(1.-t));
    vec2 dir=stretch>.32 ? vel/max(.001,speed) : vec2(sin(spin),cos(spin));
    vec2 d=uv-.5;
    eye.xy+=size*(dir*d.y*(1.+stretch)+vec2(dir.y,-dir.x)*d.x/(1.+.47*stretch));
    gl_Position=projectionMatrix*eye;
    vUv=uv; vC=colors; vS=vec4(t,scale.w,fract(velocity.w*.618),stretch);
  }
`;
const particleFragment = `
  void main(){
    gl_FragColor=vec4(0.);
    vec4 tex=vec4(0.);
    float age=vS.x, seed=vS.z, kind=vC.w;
    bool mist=kind==5.;
    vec2 p=2.*vUv-1.;
    float n=fbm(p*1.7+vec2(seed*25.,seed*11.-uTime*(mist?.76:2.8)));
    float f=fbm(p*3.2+n*1.85+vec2(seed*42.+uTime*.65,-uTime*2.1));
    vec2 warp=(vec2(n,f)-.5)*(mist?.52:kind==1.?.055:.28);
    vec2 sampleUv=vUv+warp;
    float spriteKind=kind;
    ${sampleSprite}
    float lum=dot(tex.rgb,vec3(.299,.587,.114));
    float radius=length(p+warp*.85);
    float soft=1.-smoothstep(.38,1.,length(p));
    float plasma=clamp((1.-radius)*.88+.28*lum+.48*(n-.40),0.,1.);
    float erosion=smoothstep(.10,.48,plasma+.44*f-.60*age*age);
    float heat=clamp(plasma+.18*(1.-age)-age*.62,0.,1.);
    vec3 core=tint(vC.x),mid=tint(vC.y),edge=tint(vC.z);
    vec3 col=mix(edge,mid,smoothstep(.04,.50,heat));
    col=mix(col,core,smoothstep(.46,.92,heat));
    float body=max(tex.a*.62,.86*pow(max(0.,1.-radius),1.8));
    if(kind==1.){
      float vein=exp(-abs(p.x+.054*p.y+.045*(f-.5))*21.);
      float splinter=exp(-p.x*p.x*19.)*(1.-smoothstep(.52,.95,abs(p.y)));
      body=max(.44*tex.a,splinter*(.54+.46*f)+vein*.58);
      col=mix(col,core,.76*vein);
    }
    if(mist){
      col=mix(edge,mid,clamp(.22+.76*n+.27*f-age*.35,0.,1.));
      col=mix(col,core,.32*heat*heat);
      body=max(tex.a*.65,.52*plasma)*(.48+.68*f)*smoothstep(0.,.12,age+.03);
    }else col*=1.35+.85*heat;
    gl_FragColor=vec4(col,body*erosion*soft*vS.y*(1.-smoothstep(.30,1.,age)));
`;

function floatMap(cols: number, rows: number) {
  const floats = new Float32Array(cols * rows * 4);
  const tex = new THREE.DataTexture(floats, cols, rows, THREE.RGBAFormat, THREE.FloatType);
  tex.needsUpdate = true;
  return Object.assign(tex, { floats });
}

class ParticleField {
  private readonly cols = 128;
  private readonly rows: number;
  private readonly stride: number;
  private readonly spawn: ReturnType<typeof floatMap>;
  private readonly cpu: ReturnType<typeof floatMap>[];
  private readonly sim = new THREE.Scene();
  private readonly camera = new THREE.Camera();
  private readonly pass: THREE.Mesh<THREE.PlaneGeometry, THREE.RawShaderMaterial>;
  private readonly targets: THREE.WebGLRenderTarget[];
  private readonly draws: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>[] = [];
  private readonly cursor = [0, 0];
  private readonly capacities: number[];
  private readonly until = [0, 0];
  private readonly spawnedLife = [0, 0];
  private readonly state: Record<string, THREE.IUniform>;
  private serial = 0;
  private dirty = false;
  private first = true;
  private time = 0;
  private read = 0;

  constructor(scene: THREE.Scene, caps: typeof VFX_CAPS.desktop, uniforms: Record<string, THREE.IUniform>) {
    this.capacities = [caps.points, caps.smoke];
    this.rows = Math.ceil((caps.points + caps.smoke) / this.cols);
    this.stride = this.rows * this.cols * 4;
    this.spawn = floatMap(this.cols, this.rows * 5);
    this.cpu = [floatMap(this.cols, this.rows), floatMap(this.cols, this.rows)];
    this.targets = [0, 1].map(() => new THREE.WebGLRenderTarget(this.cols, this.rows, {
      count: 2, type: THREE.FloatType, depthBuffer: false, stencilBuffer: false,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    }));
    this.state = {
      uCols: { value: this.cols }, uRows: { value: this.rows }, uSpawn: { value: this.spawn },
      uPos: { value: this.cpu[0] }, uVel: { value: this.cpu[1] }, uStep: { value: 0 }, uReset: { value: true },
    };
    this.pass = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.RawShaderMaterial({
      uniforms: this.state, glslVersion: THREE.GLSL3,
      vertexShader: 'precision highp float; in vec3 position;\n' + stepVertex,
      fragmentShader: 'precision highp float; precision highp int;\n' + stepFragment,
      depthTest: false, depthWrite: false, blending: THREE.NoBlending,
    }));
    this.pass.frustumCulled = false;
    this.sim.add(this.pass);
    for (let k = 0; k < 2; k++) {
      const plane = new THREE.PlaneGeometry();
      const g = new THREE.InstancedBufferGeometry();
      g.setIndex(plane.index);
      g.setAttribute('position', plane.attributes.position);
      g.setAttribute('uv', plane.attributes.uv);
      g.instanceCount = 0;
      const mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
        uniforms: { ...uniforms, ...this.state, uOffset: { value: k ? caps.points : 0 } },
        vertexShader: particleVertex, fragmentShader: fragmentHeader + particleFragment + finish,
        transparent: true, depthWrite: false, toneMapped: !!k,
        blending: k ? THREE.NormalBlending : THREE.AdditiveBlending,
      }));
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.name = k ? 'ds_billowing_mist' : 'ds_incandescent_particles';
      mesh.renderOrder = k ? 19 : 29;
      scene.add(mesh);
      this.draws.push(mesh);
    }
  }

  spawnAt(x: number, y: number, z: number, vx: number, vy: number, vz: number,
    drag: number, gravity: number, curlStrength: number, life: number, sizeStart: number, sizeEnd: number,
    colorCore: number, colorMid: number, colorEdge: number, texKind: number, spin: number, spinRate: number, alpha: number) {
    const k = texKind === SMOKE ? 1 : 0;
    const index = this.cursor[k];
    this.cursor[k] = (index + 1) % this.capacities[k];
    this.spawnedLife[k] = Math.max(this.spawnedLife[k], life);
    const i = 4 * (index + (k ? this.capacities[0] : 0)), row = this.stride;
    const a = this.spawn.floats;
    this.serial = 1 + this.serial % 8388607;
    a[i] = x; a[i+1] = y; a[i+2] = z; a[i+3] = this.serial;
    a[i+row] = vx; a[i+row+1] = vy; a[i+row+2] = vz; a[i+row+3] = spin;
    a[i+2*row] = drag; a[i+2*row+1] = gravity; a[i+2*row+2] = curlStrength; a[i+2*row+3] = life;
    a[i+3*row] = sizeStart; a[i+3*row+1] = sizeEnd; a[i+3*row+2] = spinRate; a[i+3*row+3] = alpha;
    a[i+4*row] = colorCore; a[i+4*row+1] = colorMid; a[i+4*row+2] = colorEdge; a[i+4*row+3] = texKind;
    const g = this.draws[k].geometry;
    g.instanceCount = Math.max(g.instanceCount, index + 1);
    this.dirty = true;
  }

  step(dt: number, renderer?: THREE.WebGLRenderer) {
    this.time += dt;
    const active = this.draws[0].visible || this.draws[1].visible;
    if (!this.dirty && (!dt || !active)) return;
    for (let i = 0; i < 2; i++) {
      if (this.spawnedLife[i]) this.until[i] = Math.max(this.until[i], this.time + this.spawnedLife[i]);
      this.spawnedLife[i] = 0;
      const draw = this.draws[i];
      draw.visible = this.until[i] >= this.time && draw.geometry.instanceCount > 0;
      if (!draw.visible) {
        draw.geometry.instanceCount = 0;
        this.cursor[i] = 0;
      }
    }
    // Advance the last live frame too. Otherwise the next emission could revive stale slots.
    if (this.dirty) this.spawn.needsUpdate = true;
    this.dirty = false;
    if (renderer?.extensions.has('EXT_color_buffer_float')) {
      const current = this.targets[this.read], next = this.targets[1 - this.read];
      const previous = renderer.getRenderTarget();
      this.state.uStep.value = dt;
      this.state.uReset.value = this.first;
      this.state.uPos.value = current.textures[0];
      this.state.uVel.value = current.textures[1];
      try {
        renderer.setRenderTarget(next);
        renderer.render(this.sim, this.camera);
      } finally { renderer.setRenderTarget(previous); }
      this.read = 1 - this.read;
      this.state.uPos.value = next.textures[0];
      this.state.uVel.value = next.textures[1];
    } else this.advanceCpu(dt);
    this.first = false;
  }

  // Same integrator on devices that cannot attach float textures to a framebuffer.
  private advanceCpu(dt: number) {
    const a = this.spawn.floats, p = this.cpu[0].floats, v = this.cpu[1].floats, row = this.stride;
    for (let i = 0; i < row; i += 4) {
      const f = i + 2*row;
      if (this.first || v[i+3] !== a[i+3]) {
        p[i] = a[i]; p[i+1] = a[i+1]; p[i+2] = a[i+2]; p[i+3] = 0;
        v[i] = a[i+row]; v[i+1] = a[i+row+1]; v[i+2] = a[i+row+2]; v[i+3] = a[i+3];
      } else if (p[i+3] < a[f+3]) {
        p[i+3] += dt;
        const phase = p[i+3]*4.6 + a[i+3]*.37, drag = Math.exp(-a[f]*dt);
        v[i] += Math.cos(p[i+2]*2.4 - phase)*a[f+2]*dt;
        v[i+1] -= a[f+1]*dt;
        v[i+2] -= Math.sin(p[i]*2.4 + phase)*a[f+2]*dt;
        for (let c = i; c < i+3; c++) { v[c] *= drag; p[c] += v[c]*dt; }
        if (p[i+1] < .035 && v[i+1] < 0) {
          p[i+1] = .035 + (.035 - p[i+1])*.32;
          v[i+1] *= -.32; v[i] *= .71; v[i+2] *= .71;
        }
      }
    }
    this.state.uPos.value = this.cpu[0];
    this.state.uVel.value = this.cpu[1];
    for (const t of this.cpu) t.needsUpdate = true;
  }

  reset() {
    this.first = true;
    this.dirty = false;
    this.time = 0;
    this.spawn.floats.fill(0);
    this.cursor.fill(0);
    this.until.fill(0);
    this.spawnedLife.fill(0);
    for (const draw of this.draws) {
      draw.visible = false;
      draw.geometry.instanceCount = 0;
    }
  }

  releaseBindings() {
    this.reset();
    for (const target of this.targets) target.dispose();
    for (const map of [this.spawn, ...this.cpu]) map.dispose();
    this.pass.geometry.dispose();
    this.pass.material.dispose();
  }

  dispose() {
    this.releaseBindings();
    for (const draw of this.draws) {
      draw.removeFromParent();
      draw.geometry.dispose();
      draw.material.dispose();
    }
  }
}

const ribbonVertex = `
  void main(){
    float u=uv.x;
    vec4 start=modelViewMatrix*vec4(aP.xyz,1.), end=modelViewMatrix*vec4(aV.xyz,1.);
    vec2 dir=end.xy-start.xy;
    vec2 side=length(dir)>.0001?normalize(vec2(-dir.y,dir.x)):vec2(1.,0.);
    float snap=floor(uTime*18.);
    float wave=sin(u*3.141593);
    float kink=sin(u*17.3+aS.x+snap*4.1)*.52
              +sin(u*41.7-aS.x*1.7+snap*9.3)*.34
              +sin(u*89.1+aS.x*2.3-snap*13.7)*.22;
    vec4 eye=mix(start,end,u);
    eye.xy+=side*aP.w*((uv.y-.5)+wave*kink*aS.y*1.45);
    gl_Position=projectionMatrix*eye;
    vUv=uv; vC=aC; vS=aS;
  }
`;
const ribbonFragment = `
  void main(){
    gl_FragColor=vec4(0.);
    vec2 st=vUv;
    if(vS.z>0.){
      float core=exp(-pow((st.y-.5)*5.,2.));
      gl_FragColor=vec4(tint(vC.x),vC.y*core*sin(st.x*3.141593));
      #include <colorspace_fragment>
      return;
    }
    float snap=floor(uTime*18.);
    st.x+=.035*sin(6.283185*st.x)*sin(snap*3.7+vS.x);
    vec4 tex=texture2D(tArc,st);
    float dy=abs(st.y-.5);
    float core=exp(-dy*dy*220.);
    float halo=exp(-dy*dy*18.);
    vec3 col=mix(tint(vC.x)*1.35,vec3(2.2,2.0,2.6),core);
    float alpha=vC.y*max(tex.a*.9,core*1.1+halo*.55);
    gl_FragColor=vec4(col,min(1.,alpha));
`;

const trailVertex = `
  attribute vec3 a0,a1,a2,a3,a4,a5,a6,a7;
  attribute vec4 aStyle;
  flat varying vec4 vC;
  flat varying vec4 vS;
  varying vec2 vUv;
  void main(){
    vec3 path[8]=vec3[8](a0,a1,a2,a3,a4,a5,a6,a7);
    float u=uv.x*aStyle.w;
    int i=min(int(u),6), last=int(aStyle.w);
    float t=u-float(i);
    vec3 a=path[max(0,i-1)], b=path[i], c=path[min(i+1,last)], d=path[min(i+2,last)];
    // Catmull-Rom segments share endpoint tangents, including at a chain turn.
    vec3 m=(c-a)*.5,n=(d-b)*.5;
    vec3 f=3.*(c-b)-2.*m-n,g=2.*(b-c)+m+n;
    vec3 p=b+t*(m+t*(f+t*g));
    vec2 tangent=(mat3(modelViewMatrix)*(m+t*(2.*f+3.*t*g))).xy;
    vec2 side=vec2(-tangent.y,tangent.x)/max(length(tangent),.0001);
    vec4 eye=modelViewMatrix*vec4(p,1.);
    eye.xy+=side*(uv.y-.5)*aStyle.x*(1.-.86*pow(uv.x,1.35));
    gl_Position=projectionMatrix*eye;
    vUv=uv; vC=aStyle; vS=vec4(0.);
  }
`;
const trailFragment = `
  void main(){
    gl_FragColor=vec4(0.);
    float u=vUv.x,v=vUv.y*2.-1.;
    float f=fbm(vec2(u*6.5-uTime*8.0,v*2.0+uTime*.75));
    float t=fbm(vec2(14.*u-uTime*11.0+f*1.4,3.8*v+f));
    float x=abs(v+.48*(f-.5)*(0.35+u));
    float fade=pow(max(0.,1.-u),1.25);
    float flame=smoothstep(.18+.52*u,.78,f*.58+t*.42+(1.-u)*.35);
    float core=exp(-x*x*20.)*(1.-smoothstep(.0,.58,u));
    vec3 headCol=tint(vC.z)*1.50;
    vec3 midCol=tint(vC.y)*1.25;
    vec3 tailCol=tint(vC.y)*.45;
    vec3 color=mix(headCol,midCol,smoothstep(.10,.45,u));
    color=mix(color,tailCol,smoothstep(.52,.95,u));
    float body=exp(-x*x*3.4)*flame;
    float alpha=(core*.90+body*.95)*fade*(1.-smoothstep(.65,1.,abs(v)));
    gl_FragColor=vec4(color*(.95+core*.45),min(1.,alpha));
`;
type Trail = { path: Float32Array; length: number; stamp: number };
class Trails {
  private readonly tracks = new Map<string, Trail>();
  private readonly free: Trail[] = [];
  private readonly attributes: THREE.InstancedBufferAttribute[] = [];
  private readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  private readonly capacity = VFX_CAPS.fullProjectiles + VFX_CAPS.streaks + 5 * VFX_CAPS.rings;
  private stamp = 0;
  constructor(scene: THREE.Scene, uniforms: Record<string, THREE.IUniform>) {
    const plane = new THREE.PlaneGeometry(1, 1, 21);
    const g = new THREE.InstancedBufferGeometry();
    g.setIndex(plane.index);
    g.setAttribute('position', plane.attributes.position);
    g.setAttribute('uv', plane.attributes.uv);
    for (let j = 0; j < 9; j++) {
      const size = j === 8 ? 4 : 3;
      const a = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * size), size);
      this.attributes.push(a.setUsage(THREE.DynamicDrawUsage));
      g.setAttribute(j === 8 ? 'aStyle' : 'a' + j, a);
    }
    for (let i = 0; i < this.capacity; i++) this.free.push({ path: new Float32Array(24), length: 0, stamp: 0 });
    this.mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
      uniforms, vertexShader: trailVertex, fragmentShader: fragmentHeader + trailFragment + finish,
      transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true,
      toneMapped: false, blending: THREE.AdditiveBlending,
    }));
    this.mesh.name = 'ds_plasma_trails';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 25;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }
  begin() {
    this.stamp++;
    this.mesh.geometry.instanceCount = 0;
  }
  add(key: string, x: number, y: number, z: number, width: number, color: number, core: number, show: boolean,
    backX?: number, backZ?: number, maxPoints = 8, maxLen = Infinity) {
    let trail = this.tracks.get(key);
    if (!trail) {
      trail = this.free.pop();
      if (!trail) return false;
      trail.length = 0;
      this.tracks.set(key, trail);
    }
    trail.stamp = this.stamp;
    const p = trail.path;
    const dist = Math.hypot(p[0]-x,p[1]-y,p[2]-z);
    const fresh = trail.length === 0;
    const cap = Math.max(2, Math.min(8, maxPoints));
    if (fresh || dist > .0001) {
      if (dist > 3.5) trail.length = 0; // A blink must not paint a blade across the jump.
      if (trail.length === 0 && backX !== undefined && backZ !== undefined) {
        p[0] = x; p[1] = y; p[2] = z;
        p[3] = backX; p[4] = y; p[5] = backZ;
        trail.length = 2;
      } else {
        p.copyWithin(3, 0, 21);
        p[0] = x; p[1] = y; p[2] = z;
        trail.length = Math.min(cap, trail.length + 1);
      }
      if (Number.isFinite(maxLen)) {
        let accum = 0;
        for (let k = 1; k < trail.length; k++) {
          const i = k * 3, prev = (k - 1) * 3;
          const dx = p[i] - p[prev], dy = p[i + 1] - p[prev + 1], dz = p[i + 2] - p[prev + 2];
          const seg = Math.hypot(dx, dy, dz);
          if (accum + seg > maxLen && seg > .0001) {
            const take = Math.max(0, maxLen - accum) / seg;
            p[i] = p[prev] + dx * take;
            p[i + 1] = p[prev + 1] + dy * take;
            p[i + 2] = p[prev + 2] + dz * take;
            trail.length = k + 1;
            break;
          } else accum += seg;
        }
      }
    }
    if (show && trail.length > 1 && this.mesh.geometry.instanceCount < this.capacity) {
      const row = this.mesh.geometry.instanceCount++;
      for (let j = 0; j < 8; j++) {
        const i = Math.min(j, trail.length-1)*3;
        this.attributes[j].setXYZ(row, p[i], p[i+1], p[i+2]);
      }
      this.attributes[8].setXYZW(row, width, color, core, trail.length - 1);
    }
    return fresh;
  }
  finish() {
    for (const [key, trail] of this.tracks) if (trail.stamp !== this.stamp) {
      this.tracks.delete(key);
      this.free.push(trail);
    }
    const count = this.mesh.geometry.instanceCount;
    this.mesh.visible = count > 0;
    if (count) for (const a of this.attributes) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, count*a.itemSize);
      a.needsUpdate = true;
    }
  }
  reset() { this.begin(); this.finish(); }
  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}

const helixVertex = `
  void main(){
    float u=uv.x;
    float angle=aS.x+u*aS.y+uTime*aS.z;
    float r=aP.w*(1.-.47*u+.075*sin(u*11.+aS.x));
    vec3 p=aP.xyz+vec3(cos(angle)*r,u*aV.y,sin(angle)*r);
    vec4 eye=modelViewMatrix*vec4(p,1.);
    vec2 tangent=(mat3(modelViewMatrix)*vec3(-sin(angle)*aS.y*r,aV.y,cos(angle)*aS.y*r)).xy;
    eye.xy+=vec2(-tangent.y,tangent.x)/max(.001,length(tangent))*aS.w*(uv.y-.5);
    gl_Position=projectionMatrix*eye;
    vC=aC; vUv=uv; vS=aS;
  }
`;
const helixFragment = `
  void main(){
    gl_FragColor=vec4(0.);
    float d=abs(vUv.y-.5)*2.,u=vUv.x;
    float n=fbm(vec2(u*7.-uTime*2.4,vS.x));
    float fire=exp(-d*d*44.);
    vec3 c=mix(tint(vC.x),tint(vC.z),fire);
    float envelope=smoothstep(0.,.14,u)*(1.-smoothstep(.66,1.,u));
    gl_FragColor=vec4(c,(.3+.87*n)*(fire+.56*exp(-d*d*4.))*vC.y*envelope);
`;

const beamVertex = `
  void main(){
    vec2 wing=vec2(cos(aS.x),sin(aS.x))*(uv.x-.5)*aS.y;
    vec3 p=aP.xyz+vec3(wing.x,uv.y*aP.w,wing.y);
    gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);
    vUv=uv; vC=aC; vS=aS;
  }
`;
const beamFragment = `
  void main(){
    gl_FragColor=vec4(0.);
    float x=abs(vUv.x-.5), y=vUv.y;
    float glow=texture2D(tGlow,vec2(vUv.x,.5)).a;
    float rays=.85+.15*sin(37.*y-uTime*5.+x*14.);
    vec3 col=tint(vC.x);
    if(vS.z<0.){
      float cloud=fbm(vec2(vUv.x*4.+vS.x*12.,y*2.6-uTime*1.48));
      float strand=exp(-abs(x+.18*(cloud-.5))*11.);
      float veil=(.6*strand+cloud*.58)*(1.-smoothstep(.16,.5,x));
      gl_FragColor=vec4(mix(col,vec3(.69,.96,1.),strand),vC.y*veil*(1.-smoothstep(.06,1.,y)));
    }else{
    if(vS.z>3.5){
      float f=fract(uTime*.32+y*.45+x);
      vec3 prism=.55+.45*cos(6.283185*(f+vec3(.0,.67,.33)));
      col=mix(col, vS.w>.5 ? tint(16177027.) : prism, smoothstep(.02,.22,x));
    }
    gl_FragColor=vec4(mix(col,vec3(1.),.72*band(x,.01,.055)),
      vC.y*(1.-pow(y,1.6))*rays*max(glow,band(x,.023,.066)));
    }
`;

const groundVertex = `
  flat varying vec2 vWarning;
  void main(){
    vec2 local=(uv*2.-1.)*aP.w;
    if(aS.x==2. || aS.x==4.)local.y=uv.y*aV.y;
    vec2 xz=turn(-aV.x)*local+aP.xz;
    gl_Position=projectionMatrix*modelViewMatrix*vec4(xz.x,aP.y,xz.y,1.);
    vUv=local;
    vS=vec4(aS.x,aP.w,aV.z,aV.w);
    vC=vec4(aC.x,aC.y,aV.y,aS.y);
    vWarning=aS.zw;
  }
`;
const warningFragment = `
  flat varying vec2 vWarning;
  uniform float uWarningDpr;
  void main(){
    gl_FragColor=vec4(0.);
    float kind=vS.x, r=vS.y, inner=vS.z, halfAngle=vS.w, len=vC.z, progress=vC.w;
    float dist=length(vUv);
    float theta=atan(vUv.x,vUv.y+.00001);
    float sdf=dist-r, inward=r*(1.-progress);
    float arc=fract(.5-theta/6.283185);
    if(kind==1.){
      sdf=max(sdf,inner-dist);
      inward=mix(r,inner,progress);
    }else if(kind==2. || kind==4.){
      arc=clamp(vUv.y/max(.001,len),0.,1.);
      float halfWidth=kind==4. ? r*mix(.18,1.,arc) : r;
      sdf=max(abs(vUv.x)-halfWidth,max(-vUv.y,vUv.y-len));
      dist=vUv.y;
      inward=kind==4. ? len*progress : len*(1.-progress);
    }else if(kind==3.){
      sdf=max(sdf,dist*sin(min(1.570796,abs(theta)-halfAngle)));
      arc=clamp(.5+theta/max(.001,2.*halfAngle),0.,1.);
    }
    float pixel=max(.0001,length(vec2(dFdx(sdf),dFdy(sdf))));
    bool contact=vWarning.x==1.;
    bool muzzle=kind==4.;
    float urgent=vWarning.y;
    float edge=max(.042,(contact ? 2.5 : 1.75)*uWarningDpr*pixel);
    float gate=1.-smoothstep(-pixel,.0,sdf);
    float rim=1.-smoothstep(edge,edge+pixel,-sdf);
    float teeth=0.;
    if(contact){
      float tooth=1.-abs(2.*fract(arc*7.)-1.);
      float reach=edge*(1.+mix(2.4,1.15,urgent)*tooth);
      teeth=(1.-smoothstep(reach,reach+pixel,r-dist))*smoothstep(.35,.60,tooth);
    }
    float flow=fbm(vUv*1.65+vec2(.20,-.30)*uTime);
    float molten=fbm(vUv*4.3+flow*2.1+vec2(-uTime*.45,uTime*.22));
    float crack=1.-smoothstep(.008,.053,abs(molten-.48));
    float sweep=exp(-abs(dist-inward)*7.);
    float fill=smoothstep(inward-pixel,inward+pixel,dist);
    if(muzzle)fill=1.-fill;
    float alpha=mix(.08,.14,progress)+.10*fill+.22*sweep;
    if(!contact && !muzzle)alpha+=.18*crack*(.4+.6*progress);
    if(kind==2.){
      float endFade=smoothstep(0.,.10,arc)*(1.-smoothstep(.88,1.,arc));
      alpha*=endFade*(1.-smoothstep(r*.62,r,abs(vUv.x)));
    }
    vec3 red=tint(vC.x);
    vec3 interior=mix(vec3(.055,.012,.017),red*.75,clamp(.28*fill+.60*sweep+.19*crack,0.,1.));
    vec3 border=mix(red*1.35,vec3(1.15,.30,.09),.32+.55*urgent);
    float outline=max(rim,teeth*.88);
    gl_FragColor=vec4(mix(interior,border,outline),gate*mix(alpha,.78+.20*urgent,outline));
`;

const SIGIL = 4, RIPPLE = 5, HEX = 6, FRACTURE = 7, BLAST = 8, GRID = 9, PORTAL = 10, PETALS = 11, LOOT = 12;
const groundFragment = `
  float hex(vec2 p){p=abs(p);return max(p.x,dot(p,vec2(.5,.8660254)));}
  float honeycomb(vec2 p){
    vec2 cell=vec2(1.,1.7320508);
    vec2 a=mod(p,cell)-cell*.5,b=mod(p+cell*.5,cell)-cell*.5;
    return hex(dot(a,a)<dot(b,b)?a:b);
  }
  void main(){
    gl_FragColor=vec4(0.);
    float k=vS.x,r=vS.y,t=vC.w;
    vec2 p=vUv/r;
    float d=length(p),a=atan(p.x,p.y),aa=max(.003,fwidth(d));
    // Reveal only the exit perimeter through occluders. Never flatten the runes over the mage.
    gl_FragDepth = k==10. && d>.955 ? 0. : gl_FragCoord.z;
    float stroke=max(.014,aa);
    float line=band(d-(1.-stroke),stroke,aa);
    float sigil=texture2D(tRune,p*.5+.5).a;
    float flow=fbm(p*3.6+vec2(.44,-.73)*uTime);
    float light=.26*line+sigil*(.28+.54*flow)+.48*exp(-abs(d-.81)*11.)*flow;
    vec3 col=tint(vC.x);
    if(k==5.){
      vec4 water=texture2D(tWater,p*.5+.5);
      light=water.a+.5*line;
    }else if(k==6. || k==7.){
      float crack=k==7.?smoothstep(.06,.19,abs(sin(3.*a))):1.;
      light=crack*(band(hex(p)-.84,.034,aa)+.42*band(hex(p)-.68,.02,aa))+.24*sigil;
    }else if(k==8.){
      float wave=d+.079*(flow-.5)+.018*sin(a*16.+uTime*5.);
      float shock=exp(-abs(wave-.82)*23.);
      light=shock*(.82+.68*flow)+.52*exp(-abs(wave-.65)*14.)+.28*flow*(1.-d);
      col=mix(col,vec3(1.,.82,.46),.73*shock*flow);
    }else if(k==9.){
      float facet=abs(honeycomb(vUv*1.32)-.5);
      light=(.55*band(facet,.008,aa*r)+.24*exp(-16.*facet))*(.5+.7*flow)+.71*line+.13*sigil;
    }else if(k==10.){
      float charge=1.-step(t,fract(.5-a/6.283185));
      float arc=band(d-.912,.021,aa)*charge;
      float spiral=fbm(turn(d*3.8-uTime*.61)*p*4.8+vec2(uTime*.24,-uTime*.48));
      float corona=exp(-14.*abs(d-.82+.055*(spiral-.5)));
      float plasma=smoothstep(.34,.74,spiral+.14*flow)*(.34+.66*d);
      float runes=texture2D(tRune,turn(.24*uTime)*p*.5+.5).a;
      light=max(.86*line,arc)+(.57*runes+.32*corona+(.22+.12*t)*plasma)*smoothstep(.23,.72,d);
      col=mix(col,vec3(.22,.92,1.),clamp(arc+corona*.65+plasma*.36,0.,1.));
    }else if(k==11.){
      float petal=.33+.58*pow(abs(cos(a*3.)),1.5);
      light=band(d-petal,.038,aa)+.56*band(d-petal*.75,.028,aa)+.5*sigil;
      col=mix(col,vec3(1.),d*.72);
    }else if(k>=12.){
      light=band(d-.71,.048,aa);
      if(k==13.)light+=band(length((p-vec2(0.,.62))*vec2(1.9,1.))-.3,.085,aa);
      if(k==14.)light+=band(abs(p.x)-.36-.25*p.y,.075,aa)*smoothstep(.3,.53,p.y);
      if(k==15.)light+=band(sin(a*6.),.1,aa*2.)*smoothstep(.18,.55,d);
      if(k==16.)light+=band(abs(p.x)+abs(p.y)-.94,.06,aa)+.5*sigil;
    }
    gl_FragColor=vec4(col,min(light,1.)*vC.y*(1.-smoothstep(1.-aa*.55,1.,d)));
`;

const maskVertex = `
  varying vec4 vMask;
  varying vec3 vNormalEye,vEye,vLocal;
  varying vec2 vTex;
  void main(){
    vec3 p=(instanceMatrix*vec4(position,1.)).xyz;
    vec4 eye=modelViewMatrix*vec4(p,1.);
    gl_Position=projectionMatrix*eye;
    mat3 basis=mat3(instanceMatrix);
    vec3 norm=normal/max(vec3(dot(basis[0],basis[0]),dot(basis[1],basis[1]),dot(basis[2],basis[2])),vec3(.000001));
    vNormalEye=normalize(normalMatrix*basis*norm);
    vEye=-eye.xyz;
    vLocal=position;
    vTex=uv;
    // Keep the authored -Z axis and straight RGBA coverage, including the red weighting.
    float alpha=instanceMatrix[0].w;
    alpha *= color.a * (0.55 + 0.45 * color.r);
    vMask=vec4(instanceColor,alpha);
  }
`;
const maskFragment = plasmaNoise + `
  varying vec4 vMask;
  varying vec3 vNormalEye,vEye,vLocal;
  varying vec2 vTex;
  uniform float uTime;
  void main(){
    gl_FragColor=vec4(0.);
    float fresnel=pow(1.-clamp(abs(dot(normalize(vNormalEye),normalize(vEye))),0.,1.),2.2);
    vec2 uv=vTex*vec2(4.,2.7)+vLocal.xz*1.85+vLocal.y*vec2(.8,2.2);
    float tide=fbm(uv+vec2(uTime*.56,-uTime*1.74));
    float veins=fbm(uv*1.9+vec2(tide*1.5,-uTime*2.8));
    float wave=.5+.5*cos(17.*vLocal.y+5.*tide-5.2*uTime);
    float mask=clamp(.22+.72*veins+.36*wave*fresnel+.23*vMask.a,0.,1.);
    vec3 rimColor=vMask.rgb*(.89+.92*fresnel);
    vec3 coreWhiteHot=mix(vec3(1.,.96,.83),vMask.rgb,.16);
    float erosion=smoothstep(.13,.56,tide*.58+veins*.42+fresnel*.18);
    vec3 fire=mix(rimColor,coreWhiteHot,pow(mask,2.0))*(.86+fresnel*.7);
    gl_FragColor=vec4(fire,vMask.a*erosion*(.55+.38*wave+.62*fresnel));
    #include <colorspace_fragment>
  }
`;

type ModelLease = Awaited<ReturnType<AssetLoader['acquireModel']>>;
class MaskLayers {
  private readonly layers = new Map<Mask, { mesh: THREE.InstancedMesh; lease: ModelLease; local: THREE.Matrix4 }>();
  private readonly mat = new THREE.ShaderMaterial({
    vertexColors: true, vertexShader: maskVertex, fragmentShader: maskFragment,
    transparent: true, side: THREE.DoubleSide, forceSinglePass: true, depthWrite: false,
    blending: THREE.AdditiveBlending, toneMapped: false,
  });
  private readonly pose = new THREE.Object3D();
  private readonly tint = new THREE.Color();
  private disposed = false;
  private count = 0;
  envelope = 1;
  constructor(private readonly scene: THREE.Scene, time: THREE.IUniform) {
    this.mat.uniforms.uTime = time;
  }

  async load(assets: AssetLoader) {
    if (this.disposed || this.layers.size === MASKS.length) return;
    // Wait for every lease before committing the set, including on a failed download.
    const results = await Promise.allSettled(MASKS.map(id => assets.acquireModel(id)));
    try {
      if (this.disposed || this.layers.size === MASKS.length) return;
      const nodes = results.map(result => {
        if (result.status === 'rejected') throw result.reason;
        const lease = result.value;
        lease.scene.updateMatrixWorld(true);
        const meshes = lease.scene.getObjectsByProperty('isMesh', true);
        const node = meshes[0];
        if (meshes.length !== 1 || !(node instanceof THREE.Mesh)) throw new Error('特效网格数量异常');
        const rgba = node.geometry.getAttribute('color');
        if (rgba?.itemSize !== 4 || !rgba.count || rgba.count !== node.geometry.getAttribute('position')?.count)
          throw new Error('特效顶点蒙版不完整');
        let visible = false;
        for (let i = 0; i < rgba.count; i++) {
          const r = rgba.getX(i), g = rgba.getY(i), a = rgba.getW(i);
          if (!(r >= 0 && r <= 1 && g >= 0 && g <= 1 && rgba.getZ(i) === 0 && a >= 0 && a <= 1))
            throw new Error('特效蒙版通道异常');
          if (a > 0) visible = true;
        }
        if (!visible) throw new Error('特效蒙版完全透明');
        return { node, lease };
      });
      nodes.forEach(({ node, lease }, i) => {
        const id = MASKS[i];
        const mesh = new THREE.InstancedMesh(node.geometry, this.mat, VFX_CAPS.masks);
        mesh.name = id;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.setColorAt(0, this.tint);
        mesh.count = 0;
        mesh.frustumCulled = false;
        mesh.renderOrder = 22;
        this.layers.set(id, { mesh, lease, local: node.matrixWorld.clone() });
        this.scene.add(mesh);
      });
    } catch (cause) {
      for (const { mesh } of this.layers.values()) {
        mesh.removeFromParent();
        mesh.dispose();
      }
      this.layers.clear();
      throw new Error('战斗特效加载或蒙版校验失败，请重试。', { cause });
    } finally {
      for (const [i, result] of results.entries()) {
        if (result.status === 'fulfilled' && this.layers.get(MASKS[i])?.lease !== result.value) result.value.release();
      }
    }
  }

  begin() {
    this.count = 0;
    this.envelope = 1;
    for (const { mesh } of this.layers.values()) mesh.count = 0;
  }
  add(id: Mask, x: number, y: number, z: number, yaw: number, size: number, color: number, opacity: number, height = size) {
    const layer = this.layers.get(id);
    if (!layer || this.count >= VFX_CAPS.masks || opacity <= 0) return;
    this.count++;
    const { mesh, local } = layer;
    const obj = this.pose;
    obj.position.set(x, y, z);
    obj.rotation.y = yaw;
    obj.scale.set(size, height, size);
    obj.updateMatrix();
    obj.matrix.multiply(local);
    obj.matrix.elements[3] = opacity * this.envelope;
    mesh.setMatrixAt(mesh.count, obj.matrix);
    mesh.setColorAt(mesh.count++, this.tint.setHex(color));
  }
  flush() {
    for (const { mesh } of this.layers.values()) {
      mesh.visible = mesh.count > 0;
      if (!mesh.visible) continue;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.instanceColor!.needsUpdate = true;
    }
  }
  dispose() {
    this.disposed = true;
    for (const { mesh, lease } of this.layers.values()) {
      mesh.removeFromParent();
      mesh.dispose();
      lease.release();
    }
    this.layers.clear();
    this.mat.dispose();
  }
}

const tiers: Record<Rarity, [number, number, number, number, number, number, number]> = {
  // Shape, colour, height, width, radius, opacity and ascending stars per second.
  white:   [0, 0xe6e2dc, 1.35, .14, .28, .42, 0],
  green:   [1, 0x59e388, 2.10, .20, .34, .62, 4],
  blue:    [2, CYAN,     2.90, .26, .42, .76, 8],
  gold:    [3, 0xe8a848, 5.20, .42, .64, .90, 18],
  rainbow: [4, 0xc96dff, 6.40, .52, .80, .95, 26],
};
const aliases = new Map([
  ['thermal_burst', 'cataclysm_thermal_nova'], ['plasma_storm', 'cataclysm_plasma_storm'],
  ['absolute_zero', 'cataclysm_absolute_zero'], ['prismatic_annihilation', 'cataclysm_prism_annihilation'],
  ['leg_foundry', 'astral_colossus_fusion'], ['fusion', 'astral_colossus_fusion'],
  ['freeze_shatter', 'shatter'], ['break', 'boss_part_break'],
  ['boss_breath', 'breath'], ['breath_cone', 'breath'], ['cone_breath', 'breath'],
  ['boss_breath_cone', 'breath'], ['vfx_breath_cone', 'breath'],
]);
const canonical = (kind: string) => aliases.get(kind) ?? kind;

// SpellVM projects count as a decimal label, radius in metres, yaw from +X toward +Z,
// and the individual contact radius as scale. Older snapshots only sent contact radius.
function orbitParameters(e: RenderVfxEvent, time: number, elapsed: number) {
  const label = e.label?.trim() ?? '';
  const numeric = /^\d+$/.test(label);
  const encoded = numeric ? label : /\b(?:blades|count)\s*[:=]\s*(\d+)\b/i.exec(label)?.[1];
  const legacyCount = !encoded && Number.isInteger(e.radius) && e.radius >= 2 && e.radius <= 5;
  const count = Math.min(5, Math.max(2, encoded ? Number(encoded) : legacyCount ? e.radius : 2));
  const metadata = !numeric && label.length > 0;
  const distance = metadata ? Number(/\b(?:orbitRadius|radius)\s*[:=]\s*([\d.]+)/i.exec(label)?.[1]) : NaN;
  const angle = metadata ? Number(/\bphase\s*[:=]\s*([+-]?[\d.]+)/i.exec(label)?.[1]) : NaN;
  const hasOrbitRadius = !legacyCount && e.radius > 0 && (encoded || e.radius >= 2);
  const radius = Number.isFinite(distance) && distance > 0 ? distance : hasOrbitRadius ? e.radius : 2.8;
  const start = Number.isFinite(angle) ? angle : encoded || e.yaw ? e.yaw : undefined;
  const phase = start === undefined ? time * TAU * 1.4 : start + elapsed * TAU * 1.4;
  const blade = encoded ? e.scale : e.radius < 2 ? e.radius : .45;
  return { count, radius, phase, blade: blade > 0 ? blade : .45 };
}
const durations: Record<string, number> = {
  core_ember: .42, core_meteor: 1.6, core_rain: 3.5, core_icelance: .36, core_tidebolt: .38,
  core_orbitblades: 4, core_gravity: 2.35, core_frostnova: .9, core_thunderpillar: .72,
  core_chainlightning: .22, vaporize: .65, melt: .52, freeze: 2, shatter: .55, electro_charged: .24,
  overload: .5, superconduct: .55, cataclysm_thermal_nova: .99, cataclysm_plasma_storm: .94,
  cataclysm_absolute_zero: 2.64, cataclysm_prism_annihilation: .92, astral_colossus_fusion: .75,
  fusion_channel: 1, boss_part_break: .85, poise_break: .65,
};
const priority = (kind: string) => kind.startsWith('cataclysm_') || kind.includes('fusion')
  || kind.includes('break') || kind === 'portal_complete' || kind === 'breath' ? 2 : durations[kind] ? 1 : 0;
const shapes = { circle: 0, ring: 1, line: 2, cone: 3 };
type Burst = {
  event: RenderVfxEvent | null; age: number; kind: string; life: number; rank: number;
  activeKey?: string;
};
type Project = (x: number, y: number, z: number) => { visible: boolean };
const shapeOrder = (a: RenderLootDropSnapshot, b: RenderLootDropSnapshot) =>
  tiers[b.rarity ?? 'white'][0] - tiers[a.rarity ?? 'white'][0];
const defaultElement = new Map<string, DamageType>([
  ['core_ember','fire'], ['core_meteor','fire'], ['core_icelance','ice'], ['core_frostnova','ice'],
  ['core_orbitblades','ice'], ['core_tidebolt','water'], ['core_rain','water'], ['core_chainlightning','lightning'],
  ['core_thunderpillar','lightning'], ['sum_imp','fire'], ['sum_skelmage','lightning'], ['sum_turret','lightning'],
  ['sum_golem','physical'], ['core_gravity','arcane'], ['breath','fire'],
]);

/** Particle integration and draw history are client-only and never advance combat. */
export class VfxManager {
  readonly heatWaves = new Float32Array(16);
  private waveIndex = 0;
  private readonly particles: ParticleField;
  private readonly lights: SpellLights;
  private readonly trails: Trails;
  private readonly threads: Batch;
  private readonly curtain: Batch;
  private opening = false;
  private firing = false;
  private warningTiming = new Map<string, { tick: number; progress: number; duration?: number }>();
  private nextWarningTiming = new Map<string, { tick: number; progress: number; duration?: number }>();
  private worldTick = 0;
  private arena: WorldSnapshot['arena'] = 'crypt';
  private lastStaffPos: { x: number; y: number; z: number } | null = null;
  private readonly launchOrigins = new Map<string, { sx: number; sy: number; sz: number; born: number }>();
  private previousShots = new Set<string>();
  private currentShots = new Set<string>();
  private auraMotes = 0;
  private pendingStaff: { x: number; y: number; z: number; cast: number } | null = null;
  private seed = 0;
  private frameDt = 0;
  private orbitIndex = 0;
  private readonly points: Batch;
  private readonly smoke: Batch;
  private readonly velocity: Batch;
  private readonly arcs: Batch;
  private readonly rings: Batch;
  private readonly warnings: Batch;
  private readonly beams: Batch;
  private readonly batches: Batch[];
  private readonly layers: MaskLayers;
  private readonly overlay = new THREE.Scene();
  private readonly bursts: Burst[] = Array.from({ length: VFX_CAPS.bursts },
    () => ({ event: null, age: 0, kind: '', life: 0, rank: 0 }));
  private readonly selected: RenderLootDropSnapshot[] = [];
  private readonly tethers: RenderVfxEvent[] = [];
  private readonly active = new Map<string, Burst>();
  private readonly current = new Map<string, RenderVfxEvent>();
  private readonly seen = new Set<RenderVfxEvent>();
  private readonly uniforms: Record<string, THREE.IUniform> = { uTime: { value: 0 }, uPixels: { value: 1 }, uWarningDpr: { value: 1 } };
  private t = 0;
  private lastTime = -1;
  private reduced = false;
  private density = 1;
  private completed = false;

  constructor(scene: THREE.Scene, textures: ReadonlyMap<string, THREE.Texture>,
    private readonly mobile: boolean, private readonly project: Project,
    private readonly shake: (amount: number, seconds: number) => void) {
    this.density = mobile ? .4 : 1;
    const caps = mobile ? VFX_CAPS.mobile : VFX_CAPS.desktop;
    const u = this.uniforms;
    ['tFire','tIce','tWater','tArc','tRune','tSmoke','tStar','tGlow'].forEach((name, i) => {
      const texture = textures.get(VFX_TEXTURES[i]);
      if (!texture) throw new Error('粒子贴图缺失，请重新加载');
      u[name] = { value: texture };
    });
    this.layers = new MaskLayers(scene, u.uTime);
    this.particles = new ParticleField(scene, caps, u);
    this.lights = new SpellLights(scene, mobile, project);
    this.trails = new Trails(scene, u);
    this.threads = new Batch(scene, 96, 'orbit_threads', u, helixVertex, helixFragment, 24, false, 36);
    this.curtain = new Batch(scene, 48, 'exit_curtain', u, beamVertex, beamFragment, 19);
    this.points = new Batch(scene, caps.points, 'points_add', u, pointVertex, spriteFragment, 28, false, 1, true);
    this.smoke = new Batch(scene, VFX_CAPS.rings, 'points_norm', u, pointVertex, spriteFragment, 18, true, 1, true);
    this.points.material.defines.POINT_SPRITE = 1;
    this.smoke.material.defines.POINT_SPRITE = 1;
    this.velocity = new Batch(scene, caps.billboards, 'vel_quad', u, velocityVertex, spriteFragment, 27);
    this.arcs = new Batch(scene, VFX_CAPS.arcs, 'arc_ribbon', u, ribbonVertex, ribbonFragment, 30, false, 16);
    this.rings = new Batch(scene, VFX_CAPS.rings, 'ground_rune', u, groundVertex, groundFragment, 16);
    this.beams = new Batch(scene, 2 * VFX_CAPS.loot + 8, 'vert_beam', u, beamVertex, beamFragment, 20);
    this.warnings = new Batch(this.overlay, VFX_CAPS.telegraphs, 'warning', u, groundVertex, warningFragment, 100, true, 1, false, false);
    this.batches = [this.points, this.smoke, this.velocity, this.arcs, this.rings, this.beams, this.threads, this.curtain];
  }

  loadMasks(assets: AssetLoader) { return this.layers.load(assets); }
  releaseWarningBindings() {
    this.particles.releaseBindings();
    this.warnings.geometry.dispose();
    this.warnings.material.dispose();
  }
  applySettings(settings: DeepReadonly<GameSettings>) {
    if (!this.reduced && settings.reducedMotion) {
      this.particles.reset();
      this.trails.reset();
      this.lights.reset();
    }
    this.reduced = settings.reducedMotion;
    this.density = Math.min(this.mobile ? .4 : 1, settings.graphicsQuality === 'low' ? .35 :
      settings.graphicsQuality === 'medium' ? .7 : 1) * (this.reduced ? .3 : 1);
  }

  private releaseBurst(slot: Burst) {
    if (slot.event) this.seen.delete(slot.event);
    if (slot.activeKey !== undefined) this.active.delete(slot.activeKey);
    slot.activeKey = undefined;
    slot.event = null;
  }

  emit(event: RenderVfxEvent) { this.allocate(event); }

  contact(event: FloatingTextEvent) {
    if (event.kind !== 'damage' && event.kind !== 'heal' && event.kind !== 'shield') return;
    const { x, z, isKill, isCrit, damageType } = event;
    const kind = event.kind === 'damage' ? isKill ? 'unit_death' : isCrit ? 'crit' : 'impact' : event.kind;
    this.allocate({ kind, x, y: .18, z, endX: null, endZ: null, yaw: 0, radius: isKill ? 1.14 : .68,
      element: damageType, color: palette[damageType ?? 'physical'][0], scale: 1,
      duration: kind === 'heal' ? .65 : isKill ? .42 : kind === 'shield' ? .33 : .19, label: null });
  }

  private allocate(event: RenderVfxEvent, activeKey?: string) {
    if (this.seen.has(event)) return;
    const kind = canonical(event.kind);
    if (kind === 'blink') {
      this.pendingStaff = null;
      this.lastStaffPos = null;
      this.launchOrigins.clear();
    }
    const rank = priority(kind);
    let slot = this.bursts.find(b => !b.event);
    if (!slot) slot = this.bursts.find(b => b.rank < rank);
    if (!slot) return;
    this.releaseBurst(slot);
    slot.activeKey = activeKey;
    if (activeKey !== undefined) this.active.set(activeKey, slot);
    this.seen.add(event);
    slot.event = event;
    slot.kind = kind;
    slot.rank = rank;
    slot.age = -1;
    slot.life = event.duration > 0 ? event.duration : durations[kind] ?? .45;
    if (kind === 'magma_erupt') slot.life = .20;
    if (kind.startsWith('cataclysm_')) slot.life = Math.max(slot.life, durations[kind] ?? .94);
    if (!this.reduced && !this.mobile) {
      if (kind === 'boss_part_break') this.shake(.25, .25);
      if (kind === 'astral_colossus_fusion') this.shake(.16, .22);
    }
  }

  render(world: WorldSnapshot, interpolation: number, pixelHeight: number, frameDt?: number, renderer?: THREE.WebGLRenderer) {
    const now = (world.tick + clamp(interpolation)) / 60;
    const dt = Math.max(0, Math.min(.05, frameDt ?? (this.lastTime < 0 ? 0 : now - this.lastTime)));
    this.frameDt = dt;
    this.waveIndex = 0;
    this.heatWaves.fill(0);
    this.lastTime = now;
    this.t = this.reduced ? 0 : this.t + dt;
    this.uniforms.uTime.value = this.t;
    this.uniforms.uPixels.value = pixelHeight * .5;
    for (const b of this.batches) b.count = 0;
    this.layers.begin();
    this.trails.begin();
    this.orbitIndex = 0;
    this.auraMotes = 0;
    this.arena = world.arena;
    this.worldTick = world.tick;
    this.lights.begin(world.player.x, world.player.z, dt, world.arena);
    if (!this.reduced && dt > 0) this.warningEmbers(world.telegraphs);
    this.portal(world.portal);
    // Reserve the first 240 billboard slots for actual missiles, regardless of particle density.
    const shots = world.projectiles;
    this.currentShots.clear();
    for (const shot of shots) {
      this.currentShots.add(shot.uid);
      const staff = this.lastStaffPos;
      if (!this.previousShots.has(shot.uid) && shot.kind === 'player' && staff &&
          Math.hypot(shot.x - world.player.x, shot.z - world.player.z) <= 2.2) {
        this.launchOrigins.set(shot.uid, { sx: staff.x, sy: staff.y, sz: staff.z, born: now });
      }
    }
    for (const [uid, origin] of this.launchOrigins) {
      if (!this.currentShots.has(uid) || now - origin.born >= .09) this.launchOrigins.delete(uid);
    }
    [this.currentShots, this.previousShots] = [this.previousShots, this.currentShots];
    for (let i = 0; i < Math.min(shots.length, VFX_CAPS.fullProjectiles + VFX_CAPS.streaks); i++) {
      this.projectile(shots[i], i < VFX_CAPS.fullProjectiles);
    }
    this.selectLoot(world.lootDrops);
    this.current.clear();
    this.tethers.length = 0;
    // The producer supplies four (centroid -> locked unit) endpoints while channeling.
    // Never infer or replace a missing participant by proximity.
    for (const e of world.activeEffects) {
      if (e.kind === 'fusion_channel' && e.endX !== null && e.endZ !== null) this.tethers.push(e);
    }
    if (this.tethers.length === 4) this.channel(this.tethers);
    let orbit = 0;
    for (const e of world.activeEffects) {
      const kind = canonical(e.kind);
      if (kind === 'fusion_channel') continue;
      // Orbit positions and yaw are live collision samples, not persistent IDs.
      const key = kind === 'core_orbitblades' ? 'orbit:' + orbit++ :
        [kind, e.label, e.x, e.y, e.z, e.yaw, e.endX, e.endZ, e.element].join('|');
      this.current.set(key, e);
    }
    for (const [key, slot] of this.active) {
      const event = this.current.get(key);
      if (!event) this.releaseBurst(slot);
      else if (slot.event !== event) {
        if (slot.event) this.seen.delete(slot.event);
        slot.event = event;
        this.seen.add(event);
      }
    }
    for (const [key, event] of this.current) {
      if (!this.active.has(key)) this.allocate(event, key);
    }
    for (let rank = 2; rank >= 0; rank--) {
      for (const b of this.bursts) {
        if (!b.event || b.rank !== rank) continue;
        const age = b.age < 0 ? 0 : b.age + dt;
        const persistent = b.activeKey !== undefined;
        if (!persistent && age >= b.life) {
          this.releaseBurst(b);
          continue;
        }
        if (b.kind === 'core_meteor' && b.age < .5 && age >= .5 && !this.reduced && !this.mobile) this.shake(.22, .2);
        const delay = b.kind === 'core_meteor' ? .5 : b.kind === 'core_thunderpillar' ? .3 :
          b.kind.startsWith('cataclysm_') ? .14 : b.kind === 'core_gravity' && !persistent ? 1.8 : 0;
        this.firing = b.age < delay && age >= delay;
        const elapsed = age - delay;
        this.layers.envelope = this.reduced ? 1 : Math.min(clamp((elapsed+.012)/.079),
          persistent ? 1 : clamp((b.life-age)/.14));
        if (elapsed >= 0 && b.kind !== 'chest' && b.kind !== 'leg_froststep')
          this.energy(b.event, b.kind, elapsed, persistent);
        b.age = age;
        this.effect(b.event, b.kind, Math.min(age, b.life), b.life, world, persistent);
        this.layers.envelope = 1;
      }
      if (rank === 2) {
        this.aura(world.player);
        for (const actor of world.entities) this.aura(actor);
      }
    }
    this.loot();
    // Decorative wakes may exhaust the remaining particles, never the other way around.
    for (let i = 0; i < Math.min(shots.length, VFX_CAPS.fullProjectiles); i++) this.wake(shots[i]);
    if (this.pendingStaff && !this.reduced) {
      const { x, y, z, cast } = this.pendingStaff;
      this.point(x, y, z, .184 + .14 * cast, GLOW, 0xffc475, .35 + .34 * cast);
      if (cast > .1) this.lights.offer(x, y, z, 0xffb95a, 5 * cast, 3, 18);
    }
    this.pendingStaff = null;
    this.trails.finish();
    this.particles.step(dt, renderer);
    this.lights.end();
    for (const b of this.batches) b.flush();
    this.layers.flush();
  }

  /** Refill the same 96 GPU slots for every extra page, over the completed colour buffer. */
  renderWarnings(renderer: THREE.WebGLRenderer, camera: THREE.Camera, warnings: readonly RenderTelegraphSnapshot[]) {
    this.warnings.count = 0;
    this.nextWarningTiming.clear();
    if (!warnings.length) { this.warningTiming.clear(); return; }
    this.uniforms.uWarningDpr.value = renderer.getPixelRatio();
    const clear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      for (let base = 0; base < warnings.length; base += this.warnings.capacity) {
        this.warnings.count = 0;
        for (let i = base; i < Math.min(warnings.length, base + this.warnings.capacity); i++) {
          const w = warnings[i];
          const progress = clamp(w.progress);
          const previous = this.warningTiming.get(w.id);
          let duration = previous?.duration;
          if (previous && progress > previous.progress && this.worldTick > previous.tick)
            duration = (this.worldTick - previous.tick) / (progress - previous.progress);
          this.nextWarningTiming.set(w.id, { tick: this.worldTick, progress, duration });
          const contact = w.sourceKind === 'contact', muzzle = w.sourceKind === 'projectile';
          const remaining = (1 - progress) * (duration ?? (contact ? 60 : 90));
          const urgency = clamp(1 - remaining / (contact ? 12 : 18));
          const kind = muzzle ? 4 : contact ? shapes.cone : shapes[w.shape];
          const radius = muzzle ? .34 : w.radius;
          const length = muzzle ? Math.min(1.2, Math.max(.8, w.length || 1)) : w.length;
          const halfAngle = (contact && w.shape !== 'cone' ? 100 : w.angleDeg) * Math.PI / 360;
          this.warnings.push(w.x, .05, w.z, radius, w.yaw, length, w.innerRadius, halfAngle,
            kind, progress, +contact, urgency, w.color, 1);
        }
        this.warnings.flush();
        renderer.render(this.overlay, camera);
      }
    } finally { renderer.autoClear = clear; }
    [this.warningTiming, this.nextWarningTiming] = [this.nextWarningTiming, this.warningTiming];
  }

  private point(x: number, y: number, z: number, size: number, tex: number, color: number, alpha = 1) {
    const pool = tex === SMOKE ? this.smoke : this.points;
    pool.push(x, y, z, size, 0, 0, 0, 0, tex, 0, 0, 0, color, alpha);
  }
  private streak(x: number, y: number, z: number, vx: number, vy: number, vz: number,
    width: number, length: number, tex: number, color: number, alpha = 1, anchor = 0) {
    this.velocity.push(x, y, z, length, vx, vy, vz, 0, tex, width, anchor, 0, color, alpha);
  }
  private arc(x: number, y: number, z: number, ex: number, ey: number, ez: number,
    color: number, opacity = 1, width = .34, seed = 1) {
    this.arcs.push(x, y, z, width, ex, ey, ez, 0, seed * 3.67, 1, 0, 0, color, opacity, 0xffffff);
  }
  private ring(x: number, z: number, radius: number, color: number, mode = SIGIL, opacity = .7, yaw = 0, progress = 0, height = .05) {
    this.rings.push(x, height, z, Math.max(.01, radius), yaw, 0, 0, 0, mode, progress, 0, 0, color, opacity);
  }
  private beam(x: number, z: number, h: number, w: number, color: number, opacity: number, tier = 0, angle = 0) {
    for (let i = 0; i < 2; i++) {
      this.beams.push(x, .05, z, h, 0, 0, 0, 0, angle + Math.PI * (.25 + .5 * i), w * 2,
        tier, +this.reduced, color, opacity);
    }
  }

  private shotPosition(s: RenderProjectileSnapshot) {
    const origin = this.launchOrigins.get(s.uid);
    if (!origin) return s;
    const t = clamp((this.lastTime - origin.born) / .09);
    const blend = t * t * (3 - 2 * t);
    return {
      x: origin.sx + (s.x - origin.sx) * blend,
      y: origin.sy + (s.y - origin.sy) * blend,
      z: origin.sz + (s.z - origin.sz) * blend,
    };
  }

  private projectile(s: RenderProjectileSnapshot, full: boolean) {
    const [primary, core, tex] = palette[s.element ?? 'arcane'];
    const r = Math.max(.085, s.radius * s.scale), color = s.element ? primary : s.color;
    const { vx, vz } = s;
    const { x, y, z } = this.shotPosition(s);
    const launching = this.launchOrigins.has(s.uid);
    const fresh = this.trails.add(s.uid, x, y, z, r*3.2, color, core, full && !this.reduced,
      launching ? undefined : x - vx * .03, launching ? undefined : z - vz * .03, 7, 1.75);
    if (!full) {
      this.streak(x,y,z,vx,0,vz,r*1.4,r*2.6,GLOW,color,.95,.25);
      return;
    }
    this.streak(x,y,z,vx,0,vz,r*2.1,r*(tex === ICE ? 4.2 : 2.7),tex === WATER ? GLOW : tex,color,1.25,.25);
    this.point(x,y,z,r*3.8,GLOW,core,1.35);
    this.point(x,y,z,r*2.8,tex === ARC ? STAR : tex,color,1.28);
    if (this.reduced) return;
    this.lights.offer(x,Math.max(.84,y),z,color,tex === FIRE ? 9.5 : 6.2,5.0,s.kind === 'player' ? 21 : 16);
    if (fresh) {
      this.particles.spawnAt(x,y,z,vx*.12,.25,vz*.12,1,0,0,.10,.95,.20,0xffffff,core,color,GLOW,0,0,1.15);
    }
  }

  private wake(s: RenderProjectileSnapshot) {
    const [primary, core, tex] = palette[s.element ?? 'arcane'];
    const { vx, vz } = s;
    const { x, y, z } = this.shotPosition(s);
    if (tex === ICE || tex === FIRE) this.layers.add(LANCE, x, y, z, Math.atan2(-vx, -vz), tex === ICE ? .66 : .52, core, .78);
    if (this.reduced || !this.frameDt) return;
    const n = Math.floor(this.frameDt*65*this.density+scatter(++this.seed));
    for (let i = 0; i < n; i++) {
      const q = scatter(++this.seed), f = .04*q;
      const mist = q < .20 && tex === FIRE;
      const side = (scatter(this.seed+7) < .5 ? -1 : 1) * (.04 + .05*q);
      const speed = Math.hypot(vx, vz) || 1;
      const sx = -vz/speed * side, sz = vx/speed * side;
      this.particles.spawnAt(x-vx*f+sx,y,z-vz*f+sz,-vx*.08+sx*5,.55+q*1.35,-vz*.08+sz*5,
        2.8,mist ? -1.2 : 1.8,4.2,.14+q*.14,mist ? .42 : .19,mist ? .78 : .04,core,
        mist ? 0x5c3626 : primary,mist ? 0x20151c : 0x2b1224,
        mist ? SMOKE : tex === WATER ? GLOW : tex,q*TAU,3.4,mist ? .30 : .60);
    }
  }

  private portal(portal: WorldSnapshot['portal']) {
    if (!portal.active) { this.opening = this.completed = false; return; }
    const { x, z } = portal, r = portal.radius || 3.2, p = clamp(portal.progress);
    const flare = this.reduced ? 0 : clamp((p-.78)/.22);
    if (!this.opening || (p === 1 && !this.completed)) {
      this.emit({ kind: this.opening ? 'portal_complete' : 'portal_open', x, y: 0, z, yaw: 0,
        radius: r, scale: 1, color: GOLD, element: null, duration: .6, endX: null, endZ: null, label: null });
    }
    this.opening = true;
    this.completed = p === 1;
    this.lights.offer(x,2.45+.77*p,z,p > .8 ? 0xffdf91 : 0x47dfff,28+7*p+flare*10,8,100);
    // Only the ground pass draws the exact interaction rim and progress sweep.
    this.rings.push(x,.05,z,r,0,0,0,0,PORTAL,p,0,0,p ? GOLD : 0x62e6ee,.79);
    this.rings.push(x,.24,z,r*.79,this.t*.43,0,0,0,SIGIL,0,0,0,0xffb344,.51);
    this.rings.push(x,.52,z,r*.55,-this.t*.74,0,0,0,SIGIL,0,0,0,0x25bfff,.46);
    const n = this.mobile ? 18 : 36;
    for (let i = 0; i < n; i++) {
      const a = TAU*i/n + this.t*.12;
      this.curtain.push(x+Math.cos(a)*r*.92,.08,z+Math.sin(a)*r*.92,
        (2.6+2.4*p+1.7*flare)*(.72+.44*scatter(i)),0,0,0,0,a+Math.PI/2,TAU*r*1.71/n,
        -1,0,i%6 ? 0x25aeeb : GOLD,.17+.095*p);
    }
    this.helix(x,z,r*.86,3.7+1.8*p,0x2acbd9,GOLD,this.mobile ? 3 : 5,.86,.59);
    if (this.reduced || !this.frameDt) return;
    const rate = (52+p*44+flare*98)*this.density;
    const count = Math.floor(rate*this.frameDt + scatter(++this.seed));
    for (let i = 0; i < count; i++) {
      const a = TAU*scatter(++this.seed), q = scatter(this.seed+1), d = r*(.68+q*.28);
      const c = Math.cos(a), s = Math.sin(a);
      this.particles.spawnAt(x+c*d,.11,z+s*d,-s*.79-c*.52,2.4+2*q+p*1.94,c*.79-s*.52,
        .41,-.7,1.28,.72+.73*q,.21+.24*q,.052,0xfff7d9,i%3 ? CYAN : GOLD,0x3c37ac,
        q > .6 ? STAR : GLOW,a,q*3,.93);
    }
  }

  actorFx(kind: 'step' | 'soul' | 'tear' | 'staff' | 'rift' | 'star', x: number, y: number, z: number,
    color: number, dx = 0, dz = 0) {
    if (this.reduced) return;
    const q = scatter(++this.seed), a = q * TAU;
    const mist = kind === 'step', trail = kind === 'tear', pulse = kind === 'staff', rift = kind === 'rift';
    const [dust, dustEdge] = dustColors[this.arena];
    const n = mist ? 3 : rift ? 5 : 1;
    for (let i = 0; i < n; i++) {
      const angle = a + i*2.4, size = mist ? .18 : pulse ? .42 : trail ? .36 : .18 + .16*q;
      const drift = rift ? 1.8 : mist ? .78 : pulse ? .05 : .52;
      this.particles.spawnAt(x, Math.max(.055,y), z, Math.cos(angle)*drift+dx*(trail ? 2 : .19),
        mist ? .48 : pulse ? .05 : rift ? 1.7 + q : 1.0+q*1.85, Math.sin(angle)*drift+dz*(trail ? 2 : .19),
        trail ? 4 : 1.3, rift ? 4.8 : mist ? -.35 : -1, mist ? 1.1 : pulse ? 0 : 2.3,
        pulse ? .11 : trail ? .30 : mist ? .42 : .48+.30*q, size, mist ? .368 : .04,
        mist ? dust : 0xfff3d1, mist ? dust : color, mist ? dustEdge : 0x38245c, mist ? SMOKE : pulse || trail ? GLOW : STAR,
        angle, q*4-2, mist ? .16 : pulse ? .62 : .98);
    }
  }

  staffOrb(x: number, y: number, z: number, cast: number) {
    this.lastStaffPos = { x, y, z };
    if (this.reduced) { this.pendingStaff = null; return; }
    this.pendingStaff = { x, y, z, cast };
  }

  private warningEmbers(warnings: readonly RenderTelegraphSnapshot[]) {
    for (const w of warnings) {
      if (w.sourceKind === 'contact' || w.sourceKind === 'projectile') continue;
      const r = w.radius, l = w.length, cone = w.angleDeg*Math.PI/180;
      const perimeter = w.shape === 'line' ? 2*l+4*r : w.shape === 'cone' ? r*(cone+2) : TAU*(r+w.innerRadius);
      const count = Math.min(16, Math.floor(this.frameDt*this.density*perimeter*(2.8+w.progress*3.2)+scatter(++this.seed)));
      for (let i = 0; i < count; i++) {
        const f = scatter(++this.seed), q = scatter(this.seed+19);
        let a = f*TAU, d = r, x = 0, z = 0;
        if (w.shape === 'line') {
          const s = f*perimeter;
          if (s < l*2) { x = s < l ? -r : r; z = s%l; }
          else { x = (s-2*l)%(2*r)-r; z = s < 2*l+2*r ? 0 : l; }
        } else {
          if (w.shape === 'cone') {
            const s = f*(cone+2);
            a = s < cone ? s-cone/2 : s < cone+1 ? cone/2 : -cone/2;
            if (s >= cone) d *= fract(s-cone);
          } else if (w.shape === 'ring' && q < w.innerRadius/(w.innerRadius+r)) d = w.innerRadius;
          x = Math.sin(a)*d; z = Math.cos(a)*d;
        }
        const c = Math.cos(w.yaw), s = Math.sin(w.yaw);
        this.particles.spawnAt(w.x+x*c+z*s,.085,w.z+z*c-x*s,.22*Math.sin(a),1.8+q*2.6,.22*Math.cos(a),
          1.4,1.0,1.6,.34+q*.40,.22+q*.14,.03,0xffe8a8,0xff451f,0x6c0916,FIRE,a,q*3,1.15);
      }
    }
  }

  private helix(x: number, z: number, r: number, h: number, color: number, core: number,
    count: number, turns: number, opacity: number) {
    for (let i = 0; i < count; i++) {
      const sign = i%2 ? -1 : 1;
      this.threads.push(x,.08,z,r,0,h,0,0,TAU*i/count,turns*TAU*sign,sign*1.92,
        Math.min(.31,.115+r*.088),color,opacity,core);
    }
  }

  private energy(e: RenderVfxEvent, kind: string, elapsed: number, persistent: boolean) {
    if (kind === 'magma_erupt' || kind === 'fusion_consume') return;
    const { x, z } = e;
    const tri = kind.startsWith('cataclysm_'), meteor = kind === 'core_meteor', flash = kind === 'core_thunderpillar';
    const tap = kind === 'impact' || kind === 'crit' || kind === 'cast', healing = kind === 'heal';
    const arc = kind === 'core_chainlightning' || kind === 'electro_charged';
    const exit = kind === 'portal_open' || kind === 'portal_complete' || kind === 'astral_colossus_fusion';
    const color = kind === 'cataclysm_absolute_zero' || kind === 'shatter' || kind === 'freeze' ? FROST :
      kind === 'cataclysm_plasma_storm' || arc || flash ? VIOLET :
      kind === 'cataclysm_thermal_nova' || kind === 'overload' || meteor ? 0xff6326 :
      kind === 'superconduct' ? 0x63e3db : kind === 'cataclysm_prism_annihilation' ? GOLD :
      exit || kind === 'blink' || kind === 'shield' ? CYAN : healing ? 0x49ff98 :
      kind === 'cast' ? GOLD : e.color || palette[e.element ?? defaultElement.get(kind) ?? 'arcane'][0];
    const power = tri ? 82 : meteor ? 39 : exit ? 39 : flash ? 28 : tap ? 7 : 15;
    const radius = tap ? .56 : Math.min(4.5,Math.max(.62,e.radius));
    if (this.reduced) return;
    if (elapsed < .37) {
      const fade = Math.exp(-elapsed*(tri || meteor ? 7 : 13));
      if (this.waveIndex < this.heatWaves.length &&
          (meteor || kind === 'overload' || kind === 'duo_aftershock' || kind === 'cataclysm_thermal_nova')) {
        const u = elapsed/.37;
        this.heatWaves[this.waveIndex++] = x;
        this.heatWaves[this.waveIndex++] = z;
        this.heatWaves[this.waveIndex++] = radius*(1-(1-u)**3)*.86;
        this.heatWaves[this.waveIndex++] = .154*(1-u);
      }
      this.lights.offer(x,tri ? 2 : meteor ? 1.82 : 1.15,z,color,power*fade,tri || meteor ? 9 : 5.8,
        tri ? 80 : meteor ? 60 : tap ? 23 : 40);
      if (arc && e.endX !== null && e.endZ !== null)
        this.lights.offer(e.endX,.85,e.endZ,VIOLET,14*fade,5.8,36);
      const heavyAoE = tri || meteor || kind === 'overload' || kind === 'duo_aftershock'
        || kind === 'boss_part_break' || kind === 'poise_break' || kind === 'sum_golem';
      if (heavyAoE && (!persistent || elapsed < .22))
        this.ring(x,z,radius*(.15+.85*(1-(1-clamp(elapsed/.31))**3)),color,BLAST,
          .68*(1-clamp(elapsed/.32)));
    }
    if (!this.firing || kind === 'core_ember') return;
    const height = meteor ? .35 : torsoBursts.has(kind) ? Math.max(.65, e.y) : Math.max(.26, e.y);
    const hot = torsoBursts.has(kind) || arc || flash ? color : 0xfff1c0;
    this.particles.spawnAt(x,height,z,0,.14,0,0,0,0,.07+scatter(++this.seed)*.04,
      tap ? .92 : tri ? 3.5 : meteor ? 1.65 : 1.15,.18,0xffffff,hot,color,GLOW,0,0,.72);
    if (torsoBursts.has(kind) || arc || meteor || flash || kind === 'core_frostnova' || kind === 'core_gravity') return;
    const count = Math.ceil((tri || meteor ? 44 : tap ? 9 : 18)*this.density);
    for (let i = 0; i < count; i++) {
      const q = scatter(++this.seed), a = i*2.399963+q*.74;
      const speed = (tap ? 3.8 : 6.4+radius*1.7)*(.34+.66*q);
      this.particles.spawnAt(x,height,z,Math.cos(a)*speed,1.8+6.0*scatter(this.seed+2),Math.sin(a)*speed,
        2.6,15.0,2.8,.28+q*.53,.15+.18*q,.04,hot,color,0x351327,i%3 ? GLOW : STAR,a,2-4*q,1.15);
    }
    for (let i = 0; i < Math.max(1,Math.ceil(count*.18)); i++) {
      const q = scatter(++this.seed), a = i*2.4+q;
      this.particles.spawnAt(x,height,z,Math.cos(a)*1.62,.98+q,Math.sin(a)*1.62,1.6,-.85,2.6,
        tap ? .40 : .74+q*.58,.36,tap ? .86 : 1.54+radius*.38,color,0x5a4850,0x191322,SMOKE,a,q-.5,tap ? .26 : .52);
    }
  }

  private selectLoot(drops: readonly RenderLootDropSnapshot[]) {
    const selected = this.selected;
    selected.length = 0;
    for (const d of drops) {
      if (!this.project(d.x, 0, d.z).visible) continue;
      if (d.rarity || d.kind === 'equipment' || d.kind === 'module') {
        selected.push(d);
        const [tier, color, , , radius] = tiers[d.rarity ?? 'white'];
        this.point(d.x, .16, d.z, radius * 1.3, tier > 2 ? STAR : GLOW, color);
      } else this.point(d.x, .17, d.z, .32, d.kind === 'xp' ? GLOW : STAR, d.kind === 'gold' ? GOLD : CYAN, .92);
    }
    selected.sort(shapeOrder);
  }

  private loot() {
    for (let i = 0; i < Math.min(this.selected.length, VFX_CAPS.loot); i++) {
      const d = this.selected[i];
      const [tier, color, h, w, r, opacity, rate] = tiers[d.rarity ?? 'white'];
      const { x, z } = d;
      this.beam(x, z, h, w, color, opacity, tier);
      this.ring(x, z, r, color, LOOT + tier, opacity);
      for (let j = 0; j < Math.ceil(rate * this.density); j++) {
        const p = fract(scatter(j + i * 37) + this.t * .93);
        this.point(x + Math.sin(j * 2.4) * r * .47, .12 + h * p * .84, z + Math.cos(j * 2.4) * r * .47,
          .15 + tier * .062, STAR, j % 3 ? color : 0xffffff, opacity * Math.sin(Math.PI * p));
      }
    }
  }

  private aura(e: RenderEntitySnapshot) {
    const { x, z, height, radius } = e;
    const attached = e.faction === 'enemy' ? e.auras?.[0] : undefined;
    if (attached) {
      const [color, core, tex] = palette[attached];
      const size = Math.max(.25, radius * 1.14);
      this.ring(x, z, size, color, attached === 'ice' ? HEX : RIPPLE, .19, 0, 0, .046);
      if (!this.reduced && this.auraMotes < (this.mobile ? 12 : 28)) {
        const phase = fract(this.t * .85 + scatter(x + z * 3.17));
        const angle = phase * TAU;
        this.point(x + Math.cos(angle) * size * .65, .07 + phase * .37,
          z + Math.sin(angle) * size * .65, .11, tex === WATER ? GLOW : tex,
          core, .27 * Math.sin(Math.PI * phase));
        this.auraMotes++;
      }
    }
    if (e.shieldRatio > 0) {
      const size = Math.max(radius * 1.65, height * .54);
      this.layers.add(DOME, x, 0, z, this.t * .3, size, CYAN, .29, height * 1.12);
      this.helix(x,z,size,height,CYAN,0xeffaff,2,.74,.46);
    }
    if (e.freezeTint > 0) {
      this.ring(x, z, radius * 1.6, FROST, HEX, .84);
      for (let i = 0; i < 6; i++) {
        const a = i * TAU / 6 + this.t * .53;
        this.point(x + radius * Math.cos(a), height * (.3 + .12 * (i % 3)), z + radius * Math.sin(a), .34, ICE, FROST);
      }
    }
    if (e.kind === 'boss' && e.animState === 'stagger') this.ring(x, z, radius * 1.45, GOLD, FRACTURE, .88);
  }

  private channel(tethers: readonly RenderVfxEvent[]) {
    const { x, z } = tethers[0];
    this.ring(x, z, 2.2, CYAN, SIGIL, .84, this.t);
    this.helix(x,z,1.3,2.6,CYAN,GOLD,4,.84,.62);
    for (let i = 0; i < 4; i++) {
      const e = tethers[i];
      this.arc(e.endX!, e.y || .85, e.endZ!, x, .36, z, i % 2 ? CYAN : GOLD, .87, .43, i);
    }
    for (let i = 0; i < Math.ceil(64 * this.density); i++) {
      const f = fract(scatter(i) + this.t), a = i * 2.4 + f * 5, d = (1 - f) * 2.2;
      this.point(x + d * Math.cos(a), .09 + f * 1.6, z + d * Math.sin(a), .32, STAR, i % 3 ? CYAN : GOLD, .86);
    }
  }

  // Fire once when the burst crosses its release tick. Its motes outlive the effect slot.
  private spray(e: RenderVfxEvent, radius: number, count: number, texture: number, color: number,
    size = .36, secondary = color, petals = 0, height = e.y + .19) {
    if (!this.firing || this.reduced) return;
    const mist = texture === SMOKE, n = Math.ceil(count*this.density);
    for (let i = 0; i < n; i++) {
      const f = scatter(++this.seed), q = scatter(this.seed+1);
      const a = petals ? TAU*(i%petals)/petals+(f-.5)*.23 : i*2.39996+q*.44;
      const speed = radius*(.38+.72*f)*(mist ? 1.21 : 3.64);
      const s = size*(.66+.46*f);
      this.particles.spawnAt(e.x+.08*Math.cos(a),height,e.z+.08*Math.sin(a),
        Math.cos(a)*speed,mist ? .74+q*1.32 : 1.1+q*4.3,Math.sin(a)*speed,
        mist ? 1.45 : 2.76,mist ? -.7 : 12.2,mist ? 3.6 : 2.1,
        mist ? .77+.48*q : .34+.43*q,s,mist ? s*2.15 : .045,
        mist || texture === ICE || texture === WATER || texture === ARC ? secondary : 0xfff1cb,color,mist ? 0x1e1822 : secondary === color ? 0x2e143d : secondary,
        texture,a,(q-.5)*(mist ? 1.76 : 9),mist ? .33 : .83);
    }
  }

  private electricOrigin(e: RenderVfxEvent, world: WorldSnapshot) {
    return this.lastStaffPos && Math.hypot(e.x - world.player.x, e.z - world.player.z) <= 1.2
      ? this.lastStaffPos : { x: e.x, y: Math.max(.75, e.y), z: e.z };
  }

  private electricSparks(x: number, y: number, z: number, color: number, count: number) {
    if (!this.firing || this.reduced) return;
    for (let i = 0; i < Math.ceil(count * this.density); i++) {
      const q = scatter(++this.seed), a = i * 2.39996, speed = 2.2 + q * 4.8;
      this.particles.spawnAt(x, y, z, Math.cos(a) * speed, .9 + q * 3.8, Math.sin(a) * speed,
        2.5, 11, 1.2, .16 + q * .25, .16 + .1 * q, .025,
        0xe7edff, color, 0x5645a4, i % 3 ? GLOW : STAR, a, 6 - 12 * q, .82);
    }
  }

  private reactionArcs(e: RenderVfxEvent, world: WorldSnapshot, fade: number, color: number, fork = false) {
    const { x, z } = e;
    const draw = (ex: number, ez: number, i: number) => {
      if (Math.hypot(ex - x, ez - z) < .01) return;
      if (!fork) {
        const start = this.electricOrigin(e, world);
        const flicker = this.reduced ? 1 : .78 + .22 * Math.sin(this.t * 91 + i * 2);
        this.arc(start.x, start.y, start.z, ex, .85, ez, color, fade * flicker, .28, i + 1);
        if (!this.reduced) this.arc(start.x, start.y, start.z, ex, .85, ez, 0x69e4ed, fade * .61, .18, i + 23);
        this.point(ex, .85, ez, .36, STAR, 0x99efff, fade * flicker);
        this.electricSparks(ex, .85, ez, 0x69e4ed, 7);
        return;
      }
      this.arc(x, e.y || .65, z, ex, .64, ez, color, fade, .42, i + 1);
      if (!this.reduced) {
        this.arc(x, .86, z, ex, .78, ez, VIOLET, fade * .65, .24, i + 11);
      }
      this.point(ex, .64, ez, .54, STAR, color, fade);
    };
    const ids = e.targetUids;
    // Plasma describes a fan-out by UID. Its coordinate endpoint can be the center hit.
    if ((!fork || !ids?.length) && e.endX != null && e.endZ != null &&
        Math.hypot(e.endX - x, e.endZ - z) >= .01) {
      draw(e.endX, e.endZ, 0);
      return;
    }
    if (!ids?.length) return;
    const limit = fork ? 3 : 5;
    let count = 0;
    const seen = new Set<string>();
    for (const uid of ids) {
      if (seen.has(uid)) continue;
      seen.add(uid);
      const target = world.entities.find(actor => actor.uid === uid);
      if (!target || Math.hypot(target.x - x, target.z - z) < .01) continue;
      draw(target.x, target.z, count);
      if (++count >= limit) break;
    }
  }

  private tri(e: RenderVfxEvent, kind: string, age: number, life: number, world: WorldSnapshot) {
    const { x, z } = e;
    const prism = kind === 'cataclysm_prism_annihilation';
    const r = e.radius || (prism ? 3.2 : 4.5);
    if (age < .14 && !this.reduced) {
      for (let i = 0; i < 3; i++) {
        const a = TAU * i / 3, d = 1.6 * (1 - age / .14);
        this.ring(x + d * Math.cos(a), z + d * Math.sin(a), .84, GOLD, SIGIL, .97, a);
      }
      return;
    }
    const p = clamp((age - .14) / Math.max(.01, life - .14)), fade = 1 - p;
    const spread = this.reduced ? r : r * (.16 + .84 * Math.min(1, p * 3.6));
    this.point(x, .42, z, 1.35, STAR, GOLD, fade * .88);
    switch (kind) {
      case 'cataclysm_thermal_nova':
        this.ring(x, z, spread, 0xff8d4d, PETALS, fade);
        this.spray(e, r, 36, ICE, 0xffdebc, .61, 0xff8d4d, 6);
        this.spray(e, r, 42, FIRE, 0xff8d4d, .48, GOLD);
        this.spray(e, r, 14, SMOKE, 0xffdab4, 1.3);
        this.layers.add(CANOPY, x, .12, z, 0, spread, GOLD, .48 * fade);
        break;
      case 'cataclysm_plasma_storm': {
        this.ring(x, z, spread, 0x9d7aff, SIGIL, fade);
        this.reactionArcs(e, world, fade, CYAN, true);
        this.spray(e, r, 48, STAR, 0x9d7aff, .48, CYAN);
        this.layers.add(VORTEX, x, 0, z, this.t * 4, 2, CYAN, .38 * fade, 4.2);
        break;
      }
      case 'cataclysm_absolute_zero':
        this.ring(x, z, r, FROST, GRID, Math.min(.86, fade * 5));
        if (!this.firing || this.reduced) break;
        // The field forms across the disk at once. Curl lifts and breaks up its cold mist.
        for (let i = 0; i < Math.ceil(66 * this.density); i++) {
          const mist = i % 11 < 6, a = i * 2.39996, d = r * Math.sqrt((i + .5) / Math.ceil(66 * this.density));
          this.particles.spawnAt(x+Math.cos(a)*d,.14,z+Math.sin(a)*d,0,.38+scatter(i),0,1.44,-.28,
            .77,1.16+scatter(i)*1.36,mist ? .96 : .34,mist ? 1.92 : .04,0xe2ffff,
            mist ? 0x58b2cb : FROST,0x1d344e,mist ? SMOKE : ICE,a,.42,mist ? .39 : .81);
        }
        break;
      case 'cataclysm_prism_annihilation':
        this.beam(x, z, 16, .75, GOLD, fade);
        this.beam(x, z, 16, .45, 0xc96dff, fade, 0, Math.PI / 4);
        this.ring(x, z, spread, GOLD, FRACTURE, fade);
        this.spray(e, r, 46, ICE, 0xc96dff, .62, GOLD);
        this.spray(e, r, 10, STAR, 0xffffff, .94, GOLD);
        break;
    }
  }

  private effect(e: RenderVfxEvent, kind: string, age: number, life: number, world: WorldSnapshot, persistent: boolean) {
    if (kind.startsWith('cataclysm_')) { this.tri(e, kind, age, life, world); return; }
    const { x, y, z, yaw } = e;
    const airY = Math.max(.65, y);
    const flash = (1 - clamp(age / .16)) ** 2;
    const element = e.element ?? defaultElement.get(kind);
    const [primary, core, tex] = palette[element ?? 'arcane'];
    const color = element ? primary : e.color || primary;
    const p = clamp(age / life), fade = persistent ? 1 : 1 - p;
    const pulse = this.reduced ? 1 : 1 - (1 - p) ** 3;
    const r = e.radius || Math.max(.25, e.scale);
    const dir = yaw + Math.PI;
    const ex = e.endX ?? x + Math.sin(yaw) * r, ez = e.endZ ?? z + Math.cos(yaw) * r;
    switch (kind) {
      case 'cast':
      case 'impact':
      case 'unit_death':
      case 'portal_open':
        break;
      case 'magma_erupt':
        this.ring(x, z, r, 0xb83c1d, BLAST, .62 * fade);
        if (this.firing && !this.reduced) for (let i = 0; i < Math.ceil(28 * this.density); i++) {
          const q = scatter(++this.seed), a = i * 2.39996, d = r * Math.sqrt(q) * .90;
          const ember = i % 3 === 0;
          this.particles.spawnAt(x + Math.cos(a)*d, .08, z + Math.sin(a)*d,
            Math.cos(a)*q, 5 + 6*q, Math.sin(a)*q, 1.3, 5, 2, .16 + .06*q,
            ember ? .13 : .45, ember ? .03 : .84, ember ? 0xa14a28 : 0xffa042,
            ember ? 0x4d2521 : 0xc83b1d, 0x261719, ember ? GLOW : FIRE, a, 1.5, ember ? .69 : .88);
        }
        break;
      case 'fusion_consume':
        this.ring(x, z, r * (1 - .7*pulse), CYAN, FRACTURE, .66*fade);
        break;
      case 'blink':
        if (this.reduced) {
          this.ring(ex, ez, .9, CYAN, SIGIL, fade);
          break;
        }
        this.arc(x,.48,z,ex,.62,ez,CYAN,fade*fade,.24);
        this.helix(ex,ez,.52,2.1,CYAN,GOLD,3,1.25,fade);
        if (this.firing) {
          for (let i = 0; i < Math.ceil(14 * this.density); i++) {
            const q = scatter(++this.seed), a = i * 2.39996 + q * .8;
            const speed = 2.2 + q * 3.8;
            this.particles.spawnAt(x, y + .55, z,
              Math.cos(a) * speed, 1.2 + q * 2.8, Math.sin(a) * speed,
              2.6, 2.0, 2.4, .28 + q * .28, .22 + q * .16, .03,
              0xfff5d4, i % 3 ? CYAN : GOLD, 0x264892, STAR, a, 5 - 10 * q, 1.35);
          }
          for (let i = 0; i < Math.ceil(22 * this.density); i++) {
            const q = scatter(++this.seed), a = i * 2.39996 + q;
            const d = .25 + q * .65;
            this.particles.spawnAt(ex + Math.cos(a) * d, y + .18 + q * .8, ez + Math.sin(a) * d,
              -Math.sin(a) * 2.6, 1.8 + q * 3.4, Math.cos(a) * 2.6,
              1.6, -1.2, 3.2, .34 + q * .34, .26 + q * .16, .035,
              0xe8ffff, i % 4 ? CYAN : GOLD, 0x3632a6, i % 2 ? STAR : GLOW, a, 6 - 12 * q, 1.35);
          }
        }
        break;
      case 'chest':
        this.beam(x,z,1.32,.18,GOLD,.74,1);
        this.ring(x,z,.58,GOLD,LOOT+1,.67);
        break;
      case 'core_meteor':
      case 'core_thunderpillar': {
        const meteor = kind === 'core_meteor', delay = meteor ? .5 : .3;
        const radius = e.radius || (meteor ? 3.6 : 2.8);
        const q = clamp(age / delay);
        this.ring(x, z, radius, color, SIGIL, age < delay ? .73 : .54 * fade, this.t);
        if (age < delay) {
          this.ring(x, z, radius * (this.reduced ? .88 : 1 - q * .7), core, SIGIL, .47);
          if (meteor && !this.reduced && q >= .34) {
            const incoming = (q - .34) / .66, ahead = 1 - incoming ** 1.6;
            const dx = Math.cos(yaw), dz = Math.sin(yaw);
            const mx = x - dx * 7.8 * ahead, my = .35 + 13.0 * ahead, mz = z - dz * 7.8 * ahead;
            const warm = tex === FIRE ? 0xffa747 : color;
            this.streak(mx, my, mz, dx * 7.8, -13, dz * 7.8, 1.25, 4.9, tex, warm, .92, .40);
            this.point(mx, my, mz, 1.12, GLOW, core, 1.02);
            this.point(mx, my, mz, .74, tex, warm, .78);
            for (let i = 1; i <= (this.mobile ? 3 : 5); i++) {
              const f = i / 5;
              this.point(mx - dx * f * 2.7, my + f * 4.4, mz - dz * f * 2.7,
                1.1 + f * 1.2, SMOKE, tex === FIRE ? 0x503039 : 0x42364d, .68 * (1 - f * .65));
            }
            const sparks = this.frameDt > 0 ? Math.floor(this.frameDt * 105 * this.density + scatter(++this.seed)) : 0;
            for (let i = 0; i < sparks; i++) {
              const f = scatter(++this.seed);
              this.particles.spawnAt(mx - dx * f, my + f * 1.45, mz - dz * f,
                -dx * 2.8, 1.4 + f * 2.9, -dz * 2.8, 2, 5, 3.1, .22 + f * .25,
                .23 + f * .19, .04, core, warm, 0x663748, tex, f * TAU, 3, .78);
            }
          }
          break;
        }
        const hit = clamp((age - delay) / (meteor ? .65 : .42)), impact = 1 - hit;
        if (meteor) {
          const blast = tex === FIRE ? 0xe75b2c : color;
          this.ring(x, z, radius * (.21 + .79 * (1 - impact ** 3)), blast, BLAST, .84 * impact);
          this.point(x, .35, z, 1.65, GLOW, core, .86 * impact ** 5);
          this.layers.add(CROWN, x, .05, z, yaw, radius, blast, .55 * impact);
          this.spray(e, radius * .83, 31, GLOW, blast, .28, 0x9b4536, 0, .35);
          this.spray(e, radius * .62, 14, SMOKE, 0x5e3942, 1.23, 0x98654a, 0, .35);
          if (this.firing && !this.reduced) for (let i = 0; i < Math.ceil(16 * this.density); i++) {
            const f = scatter(++this.seed), a = i * 2.39996, d = radius * (.05 + f * .15);
            this.particles.spawnAt(x + Math.cos(a) * d, .35, z + Math.sin(a) * d,
              Math.cos(a) * (1.4 + f * 2.1), 2.4 + f * 3.2, Math.sin(a) * (1.4 + f * 2.1),
              2.2, -.9, 3.8, .41 + f * .33, .59 + f * .48, 1.7 + f * .54,
              tex === FIRE ? 0xffb052 : core, blast, tex === FIRE ? 0x69293c : 0x263553,
              tex === WATER ? GLOW : tex, a, 3 - 6 * f, .79);
          }
        } else {
          this.point(x, .72, z, 1.20, STAR, core, .83 * impact ** 3);
          for (let i = 0; i < (this.reduced ? 1 : 3); i++) {
            const a = i * TAU / 3;
            this.arc(x + Math.cos(a) * .65, 10.5 + i * .75, z + Math.sin(a) * .65,
              x + Math.cos(a) * .23, .22, z + Math.sin(a) * .23, i ? color : core,
              impact * (i ? .62 : .92), i ? .49 : .72, i + 2);
          }
          if (!this.reduced) for (let i = 0; i < (this.mobile ? 4 : 7); i++) {
            const a = i * TAU / 7 + yaw;
            this.arc(x, .22, z, x + Math.cos(a) * radius * .88, .15,
              z + Math.sin(a) * radius * .88, color, impact * .64, .23, i + 11);
          }
          this.layers.add(VORTEX, x, .05, z, this.t * 6, radius * .78, color, .51 * impact, 7.2);
          this.electricSparks(x, .34, z, tex === ARC ? 0x8eb6ff : color, 34);
        }
        break;
      }
      case 'core_rain': {
        const radius = e.radius || 4.5;
        this.ring(x, z, radius, color, RIPPLE, .55);
        this.ring(x, z, radius * (this.reduced ? .62 : fract(age * 2)), core, RIPPLE, .42);
        this.layers.add(CANOPY, x, 4.8, z, this.t, radius, color, .24);
        if (this.reduced) break;
        for (let i = 0; i < (this.mobile ? 3 : 5); i++) {
          const a = yaw + i * Math.PI / 5;
          this.curtain.push(x, .06, z, 4.55, 0, 0, 0, 0, a, radius * 1.56, -1, 0,
            tex === WATER ? (i % 2 ? 0x46b9da : 0x284e9e) : color, .12);
        }
        for (let i = 0; i < Math.ceil(105 * this.density); i++) {
          const phase = fract(i * .618034 + this.t * 4.1), d = radius * Math.sqrt(scatter(i + 41));
          this.streak(x + d * Math.cos(i * 2.4), (1 - phase) * 4.7, z + d * Math.sin(i * 2.4),
            .12, -1, 0, .056, .72 + .39 * scatter(i), tex === WATER ? GLOW : tex, i % 5 ? color : core,
            .58 * Math.min(1, (1 - phase) * 18));
        }
        const splashes = this.frameDt > 0 ? Math.floor(this.frameDt * 82 * this.density + scatter(++this.seed)) : 0;
        for (let i = 0; i < splashes; i++) {
          const f = scatter(++this.seed), a = scatter(this.seed + 3) * TAU, d = radius * Math.sqrt(f) * .95;
          const sx = x + d * Math.cos(a), sz = z + d * Math.sin(a);
          for (let j = 0; j < 3; j++) {
            const b = a + j * TAU / 3;
            this.particles.spawnAt(sx, .07, sz, 1.8 * Math.cos(b), 1.45 + 2 * f, 1.8 * Math.sin(b),
              2.2, 14, 1.1, .16 + f * .11, .16, .028, core, color, 0x325783,
              tex === WATER ? GLOW : tex, b, 2, .71);
          }
        }
        break;
      }
      case 'core_gravity': {
        const radius = e.radius || 4.5;
        this.ring(x, z, radius, color, SIGIL, .56, -this.t);
        if (age >= 1.8 && !persistent) {
          const collapse = clamp((age - 1.8) / .39), left = 1 - collapse;
          this.point(x, airY, z, 1.45 * (1 - .65 * collapse), STAR, 0xfff3fb, .93 * left ** 4);
          this.ring(x, z, radius * (.11 + .89 * (1 - left ** 3)), VIOLET, BLAST, .76 * left);
          this.ring(x, z, radius * (.10 + .72 * (1 - left ** 3)), GOLD, FRACTURE, .58 * left);
          this.spray(e, radius * .82, 31, STAR, VIOLET, .35, GOLD, 0, airY);
          this.layers.add(CROWN, x, .05, z, yaw, radius * collapse, color, .55 * left);
          break;
        }
        const charge = persistent ? 0 : clamp((age - 1.56) / .24);
        const disk = radius * .68 * (1 - .72 * charge);
        this.point(x, .68, z, 2.05 * (1 - .73 * charge), SMOKE, 0x090611, 1);
        this.layers.add(DOME, x, .1, z, this.t, .94 * (1 - .62 * charge), color, .32);
        this.ring(x, z, disk * .65, VIOLET, RIPPLE, .55);
        if (this.reduced) break;
        for (let i = 0; i < 3; i++) {
          this.threads.push(x,.21,z,disk,0,.64,0,0,TAU*i/3 + age*2.4,TAU*1.25,2.2,
            .19,i%2 ? GOLD : VIOLET,.65,i%2 ? 0xffc687 : 0xd8aaff);
        }
        for (let i = 0; i < Math.ceil(54 * this.density); i++) {
          const flow = fract(scatter(i) + age * .86), d = radius * (1 - flow) ** 1.35 * (1 - .78 * charge);
          const a = i * 2.4 + age * 2.8 + flow * 4.4;
          this.point(x + d * Math.cos(a), .25 + .48 * flow, z + d * Math.sin(a), .16 + flow * .15,
            i % 5 ? GLOW : STAR, i % 3 ? VIOLET : GOLD, .68 * Math.sin(Math.PI * flow));
        }
        break;
      }
      case 'core_orbitblades': {
        const { count, radius, phase, blade } = orbitParameters(e, this.lastTime, persistent ? 0 : age);
        const track = 'blade:' + this.orbitIndex++ + ':';
        this.ring(x, z, radius, color, SIGIL, .22);
        for (let i = 0; i < count; i++) {
          const a = phase + i * TAU / count;
          const bx = x + Math.cos(a) * radius, bz = z + Math.sin(a) * radius;
          this.layers.add(SLASH, bx, .88, bz, -a + Math.PI, blade, color, .84);
          this.streak(bx, .88, bz, -Math.sin(a), 0, Math.cos(a), 1.6 * blade, 2.7 * blade, GLOW, core, .72);
          this.trails.add(track+i,bx,.88,bz,blade*1.49,color,core,!this.reduced);
        }
        break;
      }
      case 'electro_charged': {
        const start = this.electricOrigin(e, world);
        this.reactionArcs(e, world, fade, 0x9b87ff);
        this.point(start.x, start.y, start.z, .54, STAR, 0x858bff, fade);
        this.electricSparks(start.x, start.y, start.z, 0x9b87ff, 10);
        if (!this.reduced) for (let i = 0; i < Math.ceil(5 * this.density); i++) {
          const q = fract(age * 7 + i * .37), a = i * 2.4 + q * TAU;
          this.point(x + Math.cos(a) * q * .58, airY + q * .45, z + Math.sin(a) * q * .58,
            .16, STAR, i % 2 ? CYAN : VIOLET, fade * (1 - q) * .66);
        }
        break;
      }
      case 'core_chainlightning': {
        const start = this.electricOrigin(e, world);
        const brightness = fade * (.76 + .24 * fade);
        const boltColor = tex === ARC ? 0xe3d4ff : color;
        this.arc(start.x, start.y, start.z, ex, .85, ez, boltColor, brightness, .40);
        if (!this.reduced) {
          const dx = ex - start.x, dz = ez - start.z;
          const spread = .43 / Math.max(1, Math.hypot(dx, dz));
          for (let i = 0; i < 2; i++) {
            const t = i ? .61 : .30, side = i ? -1 : 1;
            this.arc(start.x + dx * t, start.y + (.85 - start.y) * t, start.z + dz * t,
              start.x + dx * (t + .28) + dz * spread * side, .85 + .18 * side,
              start.z + dz * (t + .28) - dx * spread * side, color, brightness * .63, .21, i + 7);
          }
        }
        this.point(start.x, start.y, start.z, .63, STAR, core, brightness);
        this.point(ex, .85, ez, .72, STAR, core, brightness);
        this.electricSparks(start.x, start.y, start.z, color, 10);
        this.electricSparks(ex, .85, ez, color, 12);
        break;
      }
      case 'vfx_thrust_lance':
        this.arc(x, y || .65, z, ex, .64, ez, color, fade);
        this.layers.add(LANCE, x, y, z, dir, r, color, fade);
        break;
      case 'core_frostnova':
      case 'core_ember':
      case 'core_tidebolt':
      case 'core_icelance': {
        const nova = kind === 'core_frostnova', fire = kind === 'core_ember', water = kind === 'core_tidebolt';
        const radius = e.radius || (nova ? 4.2 : fire ? 1.8 : 1.15);
        if (fire) {
          // Volumetric elemental detonation: HDR flash + rising turbulent puffs + bouncing sparks + dark smoke.
          const isFire = tex === FIRE;
          const puffCore = isFire ? 0xffa03e : core;
          const puffMid = isFire ? 0xea4819 : color;
          const puffEdge = isFire ? 0x67131e : 0x1e2438;
          const sparkMid = isFire ? 0xffba52 : color;
          const sparkEdge = isFire ? 0x99260a : 0x24344d;
          const smokeCore = isFire ? 0x604034 : color;
          const smokeMid = isFire ? 0x30292a : 0x2d3342;
          const puffTex = isFire ? FIRE : tex === WATER ? GLOW : tex;
          this.point(x, airY, z, 1.15, GLOW, puffCore, .85 * fade * fade * fade);
          if (this.reduced) {
            this.ring(x, z, radius, color, tex === ICE ? HEX : tex === WATER ? RIPPLE : isFire ? BLAST : SIGIL, .68 * fade);
            break;
          }
          if (this.firing) {
            const puffs = Math.ceil(12 * this.density);
            for (let i = 0; i < puffs; i++) {
              const q = scatter(++this.seed), a = i * 2.39996 + q * .6;
              const spread = radius * (.04 + .18 * q);
              this.particles.spawnAt(
                x + Math.cos(a) * spread, airY, z + Math.sin(a) * spread,
                Math.cos(a) * (.45 + q * .95), 1.5 + q * 2.2, Math.sin(a) * (.45 + q * .95),
                1.9, -1.8, 2.9, .38 + q * .36, .58 + .34 * q, 1.45 + .50 * q,
                puffCore, puffMid, puffEdge, puffTex, a, (q - .5) * 3.5, .95);
            }
            const sparks = Math.ceil(22 * this.density);
            for (let i = 0; i < sparks; i++) {
              const q = scatter(++this.seed), a = i * 2.39996 + q * .9;
              const speed = 4.5 + q * 6.0;
              this.particles.spawnAt(
                x, airY, z,
                Math.cos(a) * speed, 2.6 + scatter(this.seed + 3) * 6.2, Math.sin(a) * speed,
                1.7, 15.5, 2.2, .34 + q * .46, .14 + .12 * q, .028,
                puffCore, sparkMid, sparkEdge, i % 3 ? GLOW : STAR, a, 4 - 8 * q, .86);
            }
            const smokeN = Math.ceil(8 * this.density);
            for (let i = 0; i < smokeN; i++) {
              const q = scatter(++this.seed), a = i * 2.39996 + q;
              this.particles.spawnAt(
                x + Math.cos(a) * radius * .22, airY, z + Math.sin(a) * radius * .22,
                Math.cos(a) * (.55 + q * .85), 1.2 + q * 1.5, Math.sin(a) * (.55 + q * .85),
                1.5, -.9, 2.8, .50 + q * .35, .46, 1.40 + q * .38,
                smokeCore, smokeMid, 0x181116, SMOKE, a, (q - .5) * 1.4, .62);
            }
          }
          break;
        }
        const size = radius * (this.reduced ? 1 : 1 - (1 - clamp(age / (nova ? .26 : .34))) ** 3);
        if (nova) {
          this.ring(x, z, size, color, RIPPLE, .84 * fade);
          this.ring(x, z, radius, color, HEX, .47 * fade, yaw);
          this.layers.add(CROWN, x, .05, z, yaw, size, color, .58 * fade, 1.35);
          this.spray(e, radius * .84, 42, tex, color, .58, core, 6, .18);
          this.spray(e, radius * .74, 13, SMOKE, color, 1.12, 0xc2ebff, 6, .22);
        } else if (water) {
          this.point(x, airY, z, .82, STAR, core, .79 * flash);
          this.ring(x, z, size, color, RIPPLE, .74 * fade);
          this.ring(x, z, size * .66, core, RIPPLE, .48 * fade);
          this.spray(e, radius, 30, tex === WATER ? GLOW : tex, color, .30, core, 8, airY);
          this.spray(e, radius * .8, 9, SMOKE, color, .65, core, 0, airY);
        } else {
          this.point(x, airY, z, .86, STAR, core, .88 * flash);
          this.ring(x, z, size * .78, color, HEX, .48 * fade);
          this.spray(e, radius * 1.35, 32, tex, color, .62, core, 6, airY);
          this.spray(e, radius * 1.15, 11, SMOKE, color, .84, core, 0, airY);
        }
        break;
      }
      case 'vaporize':
        this.ring(x, z, 1.6 * pulse, 0x86d9ff, RIPPLE, .62 * fade);
        this.point(x, airY, z, 1.12, GLOW, 0xcff5ff, .86 * flash);
        if (this.firing && !this.reduced) for (let i = 0; i < Math.ceil(24*this.density); i++) {
          const f = scatter(++this.seed), a = i%2*Math.PI + (f - .5) * 1.2;
          this.particles.spawnAt(x + .28*Math.cos(a), airY, z + .28*Math.sin(a), .92*Math.cos(a),
            2.1+2.1*f,.92*Math.sin(a),1.3,-1.65,3.2,.61+f*.56,.64,1.86,
            0xe0f6ff,i%2 ? 0x80c8e8 : 0xe9a978,0x465978,SMOKE,a,Math.sin(a+1),.43);
        }
        this.spray(e, 1.35, 11, GLOW, 0x7cddff, .22, 0x4ba6de, 0, airY);
        this.spray(e, 1.55, 11, FIRE, 0xffa258, .26, 0xb94734, 0, airY);
        break;
      case 'melt':
      case 'melt_shatter':
        this.point(x, airY, z, .98, STAR, 0xffcd87, .88 * flash);
        this.ring(x, z, 1.8 * pulse, 0xffb662, FRACTURE, .86 * fade);
        this.ring(x, z, 1.36 * pulse, 0xca4938, HEX, .48 * fade);
        this.spray(e, 1.8, 19, FIRE, 0xff9247, .62, 0xb44236, 6, airY);
        this.spray(e, kind === 'melt' ? 1.8 : 3, kind === 'melt' ? 16 : 34,
          ICE, FROST, .57, 0xc7f4ff, 6, airY);
        break;
      case 'freeze':
        this.layers.add(DOME, x, .05, z, yaw, r, FROST, .48 * fade, Math.max(1.1, airY * 1.9));
        this.ring(x, z, r, FROST, HEX, .76 * fade);
        this.point(x, airY, z, .91, ICE, FROST, .46 * fade + .36 * flash);
        this.spray(e, r * .55, 12, ICE, FROST, .44, 0xd9faff, 6, airY);
        break;
      case 'shatter':
        this.point(x, airY, z, 1.03, STAR, 0xf2fcff, .88 * flash);
        this.ring(x, z, pulse * 2.8, FROST, FRACTURE, .57 * fade);
        this.spray(e, 3, 40, ICE, FROST, .63, 0xd9faff, 0, airY);
        this.spray(e, 2.7, 11, STAR, 0xa5eaff, .24, FROST, 0, airY);
        this.layers.add(CROWN, x, .05, z, yaw, pulse * 3, FROST, .55 * fade);
        break;
      case 'overload':
      case 'duo_aftershock':
        this.ring(x, z, pulse * 3.5, 0xff754b, BLAST, .84 * fade);
        if (kind === 'overload') {
          this.point(x, airY, z, 1.1, STAR, 0xffb484, .86 * flash);
          this.ring(x, z, pulse * 3.15, 0xcc528c, BLAST, .65 * fade);
          if (!this.reduced) for (let i = 0; i < 8; i++) {
            const a = i * TAU / 8, dx = Math.cos(a), dz = Math.sin(a), d = .35 + 2.85*pulse;
            for (const side of [-1, 1]) {
              this.streak(x + dx*d - dz*side*.15, .22, z + dz*d + dx*side*.15,
                dx + dz*side*.72, 0, dz - dx*side*.72, .17, .72, GLOW, 0xff834f, fade);
            }
          }
        }
        this.spray(e, 3.5, 30, FIRE, 0xff754b, .59, 0xa53052, 8, airY);
        this.spray(e, 2.6, 12, SMOKE, 0x663d49, 1.2, 0x9c5164, 0, airY);
        this.layers.add(CROWN,x,.05,z,yaw,3.5*pulse,0xe45343,.59*fade,1.2);
        break;
      case 'superconduct': {
        this.ring(x, z, pulse * 3.5, 0x63e3db, SIGIL, .67 * fade, this.t);
        this.ring(x, z, pulse * 2.8, VIOLET, SIGIL, .64 * fade, -this.t);
        this.point(x, airY, z, .78, STAR, 0xcefff8, .81 * flash);
        if (this.reduced) break;
        this.helix(x,z,2.6*pulse,airY + 1.02,0x63e3db,VIOLET,2,1.28,.79 * fade);
        const dropY = airY + 1.75 * (1 - pulse);
        for (const side of [-1, 1]) {
          this.streak(x + side*.34, dropY, z, -side*.54, -1, 0, .23, 1.04, ICE,
            side < 0 ? 0x63e3db : VIOLET, fade);
          this.arc(x + side*.44, dropY + .35, z, x + side*.12, airY, z + .20,
            side < 0 ? VIOLET : CYAN, .56 * fade, .20, side + 9);
        }
        this.spray(e, 2.9, 26, ICE, 0x63e3db, .46, VIOLET, 0, airY);
        break;
      }
      case 'astral_colossus_fusion':
      case 'portal_complete':
        this.ring(x, z, 3.4 * pulse, CYAN, SIGIL, fade);
        this.layers.add(VORTEX, x, 0, z, this.t * 5, 2.6, CYAN, .6 * fade, 5.4);
        this.layers.add(CROWN, x, 0, z, yaw, 3.4 * pulse, GOLD, fade);
        this.beam(x, z, 7, 1.36, CYAN, .93 * fade);
        this.spray(e, 3.4, kind === 'portal_complete' ? 56 : 60, STAR, GOLD, .71, CYAN);
        break;
      case 'boss_part_break':
      case 'poise_break': {
        const part = kind === 'boss_part_break';
        this.layers.add(CROWN, x, y, z, yaw, .8 + 3.4 * pulse, part ? GOLD : FROST, fade);
        this.ring(x, z, 4.2 * pulse, part ? GOLD : FROST, FRACTURE, fade);
        this.spray(e, 4.2, part ? 52 : 36, part ? FIRE : ICE, part ? GOLD : FROST, .6, part ? 0xd93829 : GOLD);
        this.spray(e, 4.2, 8, STAR, GOLD, 1.04);
        if (part) this.spray(e, 3.6, 14, SMOKE, 0x755557, 1.45);
        break;
      }
      case 'sum_golem':
      case 'sum_skelmage':
      case 'sum_turret':
      case 'sum_imp':
        this.ring(x, z, r * pulse, kind === 'sum_golem' ? BRONZE : color, SIGIL, .77 * fade);
        this.spray(e, r, kind === 'sum_imp' ? 38 : 20, tex, color, .48, CYAN);
        if (kind === 'sum_golem' || kind === 'sum_imp') {
          this.spray(e, r, 10, SMOKE, 0x675553, 1.2);
          this.layers.add(CROWN, x, .04, z, yaw, r * pulse, color, fade);
        }
        break;
      case 'shield':
      case 'vfx_dome_shield':
        this.layers.add(DOME, x, y, z, yaw, r, CYAN, .6 * fade);
        this.helix(x,z,r,1.85,CYAN,0xbceaff,3,1.12,fade);
        break;
      case 'heal':
        this.helix(x,z,.64,2.25,0x23e589,0xdeffac,4,1.37,fade);
        this.spray(e, .58,13,GLOW,0x40ed92,.25,0x24623e);
        break;
      case 'crit':
        this.spray(e, .68,6,STAR,GOLD,.53);
        break;
      case 'breath': {
        const heading = e.endX !== null && e.endZ !== null && (ex !== x || ez !== z)
          ? Math.atan2(ex - x, ez - z) : yaw;
        const angle = (element === 'poison' ? 85 : 100) * Math.PI / 180;
        const height = y || .9;
        // The authored -Z jet has unit length and a 0.56 m skirt. Keep it above the floor.
        this.layers.add(BREATH, x, height, z, heading + Math.PI, r * .87, color, .42 * fade, 1.4);
        const n = Math.ceil(56 * this.density);
        for (let i = 0; i < n; i++) {
          const a = heading + ((i + .5) / n - .5) * angle;
          const dx = Math.sin(a), dz = Math.cos(a);
          const f = scatter(i), d = r * (.15 + .85 * (this.reduced ? f : clamp(f * .63 + p * .72)));
          const px = x + dx * d, pz = z + dz * d, py = height * (.55 + .65 * scatter(i + 57));
          this.point(px, py, pz, .55 + .48 * f, i % 3 ? tex : GLOW, i % 3 ? color : core, .88 * fade);
          if (i % 3 === 0) this.streak(px, py, pz, dx, 0, dz, .48, d * .65, tex, color, .78 * fade, .5);
        }
        break;
      }
      default: {
        const mask = MASKS.find(id => id === kind);
        if (mask) this.layers.add(mask, x, y, z, mask === SLASH ? dir : yaw, r, color, fade);
        this.spray(e, r, 12, element ? tex : STAR, color, .36, core);
        this.point(x, y, z, .82, GLOW, color, fade);
      }
    }
  }

  reset() {
    for (const b of this.bursts) this.releaseBurst(b);
    this.particles.reset();
    this.trails.reset();
    this.lights.reset();
    this.seed = this.t = this.frameDt = this.auraMotes = 0;
    this.lastStaffPos = null;
    this.launchOrigins.clear();
    this.previousShots.clear();
    this.currentShots.clear();
    this.pendingStaff = null;
    this.heatWaves.fill(0);
    this.opening = false;
    this.seen.clear();
    this.active.clear();
    this.warningTiming.clear();
    this.nextWarningTiming.clear();
    this.current.clear();
    this.selected.length = 0;
    this.tethers.length = 0;
    this.completed = false;
    this.lastTime = -1;
    this.layers.begin();
    this.layers.flush();
    for (const batch of this.batches) { batch.count = 0; batch.flush(); }
  }
  dispose() {
    this.reset();
    this.particles.dispose();
    this.trails.dispose();
    this.lights.dispose();
    this.layers.dispose();
    this.warnings.dispose();
    for (const b of this.batches) b.dispose();
  }
}
