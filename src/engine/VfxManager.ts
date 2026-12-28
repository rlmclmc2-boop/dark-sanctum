import * as THREE from 'three';
import type {
  DamageType, DeepReadonly, FloatingTextEvent, GameSettings, RenderEntitySnapshot, RenderLootDropSnapshot,
  RenderProjectileSnapshot, RenderTelegraphSnapshot, RenderVfxEvent, WorldSnapshot,
} from '../types/game';
import { SpellLights, type TierProfile } from './SceneManager';
import type { AssetLoader } from './AssetLoader';
import {
  fieldInk, footFragment, gateFragment, gateState, gateVertex, lootFragment, lootProfile, lootVertex,
  rainFragment, rainVertex, upload, RAIN_EDGE, WINTER_EDGE, STATIC_FIRE, STATIC_ICE, STATIC_WATER, STATIC_ARC,
  STATIC_RUNE, STATIC_BLAST, STATIC_PRISM,
} from './VfxProfiles';

export const VFX_CAPS = Object.freeze({
  fullProjectiles: 180, streaks: 60, arcs: 64, rings: 48, bursts: 256, loot: 32, telegraphs: 96, masks: 64,
  desktop: { points: 2048, smoke: 512, billboards: 640, rain: 480 },
  mobile: { points: 768, smoke: 256, billboards: 320, rain: 160 },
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
  uniform float uPixels, uTime, uWarningDpr;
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
      transparent: true, depthWrite: false, depthTest: !overlay, toneMapped: true,
      side: THREE.DoubleSide, forceSinglePass: true,
    });
    this.material.customProgramCacheKey = () => 'ds_vfx_' + key + '_v3';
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
    for (const attr of this.attrs) upload(attr, this.count);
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
    float softAlpha=spriteKind>6.5 ? pow(max(0.,tex.a),1.25) : tex.a;
    float corePin=pow(max(0.,1.-length(st-.5)*2.),4.);
    vec3 baseCol=color*(.45+.72*lum);
    vec3 hotCol=mix(color*1.25,vec3(1.,.96,.88),.55)*1.35;
    vec3 finalCol=mix(baseCol,hotCol,corePin*.62*softAlpha);
    float alpha=clamp(softAlpha*min(vC.y,.95)*feather,0.,.95);
    gl_FragColor=vec4(finalCol,alpha);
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
    float n=fbm(p*1.7+vec2(seed*25.,seed*11.-uTime*(mist?.72:2.6)));
    float f=noise2(p*3.2+n*1.65+vec2(seed*42.+uTime*.60,-uTime*2.0));
    vec2 warp=(vec2(n,f)-.5)*(mist?.26:kind==1.?.055:.24);
    vec2 sampleUv=vUv+warp;
    float spriteKind=kind;
    ${sampleSprite}
    float lum=dot(tex.rgb,vec3(.299,.587,.114));
    float radius=length(p+warp*.85);
    float soft=1.-smoothstep(.38,1.,length(p));
    float plasma=clamp((1.-radius)*.86+.28*lum+.44*(n-.40),0.,1.);
    float erosion=smoothstep(.10,.48,plasma+.42*f-.62*age*age);
    float heat=clamp(plasma+.16*(1.-age)-age*.66,0.,1.);
    vec3 core=tint(vC.x),mid=tint(vC.y),edge=tint(vC.z);
    vec3 col=vec3(0.);
    float body=0.;
    if(mist){
      col=mix(edge,mid,clamp(.24+.70*n+.24*f-age*.35,0.,1.));
      col=mix(col,core,.26*heat*heat);
      body=max(tex.a*.62,.48*plasma)*(.46+.56*f)*smoothstep(0.,.12,age+.03);
    }else{
      col=mix(edge,mid,smoothstep(.04,.50,heat));
      col=mix(col,core,smoothstep(.48,.92,heat));
      if(kind==1.){
        float vein=exp(-abs(p.x+.054*p.y+.045*(f-.5))*21.);
        float splinter=exp(-p.x*p.x*19.)*(1.-smoothstep(.52,.95,abs(p.y)));
        body=max(.44*tex.a,splinter*(.54+.46*f)+vein*.58);
        col=mix(col,core,.72*vein);
      }else{
        float texAlpha=kind>6.5 ? pow(max(0.,tex.a),1.25) : tex.a;
        body=max(texAlpha*.62,.82*pow(max(0.,1.-radius),1.85));
      }
      col*=.78+.68*pow(heat,2.2);
    }
    gl_FragColor=vec4(col,clamp(body*erosion*soft*vS.y*(1.-smoothstep(.30,1.,age)),0.,.95));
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
  private readonly slotExpiry: [Float32Array, Float32Array];
  private readonly until = [0, 0];
  private readonly spawnedLife = [0, 0];
  private readonly state: Record<string, THREE.IUniform>;
  private serial = 0;
  private trimCounter = 0;
  private smokeSizeScale = 1;
  gain = 1;
  private dirty = false;
  private first = true;
  private time = 0;
  private read = 0;

  constructor(scene: THREE.Scene, caps: typeof VFX_CAPS.desktop, uniforms: Record<string, THREE.IUniform>) {
    this.capacities = [caps.points, caps.smoke];
    this.slotExpiry = [new Float32Array(caps.points), new Float32Array(caps.smoke)];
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
        transparent: true, depthWrite: false, toneMapped: true,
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

  setSmokeSizeScale(scale: number) {
    this.smokeSizeScale = scale;
  }

  spawnAt(x: number, y: number, z: number, vx: number, vy: number, vz: number,
    drag: number, gravity: number, curlStrength: number, life: number, sizeStart: number, sizeEnd: number,
    colorCore: number, colorMid: number, colorEdge: number, texKind: number, spin: number, spinRate: number, alpha: number) {
    const k = texKind === SMOKE ? 1 : 0;
    const index = this.cursor[k];
    this.cursor[k] = (index + 1) % this.capacities[k];
    this.spawnedLife[k] = Math.max(this.spawnedLife[k], life);
    this.slotExpiry[k][index] = this.time + life;
    const i = 4 * (index + (k ? this.capacities[0] : 0)), row = this.stride;
    const a = this.spawn.floats;
    const endSize = k === 1 ? sizeEnd * this.smokeSizeScale : sizeEnd;
    this.serial = 1 + this.serial % 8388607;
    a[i] = x; a[i+1] = y; a[i+2] = z; a[i+3] = this.serial;
    a[i+row] = vx; a[i+row+1] = vy; a[i+row+2] = vz; a[i+row+3] = spin;
    a[i+2*row] = drag; a[i+2*row+1] = gravity; a[i+2*row+2] = curlStrength; a[i+2*row+3] = life;
    a[i+3*row] = sizeStart; a[i+3*row+1] = endSize; a[i+3*row+2] = spinRate; a[i+3*row+3] = alpha * this.gain;
    a[i+4*row] = colorCore; a[i+4*row+1] = colorMid; a[i+4*row+2] = colorEdge; a[i+4*row+3] = texKind;
    const g = this.draws[k].geometry;
    g.instanceCount = Math.max(g.instanceCount, index + 1);
    this.dirty = true;
  }

  step(dt: number, renderer?: THREE.WebGLRenderer) {
    this.time += dt;
    const active = this.draws[0].visible || this.draws[1].visible;
    if (!this.dirty && (!dt || !active)) return;
    const shouldTrim = ++this.trimCounter >= 15;
    if (shouldTrim) this.trimCounter = 0;
    for (let i = 0; i < 2; i++) {
      if (this.spawnedLife[i]) this.until[i] = Math.max(this.until[i], this.time + this.spawnedLife[i]);
      this.spawnedLife[i] = 0;
      const draw = this.draws[i];
      draw.visible = this.until[i] >= this.time && draw.geometry.instanceCount > 0;
      if (!draw.visible) {
        draw.geometry.instanceCount = 0;
        this.cursor[i] = 0;
      } else if (shouldTrim && draw.geometry.instanceCount > 256) {
        const expiry = this.slotExpiry[i];
        let high = draw.geometry.instanceCount - 1;
        while (high >= 0 && expiry[high] <= this.time) high--;
        draw.geometry.instanceCount = high + 1;
        if (high < 0) {
          draw.visible = false;
          this.cursor[i] = 0;
        } else if (this.cursor[i] > high + 1 && expiry[0] <= this.time) {
          this.cursor[i] = 0;
        }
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
    this.trimCounter = 0;
    this.spawn.floats.fill(0);
    this.slotExpiry[0].fill(0);
    this.slotExpiry[1].fill(0);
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
    eye.xy+=side*aP.w*((uv.y-.5)+wave*kink*aS.y*.55);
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
    }else{
      float snap=floor(uTime*18.);
      st.x+=.022*sin(6.283185*st.x)*sin(snap*3.7+vS.x);
      vec4 tex=texture2D(tArc,st);
      float dy=abs(st.y-.5);
      float spine=exp(-dy*dy*420.0)*smoothstep(0.12,0.55,tex.a);
      float sheath=tex.a*(1.0-smoothstep(0.32,0.5,dy));
      vec3 base=tint(vC.x);
      vec3 darkViolet=base*0.65;
      vec3 brightArc=base*1.15;
      vec3 hdrSpine=mix(base,vec3(0.96,0.93,1.0),0.72)*1.75;
      vec3 col=mix(darkViolet,brightArc,smoothstep(0.15,0.65,tex.a));
      col=mix(col,hdrSpine,clamp(spine,0.0,1.0));
      float endTaper=smoothstep(0.0,0.08,st.x)*(1.0-smoothstep(0.92,1.0,st.x));
      float alpha=clamp(vC.y*max(sheath*0.95,spine)*endTaper,0.0,1.0);
      gl_FragColor=vec4(col,alpha);
    }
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
    float x=abs(v+.40*(f-.5)*(0.30+u));
    float fade=pow(max(0.,1.-u),1.55);
    float flame=smoothstep(.20+.52*u,.78,f*.58+t*.42+(1.-u)*.32);
    float core=exp(-x*x*38.)*(1.-smoothstep(.0,.52,u));
    vec3 headCol=tint(vC.z)*1.18;
    vec3 midCol=tint(vC.y)*0.85;
    vec3 tailCol=tint(vC.y)*0.32;
    vec3 color=mix(headCol,midCol,smoothstep(.10,.44,u));
    color=mix(color,tailCol,smoothstep(.52,.95,u));
    float body=exp(-x*x*4.2)*flame;
    float alpha=(core*.85+body*.82)*fade*(1.-smoothstep(.65,1.,abs(v)));
    gl_FragColor=vec4(color*(.88+core*.35),min(.92,alpha));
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
      toneMapped: true, blending: THREE.AdditiveBlending,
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
  private readonly retireTrail = (trail: Trail, key: string) => {
    if (trail.stamp === this.stamp) return;
    this.tracks.delete(key);
    this.free.push(trail);
  };
  finish() {
    this.tracks.forEach(this.retireTrail);
    const count = this.mesh.geometry.instanceCount;
    this.mesh.visible = count > 0;
    if (count) for (const a of this.attributes) upload(a, count);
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
    vec3 col=tint(vC.x);
    float spine=exp(-x*x*110.0);
    float aura=exp(-x*x*12.0)*0.36;
    float baseFade=smoothstep(0.0,0.09,y);
    float topFade=pow(max(0.0,1.0-y),1.75);
    float shimmer=0.86+0.14*sin(24.0*y-uTime*3.8+x*9.0);
    float corePeak=vS.z>4.5 ? 2.10 : vS.z>3.5 ? 1.62 : vS.z>=2.9 ? 1.40 : 1.05;
    vec3 hot=mix(col,vec3(1.0,0.98,0.92),0.65)*corePeak;
    vec3 finalCol=mix(col*0.85,hot,spine);
    float alpha=vC.y*baseFade*topFade*shimmer*(spine*0.92+aura);
    gl_FragColor=vec4(finalCol,clamp(alpha,0.0,0.96));
`;

const groundVertex = `
  flat varying vec2 vWarning;
  varying vec2 vGround;
  void main(){
    vec2 local=(uv*2.-1.)*aP.w;
    if(aS.x==2. || aS.x==4.)local.y=uv.y*aV.y;
    vec2 xz=turn(-aV.x)*local+aP.xz;
    gl_Position=projectionMatrix*modelViewMatrix*vec4(xz.x,aP.y,xz.y,1.);
    vGround=xz;
    vUv=local;
    vS=vec4(aS.x,aP.w,aV.z,aV.w);
    vC=aS.x<0. ? aC : vec4(aC.x,aC.y,aV.y,aS.y);
    vWarning=aS.zw;
  }
`;
const warningFragment = `
  flat varying vec2 vWarning;
  uniform float uWarningDpr;
  void main(){
    gl_FragColor=vec4(0.);
    float kind=vS.x, r=vS.y, inner=vS.z, halfAngle=vS.w, len=vC.z, progress=vC.w;
    bool contact=vWarning.x==1.;
    bool muzzle=kind==4.;
    float urgent=vWarning.y;
    vec3 red=tint(vC.x);
    if(muzzle){
      // Sleek tapered crimson aiming sightline with soft gradient, centerline thread and progress chevron.
      float arc=clamp(vUv.y/max(.001,len),0.,1.);
      float halfWidth=mix(0.08,0.26,arc);
      float xNorm=abs(vUv.x)/max(.001,halfWidth);
      float bounds=step(0.,vUv.y)*step(vUv.y,len);
      float bodyFeather=(1.-smoothstep(0.55,1.0,xNorm))*smoothstep(0.0,0.08,arc)*(1.-smoothstep(0.86,1.0,arc));
      float centerThread=exp(-abs(vUv.x)*26.0)*0.42*smoothstep(0.0,0.05,arc)*(1.-smoothstep(0.88,1.0,arc));
      float chevSpan=vUv.y-len*progress;
      float chevDist=abs(abs(vUv.x)+chevSpan*0.65);
      float chevMask=step(-0.18,chevSpan)*step(chevSpan,0.02)*step(abs(vUv.x),halfWidth*0.92);
      float chevron=exp(-chevDist*34.0)*chevMask*0.72;
      float bodyAlpha=mix(0.08,0.24,arc*(0.45+0.55*progress))*bodyFeather;
      float alpha=bounds*clamp(bodyAlpha+centerThread+chevron,0.,0.86);
      vec3 lineCol=mix(red*1.12,vec3(1.04,0.42,0.18),0.25+0.45*urgent);
      vec3 col=mix(red*0.72,lineCol,clamp(centerThread*1.6+chevron,0.,1.));
      gl_FragColor=vec4(col,alpha);
    }else{
      float dist=length(vUv);
      float theta=atan(vUv.x,vUv.y+.00001);
      float sdf=dist-r, inward=r*(1.-progress);
      float arc=fract(.5-theta/6.283185);
      if(kind==1.){
        sdf=max(sdf,inner-dist);
        inward=mix(r,inner,progress);
      }else if(kind==2.){
        arc=clamp(vUv.y/max(.001,len),0.,1.);
        sdf=max(abs(vUv.x)-r,max(-vUv.y,vUv.y-len));
        dist=vUv.y;
        inward=len*(1.-progress);
      }else if(kind==3.){
        sdf=max(sdf,dist*sin(min(1.570796,abs(theta)-halfAngle)));
        arc=clamp(.5+theta/max(.001,2.*halfAngle),0.,1.);
      }
      float pixel=max(.0001,length(vec2(dFdx(sdf),dFdy(sdf))));
      float snap=smoothstep(0.82,1.0,progress);
      float edge=max(.042,(contact ? 2.0 : 1.85)*(1.+.52*snap)*uWarningDpr*pixel);
      float gate=1.-smoothstep(-pixel,.0,sdf);
      float rim=1.-smoothstep(edge,edge+pixel,-sdf);
      float teeth=0.;
      if(kind!=2.){
        float toothCount=contact ? 7. : 12.;
        float tooth=1.-abs(2.*fract(arc*toothCount)-1.);
        float reach=edge*(1.+mix(contact ? 2.2 : 2.8, 1.85, urgent)*tooth);
        float borderDist=kind==1. ? min(r-dist, dist-inner) : r-dist;
        teeth=(1.-smoothstep(reach,reach+pixel,borderDist))*smoothstep(.38,.62,tooth);
      }
      float sweep=exp(-abs(dist-inward)*14.);
      float fill=smoothstep(inward-pixel,inward+pixel,dist);
      float alpha=mix(.07,.15,progress)+.07*fill+.26*sweep;
      if(kind==2.){
        float endFade=smoothstep(0.,.08,arc)*(1.-smoothstep(.90,1.,arc));
        alpha*=endFade*(1.-smoothstep(r*.72,r,abs(vUv.x)));
      }
      vec3 interior=mix(vec3(.048,.010,.014),red*.68,clamp(.24*fill+.68*sweep,0.,1.));
      vec3 border=mix(red*1.22,vec3(1.04,.12,.035),.22+.44*urgent);
      border=mix(border,vec3(1.06,.30,.09),snap*.48);
      // Chevron tips point along local +Z, the locked attack direction.
      float arrows=0.;
      if(kind==2.){
        float pitch=len/max(1.,floor(len/1.75));
        float u=fract(vUv.y/pitch)-.66;
        float halfSpan=min(r*.63,pitch*.32);
        float chevron=u*pitch+abs(vUv.x)*.88;
        arrows=band(chevron,max(.045,1.08*pixel),pixel)
          *(1.-smoothstep(halfSpan-pixel,halfSpan,abs(vUv.x)));
        arrows*=.74+.26*urgent;
      }
      float outline=max(max(rim,teeth*.96),arrows);
      float keyline=band(sdf+edge+pixel*1.5,pixel*.72,pixel);
      interior=mix(interior,vec3(.075,.004,.006),keyline);
      alpha=max(alpha,.74*keyline);
      border=mix(border,vec3(1.,.54,.29),max(snap*.52,arrows*.88));
      gl_FragColor=vec4(mix(interior,border,outline),gate*mix(alpha,.80+.16*urgent,outline));
    }
`;

const SIGIL = 4, RIPPLE = 5, HEX = 6, FRACTURE = 7, BLAST = 8, GRID = 9, PETALS = 11, PLAIN = 12, SCORCH = 17;
const groundFragment = `
  varying vec2 vGround;
  uniform vec3 uExit;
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
    float stroke=max(.009,aa);
    float line=band(d-(1.-stroke),stroke,aa);
    float light=0.;
    vec3 col=tint(vC.x);
    ${fieldInk}if(k<4.5){
      float sigil=texture2D(tRune,p*.5+.5).a;
      float flow=fbm(p*3.6+vec2(.44,-.73)*uTime);
      light=.42*line+sigil*(.48+.36*flow);
    }else if(k==5.){
      vec4 water=texture2D(tWater,p*.5+.5);
      light=water.a*.92+.36*line;
    }else if(k==6. || k==7.){
      // Delicate etched crystalline/thermal geometry with organic stone integration (zero coaster banding).
      float sigil=texture2D(tRune,p*.5+.5).a;
      float outerHex=band(hex(p)-.84,.013,aa);
      float innerHex=band(hex(p)-.66,.008,aa)*.45;
      float radialFade=1.0-smoothstep(0.62,1.0,d);
      if(k==7.){
        float flow=fbm(p*3.6+vec2(.44,-.73)*uTime);
        float crackGap=smoothstep(.04,.14,abs(sin(3.*a)));
        float fissures=exp(-abs(sin(3.0*a+0.35*flow))*18.0)*smoothstep(0.15,0.88,d);
        light=(crackGap*(outerHex+innerHex)+fissures*.68)*radialFade+.22*sigil*radialFade;
      }else{
        light=(outerHex+innerHex)*radialFade+.20*sigil*radialFade;
      }
    }else if(k==8.){
      float flow=fbm(p*3.6+vec2(.44,-.73)*uTime);
      float wave=d+.055*(flow-.5)+.012*sin(a*16.+uTime*5.);
      float shock=exp(-abs(wave-.86)*32.);
      float centerFade=smoothstep(0.45,0.82,d);
      light=shock*(.78+.48*flow)*centerFade+.26*exp(-abs(wave-.72)*20.)*centerFade;
      col=mix(col,vec3(1.,.86,.56),.58*shock*flow);
    }else if(k==9.){
      float sigil=texture2D(tRune,p*.5+.5).a;
      float flow=fbm(p*3.6+vec2(.44,-.73)*uTime);
      float facet=abs(honeycomb(vUv*1.32)-.5);
      light=(.72*band(facet,.007,aa*r)+.18*exp(-18.*facet))*(.55+.55*flow)+.56*line+.10*sigil;
    }else if(k==11.){
      float sigil=texture2D(tRune,p*.5+.5).a;
      float petal=.33+.58*pow(abs(cos(a*3.)),1.5);
      light=band(d-petal,.020,aa)+.50*band(d-petal*.74,.013,aa)+.36*sigil;
      col=mix(col,vec3(1.,.96,.86),d*.58);
    }else if(k==12.){
      light=band(d-.74,.046,aa);
    }else if(k==17.){
      // Cooling volcanic scorch crater: molten radial crack web fading cleanly into cherry-coal char.
      float cool=clamp(t,0.,1.);
      float warp=fbm(p*3.5+vec2(1.9,-2.1));
      float spokes=abs(sin(a*5.+warp*3.0+d*4.2));
      float web=abs(fbm(p*5.0+warp*1.35)-.5);
      float cracks=max(exp(-spokes*14.),1.-smoothstep(.018,.082,web));
      float crater=1.-smoothstep(.24,.96,d+.15*(warp-.5));
      float hot=pow(max(0.,1.-cool),1.45);
      float ember=cracks*crater*hot;
      float rimGlow=exp(-abs(d-.74-.08*(warp-.5))*15.)*hot*.72;
      float charBed=crater*(.38+.36*warp)*(1.-.65*cool);
      vec3 coalCol=mix(vec3(.24,.035,.012),tint(vC.x)*1.42,hot);
      vec3 moltenCol=mix(tint(vC.x)*1.55,vec3(1.,.92,.64)*1.85,clamp(ember*hot*.85,0.,1.));
      col=mix(coalCol,moltenCol,clamp(ember*1.35+rimGlow,0.,1.));
      light=clamp(max(charBed*.42,ember*1.05+rimGlow),0.,1.);
    }
    // Only friendly fields carry the suppression flag. A crossing edge remains visible outside the gate.
    if(vS.z>0. && uExit.z>0.)
      light*=mix(.22,1.,smoothstep(uExit.z-.22,uExit.z+.20,length(vGround-uExit.xy)));
    gl_FragColor=vec4(col,min(light,1.)*vC.y*(1.-smoothstep(1.-aa*.55,1.,d)));
`;

const maskVertex = `
  attribute vec4 aMaskParams;
  attribute vec3 aMaskEdge;
  varying vec4 vColorMask;
  varying vec4 vMaskParams;
  varying vec3 vPrimaryColor;
  varying vec3 vEdgeColor;
  varying vec3 vNormalEye, vEye, vLocal;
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
    vColorMask=color;
    vPrimaryColor=instanceColor;
    vEdgeColor=aMaskEdge;
    vMaskParams=aMaskParams;
  }
`;
const maskFragment = plasmaNoise + `
  varying vec4 vColorMask;
  varying vec4 vMaskParams;
  varying vec3 vPrimaryColor;
  varying vec3 vEdgeColor;
  varying vec3 vNormalEye, vEye, vLocal;
  varying vec2 vTex;
  uniform float uTime;
  void main(){
    gl_FragColor=vec4(0.);
    float age=clamp(vMaskParams.x,0.,1.);
    float hdrCore=vMaskParams.y;
    float mode=vMaskParams.z;
    float opacity=vMaskParams.w;
    float authoredMask=vColorMask.a*(0.55+0.45*vColorMask.r);
    float ndv=clamp(abs(dot(normalize(vNormalEye),normalize(vEye))),0.,1.);
    float fresnel=pow(1.-ndv, mode>4.5 && mode<5.5 ? 3.0 : 2.2);
    float fbmFlow=0.;
    float facetGlint=0.;
    float coreFactor=0.;
    float modeCut=1.;
    if(mode<0.5){
      // 0: vfx_thrust_lance - axial scroll along -vLocal.z, crisp hot spearhead, tail-to-tip erosion.
      vec2 flowUv=vec2(vTex.x*3.0,-vLocal.z*3.6-uTime*6.5);
      fbmFlow=fbm(flowUv);
      float spearTip=smoothstep(-0.48,-0.04,vLocal.z);
      float tailEat=smoothstep(-1.0+age*0.95,-0.65+age*0.95,vLocal.z);
      modeCut=tailEat;
      coreFactor=pow(clamp(spearTip*0.72+vColorMask.r*0.35+fbmFlow*0.25,0.,1.),2.8);
    }else if(mode<1.5){
      // 1: vfx_pillar_vortex - helical rising ionization, rooted base, wispy top fade.
      vec2 flowUv=vec2(vTex.x*2.0+vLocal.y*1.6-uTime*2.8,vLocal.y*2.5-uTime*3.8);
      fbmFlow=fbm(flowUv);
      float topFade=1.-smoothstep(0.76,1.0,vLocal.y);
      modeCut=topFade;
      coreFactor=pow(clamp(vColorMask.r*0.62+fbmFlow*0.44+(1.-vLocal.y)*0.22,0.,1.),3.2);
    }else if(mode<2.5){
      // 2: vfx_blossom_canopy - radial outward filigree, strictly translucent over actors.
      float rad=length(vLocal.xz);
      fbmFlow=fbm(vec2(rad*3.8-uTime*1.9,vTex.x*4.0+uTime*0.4));
      coreFactor=pow(clamp(vColorMask.r*0.58+fbmFlow*0.42,0.,1.),3.4);
    }else if(mode<3.5){
      // 3: vfx_shock_crown - sharp radial lip along outer ridge, clears swiftly from center.
      float rad=length(vLocal.xz);
      fbmFlow=fbm(vec2(vTex.x*5.0,rad*3.2-uTime*4.2));
      float lip=smoothstep(0.35,0.85,vColorMask.r);
      modeCut=smoothstep(age*0.72,age*0.72+0.26,rad);
      coreFactor=pow(clamp(lip*0.72+fbmFlow*0.36,0.,1.),3.0);
    }else if(mode<4.5){
      // 4: vfx_slash_crescent - razor-sharp leading edge glint with soft turbulent trailing sweep.
      fbmFlow=fbm(vec2(vTex.x*4.5-uTime*3.2,vLocal.z*3.0));
      coreFactor=pow(clamp(vColorMask.r,0.,1.),2.4)*0.85+fbmFlow*0.22;
    }else if(mode<5.5){
      // 5: vfx_dome_shield - optical translucent crystal shell (target inside remains 100% readable).
      vec2 cellUv=vec2(atan(vLocal.x,vLocal.z+0.00001)*2.4,vLocal.y*4.8);
      float n1=noise2(cellUv+vec2(uTime*0.35,-uTime*0.25));
      float n2=noise2(cellUv*2.3-vec2(uTime*0.45,uTime*0.3));
      fbmFlow=0.6*n1+0.4*n2;
      facetGlint=clamp(abs(n1-n2)*2.4,0.,1.);
      coreFactor=pow(fresnel,2.6)*0.85+pow(facetGlint,4.0)*0.45;
    }else{
      // 6: vfx_breath_cone - billowing cone flow along -vLocal.z, hot nozzle, soft skirt erosion.
      vec2 flowUv=vec2(vTex.x*3.8,-vLocal.z*3.4-uTime*5.6);
      fbmFlow=fbm(flowUv);
      float nozzle=smoothstep(-0.42,-0.02,vLocal.z);
      float skirt=smoothstep(-1.0,-0.72,vLocal.z);
      modeCut=skirt;
      coreFactor=pow(clamp(nozzle*0.70+vColorMask.r*0.38+fbmFlow*0.32,0.,1.),3.0);
    }
    float erodeCut=mix(0.06,0.94,pow(age,1.35));
    float field=fbmFlow*0.62+vColorMask.r*0.42+fresnel*0.16;
    float dissolve=mode>4.5 && mode<5.5 ? (1.-smoothstep(0.75,1.0,age)) : smoothstep(erodeCut,erodeCut+0.24,field)*modeCut;
    vec3 col=mix(vEdgeColor,vPrimaryColor,smoothstep(0.12,0.58,field));
    vec3 hotTip=mix(vPrimaryColor*1.15,vec3(1.0,0.97,0.90),0.65)*hdrCore;
    col=mix(col,hotTip,smoothstep(0.55,0.96,coreFactor));
    float bodyAlpha=mode>4.5 && mode<5.5
      ? (0.06+0.10*facetGlint+0.82*fresnel)
      : (0.28+0.48*dissolve+0.34*fresnel);
    float finalAlpha=clamp(opacity*authoredMask*dissolve*bodyAlpha,0.0,mode>1.5 && mode<2.5 ? 0.42 : 0.92);
    if(finalAlpha<0.002) discard;
    gl_FragColor=vec4(col,finalAlpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const MASK_MODES: Readonly<Record<Mask, number>> = {
  vfx_thrust_lance: 0,
  vfx_pillar_vortex: 1,
  vfx_blossom_canopy: 2,
  vfx_shock_crown: 3,
  vfx_slash_crescent: 4,
  vfx_dome_shield: 5,
  vfx_breath_cone: 6,
};

type ModelLease = Awaited<ReturnType<AssetLoader['acquireModel']>>;
type MaskLayerEntry = {
  mesh: THREE.InstancedMesh;
  lease: ModelLease;
  local: THREE.Matrix4;
  params: THREE.InstancedBufferAttribute;
  edge: THREE.InstancedBufferAttribute;
};

class MaskLayers {
  private readonly layers = new Map<Mask, MaskLayerEntry>();
  private readonly mat = new THREE.ShaderMaterial({
    vertexColors: true, vertexShader: maskVertex, fragmentShader: maskFragment,
    transparent: true, side: THREE.DoubleSide, forceSinglePass: true, depthWrite: false,
    blending: THREE.AdditiveBlending, toneMapped: true,
  });
  private readonly pose = new THREE.Object3D();
  private readonly tint = new THREE.Color();
  private readonly edgeTint = new THREE.Color();
  private disposed = false;
  private count = 0;
  envelope = 1;
  constructor(private readonly scene: THREE.Scene, time: THREE.IUniform) {
    this.mat.uniforms.uTime = time;
    this.mat.customProgramCacheKey = () => 'ds_vfx_masks_v3';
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
        const geometry = node.geometry.clone();
        const params = new THREE.InstancedBufferAttribute(new Float32Array(VFX_CAPS.masks * 4), 4);
        const edge = new THREE.InstancedBufferAttribute(new Float32Array(VFX_CAPS.masks * 3), 3);
        params.setUsage(THREE.DynamicDrawUsage);
        edge.setUsage(THREE.DynamicDrawUsage);
        geometry.setAttribute('aMaskParams', params);
        geometry.setAttribute('aMaskEdge', edge);
        const mesh = new THREE.InstancedMesh(geometry, this.mat, VFX_CAPS.masks);
        mesh.name = id;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.setColorAt(0, this.tint);
        mesh.count = 0;
        mesh.frustumCulled = false;
        mesh.renderOrder = 22;
        this.layers.set(id, { mesh, lease, local: node.matrixWorld.clone(), params, edge });
        this.scene.add(mesh);
      });
    } catch (cause) {
      for (const { mesh } of this.layers.values()) {
        mesh.removeFromParent();
        mesh.geometry.dispose();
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
  add(id: Mask, x: number, y: number, z: number, yaw: number, size: number, color: number, opacity: number,
    height = size, age = 0, hdrCore = 1.35, edgeColor?: number) {
    const layer = this.layers.get(id);
    if (!layer || this.count >= VFX_CAPS.masks || opacity <= 0) return;
    this.count++;
    const { mesh, local, params, edge } = layer;
    const obj = this.pose;
    obj.position.set(x, y, z);
    obj.rotation.y = yaw;
    obj.scale.set(size, height, size);
    obj.updateMatrix();
    obj.matrix.multiply(local);
    const idx = mesh.count++;
    mesh.setMatrixAt(idx, obj.matrix);
    this.tint.setHex(color);
    mesh.setColorAt(idx, this.tint);
    if (edgeColor !== undefined) this.edgeTint.setHex(edgeColor);
    else this.edgeTint.copy(this.tint).multiplyScalar(0.26);
    params.setXYZW(idx, clamp(age), hdrCore, MASK_MODES[id], clamp(opacity * this.envelope));
    edge.setXYZ(idx, this.edgeTint.r, this.edgeTint.g, this.edgeTint.b);
  }
  flush() {
    for (const { mesh, params, edge } of this.layers.values()) {
      mesh.visible = mesh.count > 0;
      if (!mesh.visible) continue;
      upload(mesh.instanceMatrix, mesh.count);
      upload(mesh.instanceColor!, mesh.count);
      upload(params, mesh.count);
      upload(edge, mesh.count);
    }
  }
  dispose() {
    this.disposed = true;
    for (const { mesh, lease } of this.layers.values()) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
      mesh.dispose();
      lease.release();
    }
    this.layers.clear();
    this.mat.dispose();
  }
}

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
const decimalCount = /^\d+$/;
function orbitParameters(e: RenderVfxEvent, time: number, elapsed: number,
  out: { count: number; radius: number; phase: number; blade: number }) {
  const label = e.label?.trim() ?? '';
  const numeric = decimalCount.test(label);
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
  out.count = count;
  out.radius = radius;
  out.phase = phase;
  out.blade = blade > 0 ? blade : .45;
  return out;
}
const durations: Record<string, number> = {
  core_ember: .68, core_meteor: 1.6, core_rain: 3.5, core_icelance: .46, core_tidebolt: .44,
  core_orbitblades: 4, core_gravity: 2.35, core_frostnova: .9, core_thunderpillar: .72,
  core_chainlightning: .26, vaporize: .68, melt: .58, melt_shatter: .64, freeze: .48, shatter: .58,
  electro_charged: .28, overload: .62, superconduct: .58, cataclysm_thermal_nova: .99,
  cataclysm_plasma_storm: .94, cataclysm_absolute_zero: 2.64, cataclysm_prism_annihilation: .92,
  astral_colossus_fusion: .75, fusion_channel: 1, boss_part_break: .85, poise_break: .65,
  magma_erupt: .55, chest_open: .60, loot_magnet: .22, player_hurt: .18,
  boss_spawn: .95, boss_phase_shift: .72, boss_slam: .52, troll_slam: .42, boss_beam: .36,
  boss_ring: .54, boss_poise_recover: .44, affix_frozen: .45, affix_molten: .42,
  affix_molten_death: .56, affix_arcane: .32, affix_shielded: .55, affix_berserk: .48,
  affix_vampiric: .30, elite_spawn: .50, boar_charge: .34,
};
const priority = (kind: string) => kind.startsWith('cataclysm_') || kind.includes('fusion')
  || kind.includes('break') || kind === 'breath'
  || kind === 'boss_spawn' || kind === 'boss_phase_shift' ? 2 : durations[kind] ? 1 : 0;
const shapes = { circle: 0, ring: 1, line: 2, cone: 3 };
type Burst = {
  event: RenderVfxEvent | null; age: number; kind: string; life: number; rank: number;
  activeKey?: string;
};
type Project = (x: number, y: number, z: number) => { visible: boolean };
const shapeOrder = (a: RenderLootDropSnapshot, b: RenderLootDropSnapshot) => lootProfile(b).glyph - lootProfile(a).glyph;
const defaultElement = new Map<string, DamageType>([
  ['core_ember','fire'], ['core_meteor','fire'], ['core_icelance','ice'], ['core_frostnova','ice'],
  ['core_orbitblades','ice'], ['core_tidebolt','water'], ['core_rain','water'], ['core_chainlightning','lightning'],
  ['core_thunderpillar','lightning'], ['sum_imp','fire'], ['sum_skelmage','lightning'], ['sum_turret','lightning'],
  ['sum_golem','physical'], ['core_gravity','arcane'], ['breath','fire'], ['magma_erupt','fire'],
  ['affix_frozen','ice'], ['affix_molten','fire'], ['affix_molten_death','fire'], ['affix_arcane','arcane'],
  ['affix_shielded','water'], ['affix_berserk','fire'], ['affix_vampiric','dark'],
]);

type WarningTiming = { frame: number; tick: number; progress: number; duration: number | undefined };
const newWarningTiming = (): WarningTiming => ({ frame: 0, tick: 0, progress: 0, duration: undefined });

/** Particle integration and draw history are client-only and never advance combat. */
export class VfxManager {
  readonly heatWaves = new Float32Array(16);
  private waveIndex = 0;
  private readonly particles: ParticleField;
  private readonly lights: SpellLights;
  private readonly trails: Trails;
  private readonly threads: Batch;
  private readonly rain: Batch;
  private readonly lootMarks: Batch;
  private readonly foot: Batch;
  private footX = 0;
  private footZ = 0;
  private footPending = false;
  private inFriendlyField = false;
  private readonly exit = new THREE.Vector3(); // XZ centre, then radius for the ground shader.
  private readonly duplicateFields = new Map<string, number>();
  private readonly fieldPulses = new Map<string, number>();
  private rainBudget = 0;
  private gain = 1;
  private firing = false;
  private readonly warningTiming = new Map<string, WarningTiming>();
  private readonly freeWarningTiming = Array.from({ length: VFX_CAPS.telegraphs }, newWarningTiming);
  private warningFrame = 0;
  private readonly retireWarning = (record: WarningTiming, id: string) => {
    if (record.frame === this.warningFrame) return;
    this.warningTiming.delete(id);
    record.duration = undefined;
    this.freeWarningTiming.push(record);
  };
  private worldTick = 0;
  private arena: WorldSnapshot['arena'] = 'crypt';
  private readonly lastStaffPosBuf = { x: 0, y: 0, z: 0 };
  private readonly pendingStaffBuf = { x: 0, y: 0, z: 0, cast: 0, color: 0 };
  private readonly electricOriginScratch = { x: 0, y: 0, z: 0 };
  private hasLastStaffPos = false;
  private hasPendingStaff = false;
  private readonly launchOrigins = new Map<string, { sx: number; sy: number; sz: number; born: number }>();
  private previousShots = new Set<string>();
  private currentShots = new Set<string>();
  private auraMotes = 0;
  private auraRings = 0;
  private readonly auraQueue: RenderEntitySnapshot[] = [];
  private auraSortX = 0;
  private auraSortZ = 0;
  private readonly compareAuras = (a: RenderEntitySnapshot, b: RenderEntitySnapshot) => {
    const pa = a.kind === 'boss' ? 4 : a.freezeTint > 0 || a.shieldRatio > 0 ? 3 : a.isElite ? 2 : 1;
    const pb = b.kind === 'boss' ? 4 : b.freezeTint > 0 || b.shieldRatio > 0 ? 3 : b.isElite ? 2 : 1;
    if (pa !== pb) return pb - pa;
    const px = this.auraSortX, pz = this.auraSortZ;
    return ((a.x - px) ** 2 + (a.z - pz) ** 2) - ((b.x - px) ** 2 + (b.z - pz) ** 2);
  };
  private seed = 0;
  private frameDt = 0;
  private orbitIndex = 0;
  private readonly orbitScratch = { count: 0, radius: 0, phase: 0, blade: 0 };
  private readonly points: Batch;
  private readonly smoke: Batch;
  private readonly velocity: Batch;
  private readonly arcs: Batch;
  private readonly rings: Batch;
  private readonly gate: Batch;
  private readonly gateScratch = { fraction: 0, warning: false, rim: 0, edge: 0 };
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
  private readonly arcSeen = new Set<string>();
  private readonly shotPosScratch = { x: 0, y: 0, z: 0 };
  private readonly uniforms: Record<string, THREE.IUniform> = { uTime: { value: 0 }, uPixels: { value: 1 }, uWarningDpr: { value: 1 } };
  private t = 0;
  private lastTime = -1;
  private reduced = false;
  private baseDensity = 1;
  private tierDensityScale = 1;
  private density = 1;

  constructor(scene: THREE.Scene, textures: ReadonlyMap<string, THREE.Texture>,
    private readonly mobile: boolean, private readonly project: Project,
    private readonly shake: (amount: number, seconds: number) => void) {
    this.baseDensity = this.density = mobile ? .4 : 1;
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
    u.uExit = { value: this.exit };
    this.rain = new Batch(scene, mobile ? VFX_CAPS.mobile.rain : VFX_CAPS.desktop.rain, 'rain', u, rainVertex, rainFragment, 23, true);
    this.lootMarks = new Batch(scene, 2 * VFX_CAPS.loot, 'loot_marks', u, lootVertex, lootFragment, 33, true);
    this.points = new Batch(scene, caps.points, 'points_add', u, pointVertex, spriteFragment, 28, false, 1, true);
    this.smoke = new Batch(scene, VFX_CAPS.rings, 'points_norm', u, pointVertex, spriteFragment, 18, true, 1, true);
    this.points.material.defines.POINT_SPRITE = 1;
    this.smoke.material.defines.POINT_SPRITE = 1;
    this.velocity = new Batch(scene, caps.billboards, 'vel_quad', u, velocityVertex, spriteFragment, 27);
    this.arcs = new Batch(scene, VFX_CAPS.arcs, 'arc_ribbon', u, ribbonVertex, ribbonFragment, 30, false, 16);
    this.rings = new Batch(scene, VFX_CAPS.rings, 'ground_rune', u, groundVertex, groundFragment, 16);
    this.gate = new Batch(scene, 2, 'gate', u, gateVertex, gateFragment, 95, true, 1, false, true);
    this.beams = new Batch(scene, VFX_CAPS.rings, 'vert_beam', u, beamVertex, beamFragment, 20);
    this.warnings = new Batch(this.overlay, VFX_CAPS.telegraphs, 'warning', u, groundVertex, warningFragment, 100, true, 1, false, true);
    this.foot = new Batch(this.overlay, 1, 'mage_foot', u, groundVertex, footFragment, 110, true, 1, false, true);
    this.batches = [this.points, this.smoke, this.velocity, this.arcs, this.rings, this.gate, this.beams, this.threads,
      this.rain, this.lootMarks, this.foot];
  }

  loadMasks(assets: AssetLoader) { return this.layers.load(assets); }
  releaseWarningBindings() {
    this.particles.releaseBindings();
    this.foot.geometry.dispose();
    this.foot.material.dispose();
    this.warnings.geometry.dispose();
    this.warnings.material.dispose();
  }
  applySettings(settings: DeepReadonly<GameSettings>) {
    if (settings.reducedMotion && !this.reduced) {
      this.particles.reset();
      this.trails.reset();
      this.launchOrigins.clear();
      this.lights.reset();
      this.heatWaves.fill(0);
    }
    this.reduced = settings.reducedMotion;
    this.baseDensity = Math.min(this.mobile ? .4 : 1, settings.graphicsQuality === 'low' ? .35 :
      settings.graphicsQuality === 'medium' ? .7 : 1);
    this.density = this.baseDensity * this.tierDensityScale;
  }

  applyPerfTier(profile: TierProfile) {
    this.tierDensityScale = profile.vfxDensityScale;
    this.density = this.baseDensity * this.tierDensityScale;
    this.particles.setSmokeSizeScale(profile.tier >= 1 ? 0.80 : 1.0);
  }

  private readonly retireLaunch = (origin: { born: number }, uid: string) => {
    if (!this.currentShots.has(uid) || this.lastTime - origin.born >= .09) this.launchOrigins.delete(uid);
  };

  private readonly retirePulse = (tick: number, id: string) => {
    if (this.reduced || this.worldTick - tick > 10) this.fieldPulses.delete(id);
  };

  private readonly activateField = (event: RenderVfxEvent, key: string) => {
    if (!this.active.has(key)) this.allocate(event, key);
  };

  private releaseBurst(slot: Burst) {
    if (slot.event) this.seen.delete(slot.event);
    if (slot.activeKey !== undefined) this.active.delete(slot.activeKey);
    slot.activeKey = undefined;
    slot.event = null;
  }

  emit(event: RenderVfxEvent) {
    if (event.kind === 'core_rain_pulse' || event.kind === 'duo_permafrost_pulse') {
      if (event.fieldId && !this.reduced) this.fieldPulses.set(event.fieldId, this.worldTick);
      return;
    }
    // The active snapshot owns the entire lifetime of identified fields.
    if (event.fieldId && (event.kind === 'core_rain' || event.kind === 'duo_permafrost')) return;
    this.allocate(event);
  }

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
    // Portal, ice doubles and arena weather each have a single persistent renderer.
    if (kind.startsWith('portal_') || kind === 'leg_froststep' || kind === 'acid_rain_pulse') return;
    if (kind === 'blink') {
      this.hasPendingStaff = false;
      this.hasLastStaffPos = false;
      this.launchOrigins.clear();
    }
    const rank = activeKey !== undefined && kind !== 'chest' ? 2 : priority(kind);
    let slot: Burst | undefined;
    for (const candidate of this.bursts) {
      if (!candidate.event) { slot = candidate; break; }
      if (!slot && candidate.rank < rank) slot = candidate;
    }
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
    if (kind === 'magma_erupt') slot.life = Math.max(slot.life, .55);
    if (kind.startsWith('cataclysm_')) slot.life = Math.max(slot.life, durations[kind] ?? .94);
    if (!this.reduced && !this.mobile) {
      if (kind === 'boss_part_break') this.shake(.25, .25);
      else if (kind.startsWith('cataclysm_')) this.shake(.20, .22);
      else if (kind === 'boss_spawn') this.shake(.18, .20);
      else if (kind === 'astral_colossus_fusion') this.shake(.16, .22);
      else if (kind === 'poise_break' || kind === 'boss_phase_shift') this.shake(.16, .18);
      else if (kind === 'boss_slam') this.shake(.14, .16);
      else if (kind === 'magma_erupt') this.shake(.12, .16);
      else if (kind === 'player_hurt') this.shake(Math.min(.12, .05 + (event.scale || 1) * .06), .12);
    }
  }

  render(world: WorldSnapshot, interpolation: number, pixelHeight: number, frameDt?: number, renderer?: THREE.WebGLRenderer) {
    const now = (world.tick + clamp(interpolation)) / 60;
    const dt = Math.max(0, Math.min(.05, frameDt ?? (this.lastTime < 0 ? 0 : now - this.lastTime)));
    this.frameDt = dt;
    this.waveIndex = 0;
    this.heatWaves.fill(0);
    this.lastTime = now;
    this.t = this.reduced ? 0 : now;
    this.uniforms.uWarningDpr.value = renderer?.getPixelRatio() ?? 1;
    this.uniforms.uTime.value = this.t;
    this.uniforms.uPixels.value = pixelHeight * .5;
    for (const b of this.batches) b.count = 0;
    this.layers.begin();
    this.trails.begin();
    this.orbitIndex = 0;
    this.auraMotes = 0;
    this.auraRings = 0;
    this.arena = world.arena;
    this.worldTick = world.tick;
    this.lights.begin(world.player.x, world.player.z, dt, world.arena);
    this.portal(world.portal);
    const fx = this.footPending ? this.footX : world.player.x;
    const fz = this.footPending ? this.footZ : world.player.z;
    this.footPending = false;
    this.foot.push(fx, .012, fz, Math.max(.70, world.player.radius * 1.48), 0, 0, 0, 0,
      -1, 0, 0, 0, 0x53edff, 1, GOLD);
    // Reserve the first 240 billboard slots for actual missiles, regardless of particle density.
    const shots = world.projectiles;
    this.currentShots.clear();
    const staff = this.lastStaffPosBuf;
    for (const shot of shots) {
      this.currentShots.add(shot.uid);
      if (!this.reduced && !this.previousShots.has(shot.uid) && shot.kind === 'player' && this.hasLastStaffPos &&
          Math.hypot(shot.x - world.player.x, shot.z - world.player.z) <= 2.2) {
        this.launchOrigins.set(shot.uid, { sx: staff.x, sy: staff.y, sz: staff.z, born: now });
      }
    }
    this.launchOrigins.forEach(this.retireLaunch);
    const oldShots = this.previousShots;
    this.previousShots = this.currentShots;
    this.currentShots = oldShots;
    for (let i = 0; i < Math.min(shots.length, VFX_CAPS.fullProjectiles + VFX_CAPS.streaks); i++) {
      this.projectile(shots[i], i < VFX_CAPS.fullProjectiles);
    }
    this.selectLoot(world.lootDrops);
    this.current.clear();
    this.duplicateFields.clear();
    this.fieldPulses.forEach(this.retirePulse);
    this.tethers.length = 0;
    // The producer supplies four (centroid -> locked unit) endpoints while channeling.
    // Never infer or replace a missing participant by proximity.
    for (const e of world.activeEffects) {
      if (e.kind === 'fusion_channel' && e.endX !== null && e.endZ !== null) this.tethers.push(e);
    }
    if (this.tethers.length === 4) this.channel(this.tethers);
    let orbit = 0;
    let rainCount = 0;
    for (const e of world.activeEffects) {
      const kind = canonical(e.kind);
      if (kind === 'fusion_channel' || kind === 'leg_froststep' || kind === 'acid_rain_pulse') continue;
      let key: string;
      if (e.fieldId) key = kind + ':' + e.fieldId;
      else if (kind === 'core_orbitblades') key = 'orbit:' + orbit++;
      else {
        const signature = kind + '|' + (e.label ?? '') + '|' + e.x + '|' + e.y + '|' + e.z + '|' + e.yaw
          + '|' + (e.endX ?? '') + '|' + (e.endZ ?? '') + '|' + (e.element ?? '') + '|' + e.radius;
        const occurrence = this.duplicateFields.get(signature) ?? 0;
        this.duplicateFields.set(signature, occurrence + 1);
        key = signature + ':' + occurrence;
      }
      if (kind === 'core_rain' && !this.current.has(key)) rainCount++;
      this.current.set(key, e);
    }
    this.rainBudget = Math.min(this.reduced ? (this.mobile ? 12 : 18) : Math.ceil(150 * Math.max(.38, this.density)),
      Math.floor(this.rain.capacity / Math.max(1, rainCount)));
    for (const slot of this.active.values()) {
      const event = this.current.get(slot.activeKey!);
      if (!event) this.releaseBurst(slot);
      else if (slot.event !== event) {
        if (slot.event) this.seen.delete(slot.event);
        slot.event = event;
        this.seen.add(event);
      }
    }
    this.current.forEach(this.activateField);
    for (let rank = 2; rank >= 0; rank--) {
      for (const b of this.bursts) {
        if (!b.event || b.rank !== rank) continue;
        const age = b.age < 0 ? 0 : b.age + dt;
        const persistent = b.activeKey !== undefined;
        if (!persistent && age >= b.life) {
          this.releaseBurst(b);
          continue;
        }
        const e = b.event;
        this.inFriendlyField = b.kind.startsWith('core_') || b.kind === 'duo_permafrost'
          || b.kind === 'duo_aftershock' || b.kind.startsWith('cataclysm_');
        const exit = this.exit;
        const overlap = this.inFriendlyField && exit.z > 0
          ? clamp((exit.z + e.radius - Math.hypot(e.x - exit.x, e.z - exit.y)) / Math.max(1, e.radius)) : 0;
        this.gain = this.particles.gain = 1 - .74 * overlap;
        this.layers.envelope = this.gain;
        if (b.kind === 'core_rain' || b.kind === 'duo_permafrost') {
          this.weatherField(e, b.activeKey ?? b.kind);
        } else if (this.reduced && b.kind !== 'core_orbitblades') {
          this.staticEffect(e, b.kind, world);
        } else {
          if (b.kind === 'core_meteor' && b.age < .5 && age >= .5 && !this.mobile) this.shake(.22, .2);
          const delay = b.kind === 'core_meteor' ? .5 : b.kind === 'core_thunderpillar' ? .3 :
            b.kind.startsWith('cataclysm_') ? .14 : b.kind === 'core_gravity' && !persistent ? 1.8 : 0;
          this.firing = b.age < delay && age >= delay;
          const elapsed = age - delay;
          if (!this.reduced) this.layers.envelope *= Math.min(clamp((elapsed+.012)/.079),
            persistent ? 1 : clamp((b.life-age)/.14));
          if (elapsed >= 0 && b.kind !== 'chest' && !this.reduced)
            this.energy(e, b.kind, elapsed, persistent);
          this.effect(e, b.kind, persistent ? age : Math.min(age, b.life), b.life, world, persistent);
        }
        b.age = age;
        this.inFriendlyField = false;
        this.gain = this.particles.gain = 1;
        this.layers.envelope = 1;
      }
    }
    // Loot uses its own bounded draw. Aura particles only spend the remaining budget.
    this.loot();
    this.aura(world.player, true);
    this.auraQueue.length = 0;
    for (const actor of world.entities) {
      if (actor.shieldRatio > 0 || actor.freezeTint > 0
        || (actor.kind === 'boss' && actor.animState === 'stagger')
        || (actor.faction === 'enemy' && actor.auras && actor.auras.length > 0)) {
        this.auraQueue.push(actor);
      }
    }
    if (this.auraQueue.length > 1) {
      this.auraSortX = world.player.x;
      this.auraSortZ = world.player.z;
      this.auraQueue.sort(this.compareAuras);
    }
    for (const actor of this.auraQueue) {
      this.aura(actor, this.auraRings < 16 && this.rings.count < this.rings.capacity);
    }
    // Decorative wakes may exhaust the remaining particles, never the other way around.
    if (!this.reduced) for (let i = 0; i < Math.min(shots.length, VFX_CAPS.fullProjectiles); i++) this.wake(shots[i]);
    if (this.hasPendingStaff) {
      const { x, y, z, cast, color } = this.pendingStaffBuf;
      this.point(x, y, z, .20 + .16 * cast, STAR, color, .56 + .34 * cast);
      this.point(x, y, z, .28 + .14 * cast, GLOW, color, .42 + .30 * cast);
      this.lights.offer(x, y, z, color, 2.2 + 4.4 * cast, 3.6, 18);
    }
    this.hasPendingStaff = false;
    this.trails.finish();
    if (!this.reduced) this.particles.step(dt, renderer);
    this.lights.end();
    for (const b of this.batches) b.flush();
    this.layers.flush();
  }

  /** Refill the same 96 GPU slots for every extra page, over the completed colour buffer. */
  renderWarnings(renderer: THREE.WebGLRenderer, camera: THREE.Camera, warnings: readonly RenderTelegraphSnapshot[]) {
    this.warnings.count = 0;
    // A paused redraw can remove a warning without advancing the simulation tick.
    this.warningFrame++;
    if (!warnings.length && !this.foot.count) {
      this.warningTiming.forEach(this.retireWarning);
      return;
    }
    this.uniforms.uWarningDpr.value = renderer.getPixelRatio();
    const clear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      for (let base = 0; base < Math.max(1, warnings.length); base += this.warnings.capacity) {
        this.foot.object.visible = this.foot.count > 0 && base + this.warnings.capacity >= warnings.length;
        this.warnings.count = 0;
        for (let i = base; i < Math.min(warnings.length, base + this.warnings.capacity); i++) {
          const w = warnings[i];
          const progress = clamp(w.progress);
          let timing = this.warningTiming.get(w.id);
          if (!timing) {
            timing = this.freeWarningTiming.pop() ?? newWarningTiming();
            this.warningTiming.set(w.id, timing);
          } else if (progress > timing.progress && this.worldTick > timing.tick) {
            timing.duration = (this.worldTick - timing.tick) / (progress - timing.progress);
          }
          timing.frame = this.warningFrame;
          timing.tick = this.worldTick;
          timing.progress = progress;
          const contact = w.sourceKind === 'contact', muzzle = w.sourceKind === 'projectile';
          const remaining = (1 - progress) * (timing.duration ?? (contact ? 60 : 90));
          const urgency = clamp(1 - remaining / (contact ? 12 : 18));
          const kind = muzzle ? 4 : shapes[w.shape];
          const radius = muzzle ? .34 : w.radius;
          const length = muzzle ? Math.min(1.2, Math.max(.8, w.length || 1)) : w.length;
          const halfAngle = w.angleDeg * Math.PI / 360;
          this.warnings.push(w.x, .05, w.z, radius, w.yaw, length, w.innerRadius, halfAngle,
            kind, progress, +contact, urgency, w.color, 1);
        }
        this.warnings.flush();
        renderer.render(this.overlay, camera);
      }
    } finally { renderer.autoClear = clear; }
    this.warningTiming.forEach(this.retireWarning);
  }

  private weatherField(e: RenderVfxEvent, key: string) {
    const { x, z } = e, pool = e.kind === 'duo_permafrost';
    const r = e.radius || (pool ? 3 : 4.5);
    const element = e.element ?? 'water';
    const [primary, core] = palette[element];
    const pulse = e.fieldId ? this.fieldPulses.get(e.fieldId) : undefined;
    const glint = pulse === undefined ? 0 : .16 * clamp(1 - (this.worldTick - pulse) / 10);
    this.ring(x, z, r, pool ? 0xa1e6ef : primary, pool ? WINTER_EDGE : RAIN_EDGE, (pool ? .65 : .30) + glint);
    if (pool) return;
    // Cycle, position and splash share a stable seed. No combat RNG or frame-dependent emission.
    let seed = 0;
    for (let i = 0; i < key.length; i++) seed = (Math.imul(seed, 31) + key.charCodeAt(i)) | 0;
    const material = element === 'fire' ? 1 : element === 'ice' ? 2 : element === 'lightning' ? 3 : 0;
    for (let i = 0; i < this.rainBudget; i++) {
      const index = (seed & 65535) + i * 17;
      const cycle = this.t * (1.72 + .32 * scatter(index)) + scatter(index + 1);
      const sample = index + Math.floor(cycle) * 97;
      const phase = fract(cycle);
      const angle = TAU * scatter(sample + 2), distance = r * Math.sqrt(scatter(sample + 3)) * .96;
      const sx = x + Math.cos(angle) * distance, sz = z + Math.sin(angle) * distance;
      const damp = this.exit.z && (sx - this.exit.x) ** 2 + (sz - this.exit.y) ** 2 <= this.exit.z ** 2 ? .24 : 1;
      const q = scatter(sample + 4), splash = !this.reduced && phase >= .66;
      const t = this.reduced ? .20 + .74 * phase : splash ? (phase - .66) / .34 : phase / .66;
      this.rain.push(sx, .06, sz, t, 5.4 + 2.2 * q, 1.9 + 1.35 * q, 0, 0, +splash, material,
        q * 2 - 1, 0, material === 0 ? 0x8be6ff : primary, (.84 + glint + q * .14) * damp,
        material === 0 ? 0xf2fbff : core);
    }
    if (!this.reduced && this.frameDt > 0) {
      const mistN = Math.floor(this.frameDt * 12 * Math.max(.4, this.density) + scatter(++this.seed));
      const dampCenter = this.exit.z && (x - this.exit.x) ** 2 + (z - this.exit.y) ** 2 <= this.exit.z ** 2 ? .24 : 1;
      for (let i = 0; i < mistN; i++) {
        const q = scatter(++this.seed), a = TAU * scatter(this.seed + 3), d = r * Math.sqrt(scatter(this.seed + 5)) * .88;
        const px = x + Math.cos(a) * d, pz = z + Math.sin(a) * d;
        this.particles.spawnAt(px, .18 + q * .35, pz,
          Math.cos(a) * .35 - .25, .65 + q * .55, Math.sin(a) * .35 - .12,
          1.4, -.55, 2.2, .52 + q * .36, .68 + q * .34, 1.65 + q * .45,
          0xdbf6ff, material === 0 ? 0x62c4eb : primary, 0x183c59, SMOKE, a, (q - .5) * 1.1, .22 * dampCenter);
      }
    }
  }

  private point(x: number, y: number, z: number, size: number, tex: number, color: number, alpha = 0.85) {
    const pool = tex === SMOKE ? this.smoke : this.points;
    pool.push(x, y, z, size, 0, 0, 0, 0, tex, 0, 0, 0, color, Math.min(.92, alpha) * this.gain);
  }
  private streak(x: number, y: number, z: number, vx: number, vy: number, vz: number,
    width: number, length: number, tex: number, color: number, alpha = 0.85, anchor = 0) {
    this.velocity.push(x, y, z, length, vx, vy, vz, 0, tex, width, anchor, 0, color, Math.min(.92, alpha) * this.gain);
  }
  private arc(x: number, y: number, z: number, ex: number, ey: number, ez: number,
    color: number, opacity = 1, width = .34, seed = 1) {
    if (this.arcs.count === this.arcs.capacity) {
      // A short, non-animated centreline is cheaper than dropping an entire connection.
      const dx = ex - x, dy = ey - y, dz = ez - z;
      const length = Math.hypot(dx, dy, dz);
      if (length > .01) this.streak((x + ex) / 2, (y + ey) / 2, (z + ez) / 2,
        dx, dy, dz, Math.max(.13, width), length, ARC, color, opacity);
      return;
    }
    this.arcs.push(x, y, z, width, ex, ey, ez, 0, seed * 3.67, 1, 0, 0, color, opacity * this.gain, 0xffffff);
  }
  private ring(x: number, z: number, radius: number, color: number, mode = SIGIL, opacity = .7, yaw = 0, progress = 0, height = .05) {
    this.rings.push(x, height, z, Math.max(.01, radius), yaw, 0, +this.inFriendlyField, 0, mode, progress, 0, 0, color, opacity);
  }
  private beam(x: number, z: number, h: number, w: number, color: number, opacity: number, tier = 0, angle = 0) {
    for (let i = 0; i < 2; i++) {
      this.beams.push(x, .05, z, h, 0, 0, 0, 0, angle + Math.PI * (.25 + .5 * i), w * 2,
        tier, +this.reduced, color, opacity * this.gain);
    }
  }

  private shotPosition(s: RenderProjectileSnapshot) {
    const origin = this.launchOrigins.get(s.uid);
    if (!origin) return s;
    const t = clamp((this.lastTime - origin.born) / .09);
    const blend = t * t * (3 - 2 * t);
    const out = this.shotPosScratch;
    out.x = origin.sx + (s.x - origin.sx) * blend;
    out.y = origin.sy + (s.y - origin.sy) * blend;
    out.z = origin.sz + (s.z - origin.sz) * blend;
    return out;
  }

  private projectile(s: RenderProjectileSnapshot, full: boolean) {
    const hostile = s.kind === 'enemy' || s.kind === 'boss' || s.kind === 'environment';
    const [primary, core, tex] = palette[s.element ?? 'arcane'];
    const r = Math.max(.085, s.radius * s.scale);
    const color = hostile ? 0xff3824 : s.element ? primary : s.color;
    const tipCore = hostile ? 0xffdcc4 : tex === FIRE ? 0xffe29e : tex === ICE ? 0xeefcff : tex === WATER ? 0xdff8ff : core;
    const { vx, vz } = s;
    const { x, y, z } = this.shotPosition(s);
    const launching = this.launchOrigins.has(s.uid);
    const trailW = hostile ? r * 1.9 : tex === FIRE ? r * 2.35 : tex === ICE ? r * 1.55 : tex === WATER ? r * 2.45 : r * 2.0;
    const trailLen = hostile ? 1.05 : tex === ICE ? 1.85 : tex === FIRE ? 1.75 : tex === WATER ? 1.65 : 1.35;
    const fresh = !this.reduced && this.trails.add(s.uid, x, y, z, trailW, color, tipCore, full,
      launching ? undefined : x - vx * .025, launching ? undefined : z - vz * .025, 6, trailLen);
    if (!full) {
      this.streak(x, y, z, vx, 0, vz, r * 1.3, r * 2.3, GLOW, color, .82, .25);
      return;
    }
    if (hostile) {
      // Dark-rimmed crimson danger silhouette so hostile bolts never blend into allied fire/ice/water spells.
      this.point(x, y, z, r * 2.5, SMOKE, 0x3b090e, .55);
      this.streak(x, y, z, vx, 0, vz, r * 2.2, r * 3.1, GLOW, 0xff3824, .86, .25);
      this.point(x, y, z, r * 1.45, STAR, 0xffdcc4, .84);
      this.lights.offer(x, Math.max(.84, y), z, 0xff3824, 3.2, 3.6, 16);
      return;
    }
    if (tex === FIRE) {
      // Sculpted incandescent ember comet: bright white-gold core + fiery directional flare.
      this.streak(x, y, z, vx, 0, vz, r * 2.35, r * 4.5, FIRE, 0xff622e, .94, .36);
      this.point(x, y, z, r * 2.4, FIRE, 0xff7030, .90);
      this.point(x, y, z, r * 1.48, STAR, 0xfff6cc, .95);
    } else if (tex === ICE) {
      // Razor-sharp crystalline ice lance: elongated needle silhouette + cold diamond glint.
      this.streak(x, y, z, vx, 0, vz, r * 1.35, r * 4.5, ICE, 0xb9f3ff, .92, .44);
      this.point(x, y, z, r * 1.28, ICE, 0xffffff, .92);
    } else if (tex === WATER) {
      // Fluid hydro-bolt with luminous aqua sheen.
      this.streak(x, y, z, vx, 0, vz, r * 2.1, r * 3.4, WATER, 0x50c7ff, .84, .30);
      this.point(x, y, z, r * 1.48, WATER, 0xdff8ff, .88);
    } else {
      this.streak(x, y, z, vx, 0, vz, r * 1.6, r * 2.6, tex === ARC ? STAR : tex, color, .84, .25);
      this.point(x, y, z, r * 1.45, tex === ARC ? STAR : GLOW, tipCore, .82);
    }
    const lightInt = tex === FIRE ? 5.2 : tex === ICE ? 4.4 : 4.0;
    const lightDist = tex === FIRE ? 4.5 : 4.2;
    this.lights.offer(x, Math.max(.84, y), z, color, lightInt, lightDist, 21);
    if (fresh && !this.reduced) {
      this.particles.spawnAt(x, y, z, vx * .08, .18, vz * .08, 1.4, 0, 0, .06, .42, .12,
        tipCore, color, tex === FIRE ? 0x5c1208 : tex === ICE ? 0x123e5c : 0x0e3463, GLOW, 0, 0, .68);
    }
  }

  private wake(s: RenderProjectileSnapshot) {
    const hostile = s.kind === 'enemy' || s.kind === 'boss' || s.kind === 'environment';
    const [primary, core, tex] = palette[s.element ?? 'arcane'];
    const { vx, vz } = s;
    const { x, y, z } = this.shotPosition(s);
    if (!hostile) {
      const yaw = Math.atan2(-vx, -vz);
      if (tex === FIRE) {
        this.layers.add(LANCE, x, y, z, yaw, .68, 0xff681e, .92, .68, .12, 1.85, 0x6e1005);
      } else if (tex === ICE) {
        this.layers.add(LANCE, x, y, z, yaw, .74, 0x8eeeff, .90, .74, .10, 1.76, 0x0d3659);
      } else if (tex === WATER) {
        this.layers.add(LANCE, x, y, z, yaw, .48, 0x3dbdff, .74, .48, .16, 1.46, 0x0e3463);
        // Fluid concentric ripple wake projected softly along the ground under flying hydro bolts.
        if (this.rings.count < this.rings.capacity - 12) {
          this.ring(x, z, Math.max(.38, s.radius * s.scale * 2.4), 0x50c7ff, RIPPLE, .34, yaw, 0, .048);
        }
      }
    }
    if (!this.frameDt) return;
    const rate = hostile ? 10 : tex === FIRE ? 14 : tex === ICE ? 12 : tex === WATER ? 10 : 12;
    const n = Math.floor(this.frameDt * rate * this.density + scatter(++this.seed));
    const edge = hostile ? 0x4a0b10 : tex === FIRE ? 0x5c1208 : tex === ICE ? 0x123e5c : tex === WATER ? 0x0e3463 : 0x221048;
    const mid = hostile ? 0xff3824 : primary;
    const size = hostile ? .08 : tex === FIRE ? .09 : tex === ICE ? .07 : .08;
    for (let i = 0; i < n; i++) {
      const q = scatter(++this.seed), f = .035 * q;
      const side = (scatter(this.seed + 7) < .5 ? -1 : 1) * (.03 + .04 * q);
      const speed = Math.hypot(vx, vz) || 1;
      const sx = -vz / speed * side, sz = vx / speed * side;
      this.particles.spawnAt(x - vx * f + sx, y, z - vz * f + sz,
        -vx * .06 + sx * 3.5, .42 + q * .95, -vz * .06 + sz * 3.5,
        2.6, 1.6, 3.2, .12 + q * .12, size, .025,
        hostile ? 0xffdcc4 : core, mid, edge,
        tex === WATER ? GLOW : tex, q * TAU, 3.0, .54);
    }
  }

  playerFoot(x: number, z: number) {
    this.footX = x;
    this.footZ = z;
    this.footPending = true;
  }

  private portal(portal: WorldSnapshot['portal']) {
    const { x, z } = portal, r = portal.radius || 3.2;
    this.exit.set(x, z, portal.active ? r : 0);
    if (!portal.active) return;
    const { fraction, warning, rim, edge } = gateState(portal, this.gateScratch);
    // Keep the centre clear at standing height. The jambs sit inside the far edge.
    this.gate.push(x, .05, z, r, 0, 0, 0, 0, 0, fraction, +warning, +this.reduced, rim, .98, edge);
    this.gate.push(x, .055, z - r * .62, r * 1.08, 0, 5.35, 0, 0, 1, fraction, +warning, +this.reduced, rim, 1, edge);
    if (!warning && !this.reduced) this.lights.offer(x, 1.7, z - r * .62, rim, 5 + 3 * fraction, 4.6, 100);
  }

  actorFx(kind: 'step' | 'soul' | 'tear' | 'staff' | 'rift' | 'star', x: number, y: number, z: number,
    color: number, dx = 0, dz = 0) {
    if (this.reduced) return;
    const q = scatter(++this.seed), a = q * TAU;
    const mist = kind === 'step', trail = kind === 'tear', pulse = kind === 'staff', rift = kind === 'rift';
    const [dust, dustEdge] = dustColors[this.arena];
    const n = mist ? 2 : rift ? 4 : 1;
    for (let i = 0; i < n; i++) {
      const angle = a + i * 2.4, size = mist ? .16 : pulse ? .34 : trail ? .30 : .16 + .12 * q;
      const drift = rift ? 1.6 : mist ? .72 : pulse ? .05 : .48;
      this.particles.spawnAt(x, Math.max(.055, y), z, Math.cos(angle) * drift + dx * (trail ? 1.8 : .18),
        mist ? .44 : pulse ? .05 : rift ? 1.6 + q : .9 + q * 1.6, Math.sin(angle) * drift + dz * (trail ? 1.8 : .18),
        trail ? 4 : 1.35, rift ? 4.8 : mist ? -.35 : -1, mist ? 1.1 : pulse ? 0 : 2.1,
        pulse ? .10 : trail ? .26 : mist ? .38 : .42 + .26 * q, size, mist ? .34 : .035,
        mist ? dust : 0xfff3d1, mist ? dust : color, mist ? dustEdge : 0x261a42, mist ? SMOKE : pulse || trail ? GLOW : STAR,
        angle, q * 4 - 2, mist ? .15 : pulse ? .58 : .82);
    }
  }

  staffOrb(x: number, y: number, z: number, cast: number, color = 0xe8a848) {
    const last = this.lastStaffPosBuf, pending = this.pendingStaffBuf;
    last.x = pending.x = x;
    last.y = pending.y = y;
    last.z = pending.z = z;
    pending.cast = cast;
    pending.color = color;
    this.hasLastStaffPos = this.hasPendingStaff = true;
  }

  private helix(x: number, z: number, r: number, h: number, color: number, core: number,
    count: number, turns: number, opacity: number) {
    for (let i = 0; i < count; i++) {
      const sign = i % 2 ? -1 : 1;
      this.threads.push(x, .08, z, r, 0, h, 0, 0, TAU * i / count, turns * TAU * sign, sign * 1.92,
        Math.min(.26, .095 + r * .075), color, opacity, core);
    }
  }

  private energy(e: RenderVfxEvent, kind: string, elapsed: number, persistent: boolean) {
    if (kind.endsWith('_pulse') || kind === 'core_gravity_collapse') return;
    if (kind === 'fusion_consume' || kind === 'loot_magnet' || kind === 'player_hurt') return;
    const { x, z } = e;
    const tri = kind.startsWith('cataclysm_'), meteor = kind === 'core_meteor', flash = kind === 'core_thunderpillar';
    const tap = kind === 'impact' || kind === 'crit' || kind === 'cast', healing = kind === 'heal';
    const arc = kind === 'core_chainlightning' || kind === 'electro_charged';
    const fusion = kind === 'astral_colossus_fusion';
    const color = kind === 'cataclysm_absolute_zero' || kind === 'shatter' || kind === 'freeze' || kind === 'affix_frozen' ? FROST :
      kind === 'cataclysm_plasma_storm' || arc || flash ? VIOLET :
      kind === 'cataclysm_thermal_nova' || kind === 'overload' || meteor || kind === 'magma_erupt' || kind === 'affix_molten' || kind === 'affix_molten_death' ? 0xff6326 :
      kind === 'superconduct' ? 0x63e3db : kind === 'cataclysm_prism_annihilation' || kind === 'chest_open' ? GOLD :
      fusion || kind === 'blink' || kind === 'shield' || kind === 'affix_shielded' ? CYAN : healing ? 0x49ff98 :
      kind === 'boss_spawn' || kind === 'boss_phase_shift' || kind === 'boss_slam' || kind === 'boss_ring' || kind === 'affix_berserk' ? 0xd93829 :
      kind === 'cast' ? GOLD : e.color || palette[e.element ?? defaultElement.get(kind) ?? 'arcane'][0];
    const power = kind === 'cataclysm_prism_annihilation' ? 64
      : kind === 'cataclysm_thermal_nova' || kind === 'cataclysm_plasma_storm' ? 56
      : kind === 'cataclysm_absolute_zero' ? 46
      : meteor ? 34 : fusion ? 28 : flash ? 26 : kind === 'overload' || kind === 'chest_open' ? 22
      : kind === 'magma_erupt' || kind === 'boss_phase_shift' || kind === 'boss_spawn' ? 20
      : kind === 'core_frostnova' || kind === 'shatter' || kind === 'superconduct' ? 15
      : kind === 'melt' || kind === 'melt_shatter' ? 14
      : kind === 'core_ember' || kind === 'vaporize' || kind === 'core_chainlightning' ? 11
      : kind === 'electro_charged' ? 10 : kind === 'core_icelance' ? 9 : kind === 'core_tidebolt' ? 8
      : kind === 'freeze' ? 7.5 : kind === 'core_rain' ? 6.5 : tap ? 5.5 : 12;
    const radius = tap ? .56 : Math.min(4.5, Math.max(.62, e.radius));
    if (elapsed < .37) {
      const decay = kind === 'cataclysm_absolute_zero' ? 5.5 : tri ? 6.5 : meteor ? 7 : flash ? 10 : kind === 'core_frostnova' ? 11 : 12;
      const fade = Math.exp(-elapsed * decay);
      const heatSource = meteor || kind === 'overload' || kind === 'duo_aftershock' || kind === 'cataclysm_thermal_nova'
        || kind === 'cataclysm_prism_annihilation' || kind === 'magma_erupt' || kind === 'boss_part_break'
        || kind === 'poise_break' || kind === 'astral_colossus_fusion' || kind === 'boss_phase_shift'
        || kind === 'boss_slam' || kind === 'affix_molten_death';
      if (this.gain > .8 && this.waveIndex < this.heatWaves.length && heatSource) {
        const u = elapsed / .37;
        this.heatWaves[this.waveIndex++] = x;
        this.heatWaves[this.waveIndex++] = z;
        this.heatWaves[this.waveIndex++] = radius * (1 - (1 - u) ** 3) * .86;
        this.heatWaves[this.waveIndex++] = .14 * (1 - u);
      }
      const dist = kind === 'cataclysm_prism_annihilation' ? 10 : tri ? 9.5 : meteor ? 8.5 : flash ? 7.2 : tap ? 3.8 : 5.6;
      this.lights.offer(x, tri ? 2 : meteor ? 1.82 : 1.15, z, color, power * fade * this.gain, dist,
        tri ? 80 : meteor ? 60 : flash ? 52 : tap ? 20 : 42);
      if (arc && e.endX !== null && e.endZ !== null)
        this.lights.offer(e.endX, .85, e.endZ, VIOLET, 11 * fade, 5.0, 36);
      const heavyAoE = tri || meteor || kind === 'overload' || kind === 'duo_aftershock'
        || kind === 'boss_part_break' || kind === 'poise_break' || kind === 'sum_golem';
      if (heavyAoE && (!persistent || elapsed < .22))
        this.ring(x, z, radius * (.15 + .85 * (1 - (1 - clamp(elapsed / .31)) ** 3)), color, BLAST,
          .62 * (1 - clamp(elapsed / .32)));
    }
    const dedicated = torsoBursts.has(kind) || arc || meteor || flash || tri || kind === 'core_frostnova'
      || kind === 'core_gravity' || kind === 'core_rain' || kind === 'core_orbitblades' || kind === 'impact'
      || kind === 'unit_death' || kind === 'chest_open' || kind === 'magma_erupt'
      || kind === 'blink' || kind === 'cast' || kind.startsWith('boss_') || kind.startsWith('affix_')
      || kind === 'troll_slam' || kind === 'boar_charge' || kind === 'elite_spawn';
    if (!this.firing || dedicated) return;
    const height = Math.max(.26, e.y);
    const hot = 0xfff1c0;
    this.particles.spawnAt(x, height, z, 0, .14, 0, 0, 0, 0, .06 + scatter(++this.seed) * .03,
      tap ? .72 : 1.05, .16, 0xffffff, hot, color, GLOW, 0, 0, .62);
    const count = Math.ceil((tap ? 6 : 14) * this.density);
    for (let i = 0; i < count; i++) {
      const q = scatter(++this.seed), a = i * 2.399963 + q * .74;
      const speed = (tap ? 3.4 : 5.8 + radius * 1.4) * (.34 + .66 * q);
      this.particles.spawnAt(x, height, z, Math.cos(a) * speed, 1.6 + 5.0 * scatter(this.seed + 2), Math.sin(a) * speed,
        2.6, 15.0, 2.4, .24 + q * .42, .13 + .14 * q, .035, hot, color, 0x351327, i % 3 ? GLOW : STAR, a, 2 - 4 * q, .86);
    }
  }

  private selectLoot(drops: readonly RenderLootDropSnapshot[]) {
    const selected = this.selected;
    selected.length = 0;
    for (const d of drops) {
      if (!this.project(d.x, 0, d.z).visible) continue;
      if (d.rarity || d.kind === 'equipment' || d.kind === 'module') {
        const profile = lootProfile(d);
        if (profile.height > 0) selected.push(d);
        // Keep one point sprite per drop so dense piles stay bounded past the column cap.
        const bob = this.reduced ? 0 : .05 * Math.sin(this.t * 3.8 + d.x * 2 + d.z);
        this.point(d.x, .24 + bob, d.z, Math.max(.52, profile.width * 1.12), STAR, profile.color, .95);
        if (profile.height > 0 && this.rings.count < 16) {
          this.ring(d.x, d.z, .42 + profile.glyph * .06, profile.color, RIPPLE, .42);
        } else if (profile.height === 0 && this.rings.count < 8) {
          this.ring(d.x, d.z, .32, profile.color, PLAIN, .56);
        }
      } else {
        const bob = this.reduced ? 0 : .06 * Math.sin(this.t * 4.5 + d.x * 2.1 + d.z * 1.7);
        if (d.kind === 'xp') {
          this.point(d.x, .28 + bob, d.z, .68, GLOW, 0x2df5c8, .80);
          this.point(d.x, .30 + bob, d.z, .40, STAR, 0xeafffa, .95);
        } else if (d.kind === 'gold') {
          this.point(d.x, .26 + bob, d.z, .58, GLOW, 0xffbe3b, .78);
          this.point(d.x, .28 + bob, d.z, .36, STAR, 0xfff7d6, .95);
        } else {
          this.point(d.x, .28 + bob, d.z, .64, GLOW, 0xb678ff, .80);
          this.point(d.x, .30 + bob, d.z, .40, STAR, 0xf6e8ff, .95);
        }
      }
    }
    if (selected.length > 1) selected.sort(shapeOrder);
  }

  private loot() {
    for (let i = 0; i < Math.min(this.selected.length, VFX_CAPS.loot); i++) {
      const d = this.selected[i];
      const { glyph, color, height, width } = lootProfile(d);
      const { x, z } = d;
      this.lootMarks.push(x, .05, z, height, 0, 0, 0, 0, glyph, 0, width, 0, color, .88);
      this.lootMarks.push(x, .05 + height, z, 0, 0, 0, 0, 0, glyph, 1, width, 0, color, 1);
    }
  }

  private aura(e: RenderEntitySnapshot, allowAuraRing: boolean) {
    const { x, z, height, radius } = e;
    const auras = e.faction === 'enemy' ? e.auras : undefined;
    const primaryAura = auras?.[0];
    const secondaryAura = auras?.[1];
    if (primaryAura) {
      const color = palette[primaryAura][0];
      const size = Math.max(.25, radius * 1.14);
      if (allowAuraRing) {
        this.ring(x, z, size, color, primaryAura === 'ice' ? HEX : RIPPLE, .22, 0, 0, .046);
        this.auraRings++;
        if (secondaryAura && this.rings.count < this.rings.capacity) {
          const [secColor] = palette[secondaryAura];
          this.ring(x, z, size * .76, secColor, secondaryAura === 'ice' ? HEX : RIPPLE, .24, 0, 0, .048);
        }
      }
      if (!this.reduced && this.auraMotes < (this.mobile ? 12 : 24)) {
        const useSecond = secondaryAura && (Math.floor(this.t * 4) % 2 === 1);
        const [moteColor, moteCore, moteTex] = palette[useSecond ? secondaryAura : primaryAura];
        const phase = fract(this.t * .85 + scatter(x + z * 3.17));
        const angle = phase * TAU;
        this.point(x + Math.cos(angle) * size * .65, .07 + phase * .37,
          z + Math.sin(angle) * size * .65, .10, moteTex === WATER ? GLOW : moteTex,
          useSecond ? moteColor : moteCore, .26 * Math.sin(Math.PI * phase));
        this.auraMotes++;
      }
    }
    if (e.shieldRatio > 0) {
      const size = Math.max(radius * 1.55, height * .52);
      this.layers.add(DOME, x, 0, z, this.t * .3, size, CYAN, .26, height * 1.10, .15, 1.22, 0x103859);
      if (!this.reduced) this.helix(x, z, size, height, CYAN, 0xeffaff, 2, .74, .38);
    }
    if (e.freezeTint > 0) {
      const shellR = Math.max(radius * 1.28, height * .44);
      this.layers.add(DOME, x, .04, z, this.t * .12, shellR, 0x7ae6ff, .46, height * 1.06, .18, 1.25, 0x143d61);
      if (this.rings.count < this.rings.capacity) this.ring(x, z, radius * 1.45, FROST, HEX, .60);
      if (!this.reduced) for (let i = 0; i < 4; i++) {
        const a = i * TAU / 4 + this.t * .42;
        this.point(x + radius * .95 * Math.cos(a), height * (.32 + .14 * (i % 2)), z + radius * .95 * Math.sin(a), .22, ICE, FROST, .58);
      }
    }
    if (e.kind === 'boss' && e.animState === 'stagger' && this.rings.count < this.rings.capacity) {
      this.ring(x, z, radius * 1.45, GOLD, FRACTURE, .82);
    }
  }

  private channel(tethers: readonly RenderVfxEvent[]) {
    const { x, z } = tethers[0];
    this.ring(x, z, 2.2, CYAN, SIGIL, .78, this.t);
    if (!this.reduced) this.helix(x, z, 1.3, 2.6, CYAN, GOLD, 3, .84, .54);
    for (let i = 0; i < 4; i++) {
      const e = tethers[i];
      this.arc(e.endX!, e.y || .85, e.endZ!, x, .36, z, i % 2 ? CYAN : GOLD, .84, .34, i);
    }
    if (this.reduced) return;
    for (let i = 0; i < Math.ceil(40 * this.density); i++) {
      const f = fract(scatter(i) + this.t), a = i * 2.4 + f * 5, d = (1 - f) * 2.2;
      this.point(x + d * Math.cos(a), .09 + f * 1.6, z + d * Math.sin(a), .26, STAR, i % 3 ? CYAN : GOLD, .78);
    }
  }

  // Fire once when the burst crosses its release tick. Its motes outlive the effect slot.
  private spray(e: RenderVfxEvent, radius: number, count: number, texture: number, color: number,
    size = .32, secondary = color, petals = 0, height = e.y + .19) {
    if (this.reduced || !this.firing) return;
    const mist = texture === SMOKE, n = Math.ceil(count * this.density);
    for (let i = 0; i < n; i++) {
      const f = scatter(++this.seed), q = scatter(this.seed + 1);
      const a = petals ? TAU * (i % petals) / petals + (f - .5) * .20 : i * 2.39996 + q * .42;
      const speed = radius * (.38 + .68 * f) * (mist ? 1.15 : 3.45);
      const s = size * (.66 + .44 * f);
      this.particles.spawnAt(e.x + .08 * Math.cos(a), height, e.z + .08 * Math.sin(a),
        Math.cos(a) * speed, mist ? .70 + q * 1.25 : 1.05 + q * 4.0, Math.sin(a) * speed,
        mist ? 1.48 : 2.76, mist ? -.65 : 12.2, mist ? 3.2 : 2.0,
        mist ? .72 + .42 * q : .30 + .38 * q, s, mist ? s * 2.05 : .04,
        mist || texture === ICE || texture === WATER || texture === ARC ? secondary : 0xffe8b0, color,
        mist ? 0x1a1520 : secondary === color ? 0x261238 : secondary,
        texture, a, (q - .5) * (mist ? 1.6 : 8.5), mist ? .28 : .76);
    }
  }

  private electricOrigin(e: RenderVfxEvent, world: WorldSnapshot) {
    if (this.hasLastStaffPos && Math.hypot(e.x - world.player.x, e.z - world.player.z) <= 1.2)
      return this.lastStaffPosBuf;
    const origin = this.electricOriginScratch;
    origin.x = e.x;
    origin.y = Math.max(.75, e.y);
    origin.z = e.z;
    return origin;
  }

  private electricSparks(x: number, y: number, z: number, color: number, count: number) {
    if (this.reduced || !this.firing) return;
    for (let i = 0; i < Math.ceil(count * this.density); i++) {
      const q = scatter(++this.seed), a = i * 2.39996, speed = 2.0 + q * 4.2;
      this.particles.spawnAt(x, y, z, Math.cos(a) * speed, .85 + q * 3.4, Math.sin(a) * speed,
        2.6, 11, 1.1, .14 + q * .16, .12 + .06 * q, .022,
        0xf3ebff, color, 0x2b145c, i % 3 ? GLOW : STAR, a, 6 - 12 * q, .78);
    }
  }

  private reactionArc(e: RenderVfxEvent, world: WorldSnapshot, fade: number, color: number,
    fork: boolean, ex: number, ez: number, i: number) {
    if (fork) {
      this.arc(e.x, e.y || .65, e.z, ex, .64, ez, color, fade, .42, i + 1);
      this.point(ex, .64, ez, .44, STAR, color, fade * .86);
      return;
    }
    const start = this.electricOrigin(e, world);
    const flicker = this.reduced ? 1 : .80 + .20 * Math.sin(this.t * 91 + i * 2);
    this.arc(start.x, start.y, start.z, ex, .85, ez, color, fade * flicker, .24, i + 1);
    this.point(ex, .85, ez, .30, STAR, 0x99efff, fade * flicker * .85);
    this.electricSparks(ex, .85, ez, 0x5cd6ff, 5);
  }

  private reactionArcs(e: RenderVfxEvent, world: WorldSnapshot, fade: number, color: number, fork = false) {
    const { x, z } = e;
    const ids = e.targetUids;
    // Plasma describes a fan-out by UID. Its coordinate endpoint can be the center hit.
    if ((!fork || !ids?.length) && e.endX != null && e.endZ != null &&
        Math.hypot(e.endX - x, e.endZ - z) >= .01) {
      this.reactionArc(e, world, fade, color, fork, e.endX, e.endZ, 0);
      return;
    }
    if (!ids?.length) return;
    const limit = fork ? 3 : 5;
    let count = 0;
    const seen = this.arcSeen;
    seen.clear();
    for (const uid of ids) {
      if (seen.has(uid)) continue;
      seen.add(uid);
      let target: RenderEntitySnapshot | undefined;
      for (const actor of world.entities) {
        if (actor.uid === uid) { target = actor; break; }
      }
      if (!target || Math.hypot(target.x - x, target.z - z) < .01) continue;
      this.reactionArc(e, world, fade, color, fork, target.x, target.z, count);
      if (++count >= limit) break;
    }
  }

  private tri(e: RenderVfxEvent, kind: string, age: number, life: number, world: WorldSnapshot) {
    const { x, z } = e;
    const prism = kind === 'cataclysm_prism_annihilation';
    const r = e.radius || (prism ? 3.2 : 4.5);
    if (age < .14) {
      for (let i = 0; i < 3; i++) {
        const a = TAU * i / 3, d = 1.5 * (1 - age / .14);
        this.ring(x + d * Math.cos(a), z + d * Math.sin(a), .78, GOLD, SIGIL, .90, a);
      }
      return;
    }
    const p = clamp((age - .14) / Math.max(.01, life - .14)), fade = 1 - p;
    const spread = r * (.16 + .84 * Math.min(1, p * 3.6));
    this.point(x, .42, z, 1.05, STAR, GOLD, fade * .82);
    switch (kind) {
      case 'cataclysm_thermal_nova':
        this.ring(x, z, spread, 0xff863d, PETALS, .86 * fade);
        this.spray(e, r, 24, ICE, 0xffe1b8, .50, 0xff863d, 6);
        this.spray(e, r, 24, FIRE, 0xff863d, .42, GOLD);
        this.spray(e, r, 10, SMOKE, 0xffdab4, 1.15);
        this.layers.add(CANOPY, x, .12, z, 0, spread, 0xff863d, .42 * fade, spread, p, 1.95, 0x61150c);
        this.layers.add(CROWN, x, .06, z, e.yaw, spread * .92, GOLD, .52 * fade, 1.2, p, 2.00, 0x61150c);
        break;
      case 'cataclysm_plasma_storm': {
        this.ring(x, z, spread, 0x9b78ff, SIGIL, .72 * fade);
        this.reactionArcs(e, world, fade, 0x50d4ff, true);
        this.spray(e, r, 30, STAR, 0x9b78ff, .42, 0x50d4ff);
        this.spray(e, r * .7, 6, SMOKE, 0x3b2c5c, 1.05);
        this.layers.add(VORTEX, x, 0, z, this.t * 4, 1.8, 0x9b78ff, .46 * fade, 4.8, p, 1.95, 0x221254);
        break;
      }
      case 'cataclysm_absolute_zero':
        this.ring(x, z, r, 0x76e2ff, GRID, Math.min(.82, fade * 4.5));
        if (p < .35) this.layers.add(CROWN, x, .05, z, e.yaw, spread, 0x76e2ff, .48 * (1 - p / .35), 1.0, p / .35, 1.70, 0x103052);
        if (!this.firing) break;
        for (let i = 0; i < Math.ceil(48 * this.density); i++) {
          const mist = i < Math.ceil(28 * this.density);
          const a = i * 2.39996, d = r * Math.sqrt((i + .5) / Math.ceil(48 * this.density));
          this.particles.spawnAt(x + Math.cos(a) * d, .14, z + Math.sin(a) * d, 0, .34 + scatter(i) * .75, 0, 1.44, -.26,
            .72, 1.05 + scatter(i) * 1.15, mist ? .88 : .30, mist ? 1.72 : .035, 0xebfcff,
            mist ? 0x58b2cb : 0x76e2ff, 0x103052, mist ? SMOKE : ICE, a, .42, mist ? .26 : .76);
        }
        break;
      case 'cataclysm_prism_annihilation':
        this.beam(x, z, 16, .58, 0xe8a848, fade, 5);
        this.beam(x, z, 16, .34, 0xc96dff, fade, 5, Math.PI / 4);
        this.ring(x, z, spread, GOLD, FRACTURE, .82 * fade);
        this.layers.add(CROWN, x, .05, z, e.yaw, spread * .88, 0xe8a848, .54 * fade, 1.2, p, 2.10, 0x3d1466);
        this.spray(e, r, 26, ICE, 0xc96dff, .52, 0xe8a848);
        this.spray(e, r, 8, STAR, 0xffffff, .72, 0xe8a848);
        break;
    }
  }

  // Reduced motion never enters the animated envelope, emission, delay or impact code.
  // Ballistic shots and orbit blades follow their collision samples in the normal frame loop.
  private staticEffect(e: RenderVfxEvent, kind: string, world: WorldSnapshot) {
    const { x, z, yaw } = e;
    const y = Math.max(.16, e.y), r = e.radius || Math.max(.25, e.scale);
    const element = e.element ?? defaultElement.get(kind);
    const [primary, core, tex] = palette[element ?? 'arcane'];
    const color = element ? primary : e.color || primary;
    const shape = element === 'fire' ? STATIC_FIRE : element === 'ice' ? STATIC_ICE
      : element === 'water' ? STATIC_WATER : element === 'lightning' ? STATIC_ARC : STATIC_RUNE;
    switch (kind) {
      case 'cast': case 'unit_death': case 'fusion_consume': case 'blink_ready': return;
      case 'impact': case 'crit': case 'player_hurt': case 'loot_magnet': case 'blink':
        this.point(e.endX ?? x, y, e.endZ ?? z, kind === 'crit' ? .62 : .36, kind === 'crit' ? STAR : GLOW, core, .76);
        return;
      case 'chest': case 'chest_open':
        this.ring(x, z, r, BRONZE, STATIC_RUNE, .6);
        this.point(x, .62, z, .48, STAR, GOLD, .86);
        return;
      case 'core_chainlightning': case 'boss_beam': case 'affix_arcane': case 'boar_charge':
        if (e.endX !== null && e.endZ !== null) this.arc(x, y, z, e.endX, .72, e.endZ, color, .88, .29);
        else this.point(x, y, z, .54, STAR, color);
        return;
      case 'electro_charged':
        this.reactionArcs(e, world, .85, 0x858bff);
        this.point(x, y, z, .45, STAR, 0x858bff);
        return;
      case 'cataclysm_plasma_storm':
        this.ring(x, z, r, 0x9b78ff, STATIC_ARC, .82);
        this.reactionArcs(e, world, .78, 0x50d4ff, true);
        return;
      case 'cataclysm_thermal_nova': this.ring(x, z, r, 0xff863d, STATIC_FIRE, .9); return;
      case 'cataclysm_absolute_zero': this.ring(x, z, r, 0x76e2ff, GRID, .63); return;
      case 'cataclysm_prism_annihilation':
        this.ring(x, z, r, GOLD, STATIC_PRISM, .84);
        this.beam(x, z, 4.2, .28, 0xc96dff, .8, 5);
        return;
      case 'overload': case 'duo_aftershock': this.ring(x, z, r, 0xff754b, STATIC_BLAST, .88); return;
      case 'superconduct': this.ring(x, z, r, 0x63e3db, STATIC_ARC, .86); return;
      case 'freeze': case 'shatter': case 'affix_frozen':
        this.ring(x, z, r, FROST, kind === 'shatter' ? STATIC_BLAST : STATIC_ICE, .8); return;
      case 'melt': case 'melt_shatter': this.ring(x, z, r, 0xffb662, STATIC_ICE, .79); return;
      case 'vaporize': this.point(x, y, z, .72, SMOKE, 0xe0f6ff, .72); return;
      case 'heal': this.point(x, y, z, .66, STAR, 0x39e67e, .8); return;
      case 'shield': case 'affix_shielded': case 'vfx_dome_shield':
        this.layers.add(DOME, x, .04, z, 0, r, CYAN, .45, r, .15); return;
      case 'breath':
        this.layers.add(BREATH, x, y, z, yaw + Math.PI, r, color, .5, 1.4, .25); return;
      case 'core_gravity': case 'core_gravity_collapse':
        this.ring(x, z, r, color, kind === 'core_gravity' ? STATIC_RUNE : STATIC_BLAST, .72);
        this.point(x, .62, z, 1.14, SMOKE, 0x160b21, .8); return;
      case 'boss_part_break': case 'poise_break': case 'astral_colossus_fusion':
        this.ring(x, z, r, GOLD, STATIC_BLAST, .84); return;
      default:
        this.ring(x, z, r, color, shape, .77, yaw);
        if (kind.startsWith('core_')) this.point(x, y, z, .52, tex === WATER ? GLOW : tex, color, .66);
    }
  }

  private effect(e: RenderVfxEvent, kind: string, age: number, life: number, world: WorldSnapshot, persistent: boolean) {
    if (kind.startsWith('cataclysm_')) { this.tri(e, kind, age, life, world); return; }
    const { x, y, z, yaw } = e;
    const airY = Math.max(.65, y);
    const flash = (1 - clamp(age / .14)) ** 2;
    const element = e.element ?? defaultElement.get(kind);
    const [primary, core, tex] = palette[element ?? 'arcane'];
    const color = element ? primary : e.color || primary;
    const p = clamp(age / life), fade = persistent ? 1 : 1 - p;
    const pulse = 1 - (1 - p) ** 3;
    const r = e.radius || Math.max(.25, e.scale);
    const dir = yaw + Math.PI;
    const ex = e.endX ?? x + Math.sin(yaw) * r, ez = e.endZ ?? z + Math.cos(yaw) * r;
    switch (kind) {
      case 'cast':
        if (this.firing && !this.reduced) {
          this.point(x, Math.max(.75, y), z, .34, GLOW, color, .58);
        }
        break;
      case 'impact':
        this.point(x, airY, z, .42, GLOW, core, .64 * flash);
        if (this.firing && !this.reduced) {
          for (let i = 0; i < Math.ceil(5 * this.density); i++) {
            const q = scatter(++this.seed), a = i * 2.39996 + q * .8;
            const speed = 2.6 + q * 3.4;
            this.particles.spawnAt(x, airY, z, Math.cos(a) * speed, 1.1 + q * 2.4, Math.sin(a) * speed,
              3.2, 11.0, 1.4, .14 + q * .10, .12 + .06 * q, .025, core, color, 0x2a1220,
              tex === WATER ? GLOW : tex, a, 4 - 8 * q, .78);
          }
        }
        break;
      case 'unit_death':
        if (this.firing && !this.reduced) {
          for (let i = 0; i < Math.ceil(8 * this.density); i++) {
            const q = scatter(++this.seed), a = i * 2.39996 + q * .7;
            const speed = 1.4 + q * 2.4;
            this.particles.spawnAt(x, airY, z, Math.cos(a) * speed, 1.4 + q * 2.2, Math.sin(a) * speed,
              2.0, -1.2, 2.2, .28 + q * .22, .16 + .10 * q, .03, core, color, 0x1d1324,
              i % 3 ? GLOW : STAR, a, 3 - 6 * q, .72);
          }
        }
        break;
      case 'chest_open':
        this.ring(x, z, Math.max(1.4, r) * pulse, BRONZE, BLAST, .72 * fade);
        this.point(x, .55, z, .78, STAR, GOLD, .82 * flash);
        this.spray(e, Math.max(1.4, r), 18, STAR, GOLD, .36, 0xfff3cc, 0, .42);
        break;
      case 'magma_erupt':
        this.ring(x, z, r * (.25 + .75 * pulse), 0xd9461f, BLAST, .72 * fade);
        this.layers.add(CROWN, x, .05, z, yaw, r * pulse, 0xe85124, .48 * fade, 1.15, p, 1.55, 0x540e07);
        if (this.firing && !this.reduced) {
          for (let i = 0; i < Math.ceil(16 * this.density); i++) {
            const q = scatter(++this.seed), a = i * 2.39996, d = r * Math.sqrt(q) * .85;
            const ember = i % 3 === 0;
            this.particles.spawnAt(x + Math.cos(a) * d, .08, z + Math.sin(a) * d,
              Math.cos(a) * (.8 + q * 1.4), 3.6 + 4.8 * q, Math.sin(a) * (.8 + q * 1.4), 1.5, 7.5, 2.2, .28 + .22 * q,
              ember ? .11 : .36, ember ? .025 : .78, ember ? 0xffe09e : 0xff9a3d,
              ember ? 0xff5a26 : 0xc83b1d, 0x420e09, ember ? GLOW : FIRE, a, 2.0, ember ? .72 : .78);
          }
          this.spray(e, r * .6, 6, SMOKE, 0x4a2a26, .95, 0x6e4032, 0, .22);
        }
        break;
      case 'loot_magnet': {
        const mx = x + (ex - x) * pulse, mz = z + (ez - z) * pulse;
        const my = .25 + .70 * pulse + Math.sin(Math.PI * pulse) * .48;
        this.point(mx, my, mz, .24 * (1 - .3 * pulse), STAR, color, .84);
        this.trails.add('mag:' + x.toFixed(1) + ':' + z.toFixed(1), mx, my, mz, .16, color, 0xfff6d8, true, undefined, undefined, 5, .95);
        break;
      }
      case 'player_hurt':
        if (this.firing && !this.reduced) {
          for (let i = 0; i < Math.ceil(6 * this.density); i++) {
            const q = scatter(++this.seed), a = i * 2.39996 + q * .6;
            const speed = 2.4 + q * 2.6;
            this.particles.spawnAt(x, airY, z, Math.cos(a) * speed, 1.0 + q * 1.8, Math.sin(a) * speed,
              2.8, 10.0, 1.2, .16 + q * .12, .12, .025, 0xffd2b8, 0xd93829, 0x4d0b10, GLOW, a, 4, .78);
          }
        }
        break;
      case 'fusion_consume':
        this.ring(x, z, r * (1 - .7 * pulse), CYAN, FRACTURE, .62 * fade);
        break;
      case 'blink':
        this.arc(x, .48, z, ex, .62, ez, CYAN, fade * fade, .18);
        this.helix(ex, ez, .46, 1.8, CYAN, GOLD, 2, 1.15, .82 * fade);
        this.ring(ex, ez, .88 * pulse, CYAN, SIGIL, .52 * fade);
        if (this.firing) {
          for (let i = 0; i < Math.ceil(6 * this.density); i++) {
            const q = scatter(++this.seed), a = i * 2.39996 + q * .8;
            const speed = 2.0 + q * 3.0;
            this.particles.spawnAt(x, y + .55, z,
              Math.cos(a) * speed, 1.0 + q * 2.2, Math.sin(a) * speed,
              2.6, 2.0, 2.0, .24 + q * .20, .18 + q * .10, .03,
              0xf0fbff, i % 3 ? CYAN : GOLD, 0x154878, STAR, a, 5 - 10 * q, .82);
          }
          for (let i = 0; i < Math.ceil(8 * this.density); i++) {
            const q = scatter(++this.seed), a = i * 2.39996 + q;
            const d = .22 + q * .52;
            this.particles.spawnAt(ex + Math.cos(a) * d, y + .18 + q * .7, ez + Math.sin(a) * d,
              -Math.sin(a) * 2.2, 1.5 + q * 2.6, Math.cos(a) * 2.2,
              1.8, -1.0, 2.6, .28 + q * .24, .20 + q * .12, .03,
              0xf0fbff, i % 3 ? CYAN : GOLD, 0x154878, i % 2 ? STAR : GLOW, a, 5 - 10 * q, .82);
          }
        }
        break;
      case 'chest':
        this.beam(x, z, 1.32, .16, GOLD, .62, 1);
        this.ring(x, z, .58, BRONZE, SIGIL, .64);
        if (!this.reduced) {
          const breathe = .46 + .16 * Math.sin(this.t * 3.2 + x);
          this.point(x, .65, z, .30, STAR, GOLD, breathe);
        }
        break;
      case 'core_meteor':
      case 'core_thunderpillar': {
        const meteor = kind === 'core_meteor', delay = meteor ? .5 : .3;
        const radius = e.radius || (meteor ? 3.6 : 2.8);
        this.ring(x, z, radius, color, meteor ? BLAST : FRACTURE, age < delay ? .44 : .34 * fade);
        if (age < delay) {
          const q = clamp(age / delay);
          this.ring(x, z, radius * (1 - q * .7), core, meteor ? SIGIL : FRACTURE, .30);
          if (meteor && !this.reduced && q >= .34) {
            const incoming = (q - .34) / .66, ahead = 1 - incoming ** 1.6;
            const dx = Math.cos(yaw), dz = Math.sin(yaw);
            const mx = x - dx * 7.8 * ahead, my = .35 + 13.0 * ahead, mz = z - dz * 7.8 * ahead;
            const warm = tex === FIRE ? 0xf05423 : color;
            this.layers.add(LANCE, mx, my, mz, Math.atan2(dx, dz), 1.05, warm, .88, 1.35, .12, 1.85, 0x540e07);
            this.streak(mx, my, mz, dx * 7.8, -13, dz * 7.8, .95, 4.2, tex, warm, .84, .40);
            this.point(mx, my, mz, .82, GLOW, 0xfff0b3, .84);
            for (let i = 1; i <= 3; i++) {
              const f = i / 3;
              this.point(mx - dx * f * 2.4, my + f * 3.8, mz - dz * f * 2.4,
                .95 + f * .85, SMOKE, 0x3b2429, .42 * (1 - f * .55));
            }
            const sparks = this.frameDt > 0 ? Math.floor(this.frameDt * 48 * this.density + scatter(++this.seed)) : 0;
            for (let i = 0; i < sparks; i++) {
              const f = scatter(++this.seed);
              this.particles.spawnAt(mx - dx * f, my + f * 1.35, mz - dz * f,
                -dx * 2.4, 1.2 + f * 2.4, -dz * 2.4, 2, 5, 2.8, .20 + f * .22,
                .18 + f * .14, .035, 0xfff0b3, warm, 0x540e07, tex, f * TAU, 3, .72);
            }
          }
          break;
        }
        const hit = clamp((age - delay) / (meteor ? .98 : .42)), impact = 1 - hit;
        if (meteor) {
          const blast = tex === FIRE ? 0xf05423 : color;
          this.ring(x, z, radius * (.21 + .79 * (1 - impact ** 3)), blast, BLAST, .76 * impact);
          this.point(x, .35, z, 1.25, GLOW, 0xfff0b3, .82 * impact ** 5);
          this.layers.add(CROWN, x, .05, z, yaw, radius, blast, .62 * impact, 1.4, hit, 1.95, 0x540e07);
          if (hit < .45) {
            this.layers.add(VORTEX, x, .05, z, yaw + this.t * 3, radius * .45, blast, .42 * (1 - hit / .45), 3.2, hit / .45, 1.75, 0x540e07);
          }
          this.spray(e, radius * .85, 28, GLOW, blast, .26, 0x540e07, 0, .35);
          this.spray(e, radius * .65, 12, SMOKE, 0x452b31, 1.24, 0x7c4c3a, 0, .35);
          if (this.firing && !this.reduced) for (let i = 0; i < Math.ceil(16 * this.density); i++) {
            const f = scatter(++this.seed), a = i * 2.39996, d = radius * (.05 + f * .18);
            this.particles.spawnAt(x + Math.cos(a) * d, .35, z + Math.sin(a) * d,
              Math.cos(a) * (1.3 + f * 2.1), 2.5 + f * 3.2, Math.sin(a) * (1.3 + f * 2.1),
              2.0, -1.2, 3.4, .40 + f * .32, .68 + f * .42, 1.75 + f * .52,
              0xfff6cc, 0xff681e, 0x6e1005, tex === WATER ? GLOW : tex, a, 3 - 6 * f, .88);
          }
        } else {
          this.point(x, .72, z, .95, STAR, 0xf6f0ff, .82 * impact ** 3);
          for (let i = 0; i < (this.reduced ? 1 : 2); i++) {
            const a = i * Math.PI;
            this.arc(x + Math.cos(a) * .55, 10.5 + i * .6, z + Math.sin(a) * .55,
              x + Math.cos(a) * .18, .22, z + Math.sin(a) * .18, i ? 0xb08cff : 0xe3d4ff,
              impact * (i ? .66 : .92), i ? .32 : .56, i + 2);
          }
          if (!this.reduced) for (let i = 0; i < (this.mobile ? 2 : 4); i++) {
            const a = i * TAU / 4 + yaw;
            this.arc(x, .22, z, x + Math.cos(a) * radius * .86, .15,
              z + Math.sin(a) * radius * .86, 0xb08cff, impact * .62, .20, i + 11);
          }
          this.layers.add(VORTEX, x, .05, z, this.t * 6, radius * .62, 0xb08cff, .50 * impact, 6.8, hit, 1.88, 0x2a1359);
          this.electricSparks(x, .34, z, 0xb08cff, 20);
          this.spray(e, radius * .45, 4, SMOKE, 0x2a1e38, .82, 0x45325c, 0, .24);
        }
        break;
      }
      case 'core_gravity_collapse':
      case 'core_gravity_pulse':
      case 'core_meteor_pulse':
      case 'core_thunderpillar_pulse':
      case 'core_frostnova_pulse': {
        const collapse = kind === 'core_gravity_collapse';
        this.ring(x, z, r, color, collapse ? SIGIL : BLAST, .73 * fade);
        this.layers.add(CROWN, x, .05, z, yaw, r * (.58 + .42 * pulse), color, .56 * fade, 1.16, p, 1.52);
        this.point(x, .44, z, .84, STAR, core, .85 * flash);
        break;
      }
      case 'core_gravity': {
        const radius = e.radius || 4.5;
        this.ring(x, z, radius, color, SIGIL, .51);
        if (age >= 1.8 && !persistent) {
          const collapse = clamp((age - 1.8) / .55), left = 1 - collapse;
          this.point(x, airY, z, 1.15 * (1 - .60 * collapse), STAR, 0xffe8b3, .86 * left ** 4);
          this.ring(x, z, radius * (.11 + .89 * (1 - left ** 3)), VIOLET, BLAST, .62 * left);
          this.ring(x, z, radius * (.10 + .72 * (1 - left ** 3)), GOLD, FRACTURE, .56 * left);
          this.spray(e, radius * .80, 20, STAR, 0x9b6bff, .30, 0xffe8b3, 0, airY);
          this.layers.add(CROWN, x, .05, z, yaw, radius * (.25 + .75 * collapse), 0x9b6bff, .56 * left, 1.25, collapse, 1.72, 0x1f0e3d);
          break;
        }
        const charge = persistent ? 0 : clamp((age - 1.56) / .24);
        const disk = radius * .68 * (1 - .72 * charge);
        this.point(x, .68, z, 1.65 * (1 - .70 * charge), SMOKE, 0x07040d, .90);
        this.layers.add(DOME, x, .1, z, this.t, .90 * (1 - .58 * charge), 0x9b6bff, .26, .90 * (1 - .58 * charge), .15, 1.45, 0x1f0e3d);
        if (this.reduced) break;
        for (let i = 0; i < 2; i++) {
          this.threads.push(x, .21, z, disk, 0, .64, 0, 0, TAU * i / 2 + age * 2.2, TAU * 1.25, 2.0,
            .15, i % 2 ? GOLD : 0x9b6bff, .56, i % 2 ? 0xffe8b3 : 0xd8aaff);
        }
        for (let i = 0; i < Math.ceil(32 * this.density); i++) {
          const flow = fract(scatter(i) + age * .82), d = radius * (1 - flow) ** 1.35 * (1 - .78 * charge);
          const a = i * 2.4 + age * 2.6 + flow * 4.2;
          this.point(x + d * Math.cos(a), .25 + .46 * flow, z + d * Math.sin(a), .13 + flow * .12,
            i % 5 ? GLOW : STAR, i % 3 ? 0x9b6bff : GOLD, .62 * Math.sin(Math.PI * flow));
        }
        break;
      }
      case 'core_orbitblades': {
        const { count, radius, phase, blade } = orbitParameters(e, this.lastTime, persistent ? 0 : age, this.orbitScratch);
        const track = 'blade:' + this.orbitIndex++ + ':';
        if (!this.reduced) this.ring(x, z, radius, color, SIGIL, .14);
        for (let i = 0; i < count; i++) {
          const a = phase + i * TAU / count;
          const bx = x + Math.cos(a) * radius, bz = z + Math.sin(a) * radius;
          this.layers.add(SLASH, bx, .88, bz, -a + Math.PI, blade, color, .84, blade, .12, 1.32, 0x1c4266);
          this.streak(bx, .88, bz, -Math.sin(a), 0, Math.cos(a), 1.15 * blade, 2.2 * blade, GLOW, core, .64);
          if (!this.reduced) this.trails.add(track + i, bx, .88, bz, blade * 1.15, color, core, true);
        }
        break;
      }
      case 'electro_charged': {
        const start = this.electricOrigin(e, world);
        this.reactionArcs(e, world, fade, 0x858bff);
        this.point(start.x, start.y, start.z, .52, STAR, 0xdfe4ff, fade * .92);
        this.ring(start.x, start.z, .72 * pulse, 0x858bff, FRACTURE, .54 * fade, yaw);
        this.electricSparks(start.x, start.y, start.z, 0x858bff, 8);
        break;
      }
      case 'core_chainlightning': {
        const start = this.electricOrigin(e, world);
        const brightness = fade * (.82 + .18 * fade);
        const boltColor = tex === ARC ? 0xb48eff : color;
        // The ribbon already supplies a bright spine and the authored side branches.
        // Reserve one slot per real hop, never four overlapping strips for the first few targets.
        this.arc(start.x, start.y, start.z, ex, .85, ez, boltColor, brightness, .38, 1);
        this.point(start.x, start.y, start.z, .48, STAR, 0xf6f0ff, brightness * .88);
        this.point(ex, .85, ez, .62, STAR, 0xffffff, brightness * .92);
        this.ring(ex, ez, .72 * pulse, boltColor, FRACTURE, .62 * fade, yaw);
        this.electricSparks(start.x, start.y, start.z, boltColor, 6);
        this.electricSparks(ex, .85, ez, boltColor, 10);
        break;
      }
      case 'vfx_thrust_lance':
        this.arc(x, y || .65, z, ex, .64, ez, color, fade, .26);
        this.layers.add(LANCE, x, y, z, dir, r, color, fade, r, p, 1.42);
        break;
      case 'core_frostnova':
      case 'core_ember':
      case 'core_tidebolt':
      case 'core_icelance': {
        const nova = kind === 'core_frostnova', fire = kind === 'core_ember', water = kind === 'core_tidebolt';
        const radius = e.radius || (nova ? 4.2 : fire ? 1.85 : 1.2);
        if (fire) {
          const isFire = tex === FIRE;
          const puffCore = isFire ? 0xfff6cc : core;
          const puffMid = isFire ? 0xff681e : color;
          const puffEdge = isFire ? 0x6e1005 : 0x1e2438;
          const puffTex = isFire ? FIRE : tex === WATER ? GLOW : tex;
          const blastP = clamp(age / .26);
          const blastFade = 1 - blastP;
          // Volumetric fireball detonation: blazing core flash, fast shockwave, flame crown, plumes, embers & soot.
          this.point(x, airY, z, 1.28, STAR, puffCore, .95 * flash);
          this.point(x, airY, z, 1.72, GLOW, puffMid, .86 * blastFade * blastFade);
          if (blastP < 1) {
            this.ring(x, z, radius * (.24 + .76 * (1 - blastFade ** 3)), puffMid, BLAST, .58 * blastFade);
            this.layers.add(CROWN, x, .05, z, yaw, radius * (.40 + .75 * blastP), puffMid, .74 * blastFade, 1.35, blastP, 1.95, puffEdge);
          }
          // Beat 3: persistent cooling volcanic scorch crater etched into the stone.
          if (isFire) this.ring(x, z, radius * .94, puffMid, SCORCH, .68 * (1 - p * p), yaw, p, .044);
          // Beat 2: dense billowing fire plumes, ballistic embers, and warm soot wreath.
          if (this.firing) {
            const puffs = Math.ceil(18 * this.density);
            for (let i = 0; i < puffs; i++) {
              const q = scatter(++this.seed), a = i * 2.39996 + q * .6;
              const spread = radius * (.05 + .26 * q);
              this.particles.spawnAt(
                x + Math.cos(a) * spread, airY, z + Math.sin(a) * spread,
                Math.cos(a) * (.65 + q * 1.45), 1.9 + q * 2.8, Math.sin(a) * (.65 + q * 1.45),
                1.75, -1.9, 2.8, .38 + q * .32, .72 + .34 * q, 1.75 + .55 * q,
                puffCore, puffMid, puffEdge, puffTex, a, (q - .5) * 3.4, .92);
            }
            const sparks = Math.ceil(24 * this.density);
            for (let i = 0; i < sparks; i++) {
              const q = scatter(++this.seed), a = i * 2.39996 + q * .9;
              const speed = 4.6 + q * 6.4;
              this.particles.spawnAt(
                x, airY, z,
                Math.cos(a) * speed, 2.8 + scatter(this.seed + 3) * 5.8, Math.sin(a) * speed,
                1.7, 15.5, 2.0, .34 + q * .42, .16 + .10 * q, .03,
                puffCore, puffMid, puffEdge, i % 3 ? GLOW : STAR, a, 4 - 8 * q, .90);
            }
            const smokeN = Math.ceil(8 * this.density);
            for (let i = 0; i < smokeN; i++) {
              const q = scatter(++this.seed), a = i * 2.39996 + q;
              this.particles.spawnAt(
                x + Math.cos(a) * radius * .24, airY, z + Math.sin(a) * radius * .24,
                Math.cos(a) * (.55 + q * .85), 1.3 + q * 1.6, Math.sin(a) * (.55 + q * .85),
                1.5, -.95, 2.6, .48 + q * .34, .54, 1.50 + q * .38,
                0x633b2e, 0x2f2326, 0x161015, SMOKE, a, (q - .5) * 1.2, .38);
            }
          }
          break;
        }
        const size = radius * (1 - (1 - clamp(age / (nova ? .24 : .32))) ** 3);
        if (nova) {
          this.ring(x, z, radius, color, HEX, .42 * fade);
          this.ring(x, z, size, color, FRACTURE, .68 * fade, yaw);
          this.layers.add(CROWN, x, .05, z, yaw, size, color, .58 * fade, 1.24, p, 1.70, 0x143b5e);
          this.spray(e, radius * .86, 26, tex === WATER ? GLOW : tex, color, .54, core, 6, .18);
          this.spray(e, radius * .76, 8, SMOKE, color, .96, core, 6, .20);
        } else if (water) {
          this.point(x, airY, z, .64, STAR, core, .82 * flash);
          this.ring(x, z, size, color, RIPPLE, .64 * fade);
          this.spray(e, radius * 1.05, 14, GLOW, color, .28, core, 4, airY);
          this.spray(e, radius * .78, 5, SMOKE, color, .58, core, 0, airY);
        } else {
          // Razor-sharp icelance impact: frost fracture ring + inner hex seal + crystalline shard burst.
          this.point(x, airY, z, .82, STAR, 0xffffff, .90 * flash);
          this.ring(x, z, size * .96, 0x9ef0ff, FRACTURE, .82 * fade, yaw);
          this.ring(x, z, size * .66, 0xdffbff, HEX, .54 * fade, yaw + .52);
          if (p < .65) {
            this.layers.add(CROWN, x, .06, z, yaw, size * .88, 0x9ef0ff, .58 * (1 - p / .65), .85, p / .65, 1.70, 0x0d3659);
          }
          this.spray(e, radius * 1.32, 16, ICE, 0x9ef0ff, .48, 0xffffff, 6, airY);
          this.spray(e, radius * 1.0, 4, SMOKE, 0x7ee8ff, .64, 0xeefcff, 0, airY);
        }
        break;
      }
      case 'vaporize': {
        // 3-beat Vaporize: Beat 1 hot-aqua core snap -> Beat 2 dual ascending steam plumes -> Beat 3 soft aqua ripple fade.
        this.point(x, airY, z, .88, STAR, 0xf2fdff, .88 * flash);
        this.ring(x, z, 1.75 * pulse, 0x76dcff, RIPPLE, .64 * fade);
        this.ring(x, z, 1.15 * pulse, 0xffd09c, RIPPLE, .44 * fade);
        if (this.firing) for (let i = 0; i < Math.ceil(16 * this.density); i++) {
          const f = scatter(++this.seed), a = i % 2 * Math.PI + (f - .5) * .95;
          this.particles.spawnAt(x + .26 * Math.cos(a), airY, z + .26 * Math.sin(a), .86 * Math.cos(a),
            2.1 + 2.0 * f, .86 * Math.sin(a), 1.32, -1.65, 2.8, .58 + f * .45, .56, 1.56,
            0xf2fdff, i % 2 ? 0x9fe4ff : 0xffb370, 0x2d445c, SMOKE, a, Math.sin(a + 1), .38);
        }
        this.spray(e, 1.35, 8, GLOW, 0xa8e4ff, .20, 0x2d445c, 0, airY);
        this.spray(e, 1.50, 8, FIRE, 0xffae66, .24, 0x6b1e10, 0, airY);
        break;
      }
      case 'melt':
      case 'melt_shatter': {
        // 3-beat Melt / Melt-Shatter: Beat 1 blazing gold-white flash -> Beat 2 cracked molten hex + dual fire/ice spray -> Beat 3 cooling scorch.
        const shatter = kind === 'melt_shatter';
        this.point(x, airY, z, .92, STAR, 0xfff4c4, .92 * flash);
        this.ring(x, z, (shatter ? 2.55 : 1.85) * pulse, 0xffb662, FRACTURE, (shatter ? .84 : .78) * fade, yaw);
        this.ring(x, z, (shatter ? 1.85 : 1.35), 0xff8438, SCORCH, .68 * (1 - p * p), yaw, p, .043);
        if (shatter || p < .55) {
          const mp = shatter ? p : p / .55;
          this.layers.add(CROWN, x, .05, z, yaw, (shatter ? 2.5 : 1.7) * pulse, 0xffa448, (shatter ? .62 : .46) * (1 - mp), 1.05, mp, 1.80, 0x6b1e10);
        }
        this.spray(e, shatter ? 2.3 : 1.8, shatter ? 16 : 13, FIRE, 0xffaa4c, .46, 0x6b1e10, 6, airY);
        this.spray(e, shatter ? 2.7 : 1.8, shatter ? 20 : 12, ICE, FROST, .46, 0xfff4cc, 6, airY);
        break;
      }
      case 'freeze':
        this.point(x, airY, z, .76, ICE, 0xffffff, .82 * flash);
        this.ring(x, z, r * 1.12, FROST, HEX, .78 * fade, yaw);
        this.ring(x, z, r * .76, 0xdffbff, FRACTURE, .54 * fade, yaw + .52);
        this.spray(e, r * .75, 12, ICE, 0x87e7ff, .34, 0xebfcff, 6, airY);
        break;
      case 'shatter':
        // 3-beat Shatter: Beat 1 razor white-cyan star -> Beat 2 fractured ice crown & outward crystal shards -> Beat 3 crisp frost fracture.
        this.point(x, airY, z, .98, STAR, 0xffffff, .94 * flash);
        this.ring(x, z, pulse * 2.7, FROST, FRACTURE, .76 * fade, yaw);
        this.ring(x, z, pulse * 1.8, 0xe8fbff, HEX, .52 * fade, yaw + .5);
        this.spray(e, 3.0, 26, ICE, 0x92eeff, .50, 0xffffff, 0, airY);
        this.spray(e, 2.5, 8, STAR, 0xcff8ff, .26, FROST, 0, airY);
        this.layers.add(CROWN, x, .05, z, yaw, pulse * 2.75, 0x92eeff, .62 * fade, 1.12, p, 1.78, 0x174569);
        break;
      case 'overload':
      case 'duo_aftershock':
        // 3-beat Overload: Beat 1 incandescent snap -> Beat 2 expanding blast + 8 push chevrons + crown -> Beat 3 cooling scorch crater.
        this.ring(x, z, r * (.26 + .74 * pulse), 0xff754b, BLAST, .78 * fade);
        this.ring(x, z, 2.4, 0xff622e, SCORCH, .76 * (1 - p * p), yaw, p, .043);
        if (kind === 'overload') {
          this.point(x, airY, z, 1.02, STAR, 0xffe8b0, .92 * flash);
          for (let i = 0; i < 8; i++) {
            const a = i * TAU / 8, dx = Math.cos(a), dz = Math.sin(a), d = .35 + 2.75 * pulse;
            for (let side = -1; side <= 1; side += 2) {
              this.streak(x + dx * d - dz * side * .14, .22, z + dz * d + dx * side * .14,
                dx + dz * side * .72, 0, dz - dx * side * .72, .16, .72, GLOW, 0xff6838, fade * .90);
            }
          }
        }
        this.spray(e, 3.5, 28, FIRE, 0xff681e, .64, 0x590d1e, 8, airY);
        this.spray(e, 2.8, 12, SMOKE, 0x54323c, 1.24, 0x7d4454, 0, airY);
        this.layers.add(CROWN, x, .05, z, yaw, 3.4 * pulse, 0xff6838, .72 * fade, 1.26, p, 1.95, 0x590d1e);
        break;
      case 'superconduct': {
        // 3-beat Superconduct: Beat 1 cyan-violet flash -> Beat 2 counter-rotating dual rings + downward armor-shatter arcs -> Beat 3 frost-static settle.
        this.ring(x, z, r, 0x63e3db, RIPPLE, .56 * fade);
        this.ring(x, z, pulse * 2.6, VIOLET, FRACTURE, .64 * fade, -this.t);
        this.point(x, airY, z, .82, STAR, 0xe8fffc, .88 * flash);
        const dropY = airY + 1.75 * (1 - pulse);
        for (let side = -1; side <= 1; side += 2) {
          this.streak(x + side * .32, dropY, z, -side * .54, -1, 0, .20, 1.02, ICE,
            side < 0 ? 0x63e3db : VIOLET, fade * .90);
          this.arc(x + side * .45, dropY + .36, z, x + side * .10, airY, z + .18,
            side < 0 ? VIOLET : 0x63e3db, .66 * fade, .20, side + 9);
        }
        this.spray(e, 2.8, 18, ICE, 0x63e3db, .40, VIOLET, 0, airY);
        break;
      }
      case 'astral_colossus_fusion':
        this.ring(x, z, 3.4 * pulse, CYAN, SIGIL, .82 * fade);
        this.layers.add(VORTEX, x, 0, z, this.t * 5, 2.4, CYAN, .54 * fade, 5.0, p, 1.68, 0x123859);
        this.layers.add(CROWN, x, 0, z, yaw, 3.2 * pulse, GOLD, .72 * fade, 1.35, p, 1.75, 0x593910);
        this.beam(x, z, 7, .75, CYAN, .84 * fade, 3);
        this.spray(e, 3.2, 32, STAR, GOLD, .52, CYAN);
        break;
      case 'boss_part_break':
      case 'poise_break': {
        const part = kind === 'boss_part_break';
        this.layers.add(CROWN, x, y, z, yaw, .8 + 3.0 * pulse, part ? 0xe8a848 : FROST, .74 * fade, 1.3, p, 1.75, part ? 0x5c240e : 0x143d61);
        this.ring(x, z, 3.8 * pulse, part ? 0xe8a848 : FROST, FRACTURE, .82 * fade);
        this.spray(e, 3.8, 24, part ? FIRE : ICE, part ? 0xe8a848 : FROST, .48, part ? 0xd93829 : GOLD);
        this.spray(e, 3.6, 8, STAR, GOLD, .72);
        if (part) this.spray(e, 3.2, 8, SMOKE, 0x5c4044, 1.18);
        break;
      }
      case 'boss_spawn':
        this.ring(x, z, Math.max(2.6, r * 2.2) * pulse, 0xd93829, FRACTURE, .82 * fade);
        this.layers.add(VORTEX, x, .05, z, this.t * 4, Math.max(1.8, r * 1.3), 0xd93829, .54 * fade, 4.6, p, 1.65, 0x4a0b10);
        this.spray(e, Math.max(2.4, r * 1.8), 24, FIRE, 0xd93829, .42, 0x4a0b10, 0, .25);
        break;
      case 'boss_phase_shift':
        this.ring(x, z, Math.max(2.8, r) * pulse, 0xd93829, BLAST, .82 * fade);
        this.ring(x, z, Math.max(2.2, r * .75) * pulse, GOLD, FRACTURE, .64 * fade);
        this.layers.add(CROWN, x, .06, z, yaw, Math.max(2.8, r) * pulse, 0xd93829, .62 * fade, 1.35, p, 1.72, 0x4a0b10);
        this.spray(e, Math.max(2.6, r), 22, FIRE, 0xd93829, .42, GOLD, 0, .35);
        break;
      case 'boss_slam':
      case 'troll_slam': {
        const heavy = kind === 'boss_slam';
        const slamR = Math.max(1.8, r);
        this.ring(x, z, slamR * pulse, heavy ? 0xd93829 : 0xc69c58, BLAST, .74 * fade);
        this.layers.add(CROWN, x, .05, z, yaw, slamR * pulse, heavy ? 0xd93829 : 0xc69c58, .54 * fade, heavy ? 1.25 : .9, p, heavy ? 1.55 : 1.25, 0x421510);
        this.spray(e, slamR * .85, heavy ? 16 : 10, FIRE, heavy ? 0xd93829 : 0xc69c58, .34, 0x421510, 0, .22);
        this.spray(e, slamR * .75, heavy ? 8 : 5, SMOKE, 0x473836, .95, 0x261d1c, 0, .20);
        break;
      }
      case 'boss_beam':
      case 'affix_arcane': {
        const heavy = kind === 'boss_beam';
        const beamCol = kind === 'affix_arcane' ? 0xc96dff : color;
        this.arc(x, .75, z, ex, .75, ez, beamCol, .88 * fade, heavy ? .52 : .34, 3);
        if (!this.reduced) this.arc(x, .75, z, ex, .75, ez, 0xfff2d6, .68 * fade, heavy ? .22 : .14, 17);
        this.point(ex, .75, ez, heavy ? .62 : .42, STAR, beamCol, .82 * fade);
        if (this.firing && !this.reduced) {
          for (let i = 0; i < Math.ceil((heavy ? 10 : 6) * this.density); i++) {
            const u = (i + .5) / (heavy ? 10 : 6);
            this.electricSparks(x + (ex - x) * u, .75, z + (ez - z) * u, beamCol, 1);
          }
        }
        break;
      }
      case 'boss_ring':
        this.ring(x, z, Math.max(2.5, r) * pulse, color, BLAST, .80 * fade);
        this.spray(e, Math.max(2.5, r), 14, FIRE, color, .34, 0x4a0b10, 8, .25);
        break;
      case 'boss_poise_recover':
        this.ring(x, z, Math.max(1.8, r) * pulse, BRONZE, SIGIL, .68 * fade);
        this.spray(e, Math.max(1.6, r), 10, STAR, BRONZE, .30, GOLD, 0, .45);
        break;
      case 'affix_frozen':
        this.ring(x, z, Math.max(1.4, r) * pulse, FROST, HEX, .68 * fade);
        this.spray(e, Math.max(1.4, r), 14, ICE, FROST, .38, 0xebfcff, 6, .28);
        break;
      case 'affix_molten':
      case 'affix_molten_death': {
        const bomb = kind === 'affix_molten_death';
        const mR = Math.max(bomb ? 2.2 : 1.5, r);
        this.ring(x, z, mR * pulse, 0xff622e, BLAST, .74 * fade);
        if (bomb) this.layers.add(CROWN, x, .05, z, yaw, mR * pulse, 0xff622e, .52 * fade, 1.05, p, 1.55, 0x540e07);
        this.spray(e, mR, bomb ? 16 : 10, FIRE, 0xff622e, .36, 0x540e07, 0, .25);
        this.spray(e, mR * .7, bomb ? 6 : 4, SMOKE, 0x452b2a, .85, 0x1e1416, 0, .25);
        break;
      }
      case 'affix_shielded':
        this.layers.add(DOME, x, .05, z, yaw, Math.max(1.1, r), CYAN, .44 * fade, Math.max(1.4, r * 1.2), p, 1.30, 0x103859);
        this.helix(x, z, Math.max(1.0, r), 1.6, CYAN, 0xeefaff, 2, 1.0, .62 * fade);
        break;
      case 'affix_berserk':
        this.ring(x, z, Math.max(1.1, r) * pulse, 0xd93829, FRACTURE, .62 * fade);
        this.spray(e, Math.max(1.0, r), 12, FIRE, 0xd93829, .30, 0x4a0b10, 0, .35);
        break;
      case 'affix_vampiric':
        this.arc(x, .75, z, ex, .75, ez, 0xd93829, .78 * fade, .20, 5);
        this.spray(e, .8, 6, GLOW, 0xd93829, .18, 0x4a0b10, 0, .65);
        break;
      case 'elite_spawn':
        this.ring(x, z, Math.max(1.4, r) * pulse, 0xc96dff, FRACTURE, .68 * fade);
        this.spray(e, Math.max(1.2, r), 10, STAR, 0xc96dff, .28, 0xd93829, 0, .32);
        break;
      case 'boar_charge':
        this.spray(e, Math.max(1.0, r), 6, SMOKE, 0x574842, .68, 0x261f1e, 0, .18);
        break;
      case 'sum_golem':
      case 'sum_skelmage':
      case 'sum_turret':
      case 'sum_imp':
        this.ring(x, z, r * pulse, kind === 'sum_golem' ? BRONZE : color, SIGIL, .68 * fade);
        this.spray(e, r, kind === 'sum_imp' ? 22 : 14, tex, color, .40, CYAN);
        if (kind === 'sum_golem' || kind === 'sum_imp') {
          this.spray(e, r, 6, SMOKE, 0x544442, 1.0);
          this.layers.add(CROWN, x, .04, z, yaw, r * pulse, color, .58 * fade, 1.0, p, 1.38);
        }
        break;
      case 'shield':
      case 'vfx_dome_shield':
        this.layers.add(DOME, x, y, z, yaw, r, CYAN, .44 * fade, r, p, 1.25, 0x103859);
        this.helix(x, z, r, 1.85, CYAN, 0xbceaff, 2, 1.05, .64 * fade);
        break;
      case 'heal':
        this.helix(x, z, .60, 2.0, 0x23e589, 0xdeffac, 3, 1.25, .72 * fade);
        this.spray(e, .56, 10, GLOW, 0x40ed92, .22, 0x194d30);
        break;
      case 'crit':
        this.spray(e, .64, 6, STAR, GOLD, .44);
        break;
      case 'breath': {
        const heading = e.endX !== null && e.endZ !== null && (ex !== x || ez !== z)
          ? Math.atan2(ex - x, ez - z) : yaw;
        const angle = (element === 'poison' ? 85 : 100) * Math.PI / 180;
        const height = y || .9;
        // The authored -Z jet has unit length and a 0.56 m skirt. Keep it above the floor.
        this.layers.add(BREATH, x, height, z, heading + Math.PI, r * .87, color, .48 * fade, 1.4, p, 1.55);
        const n = Math.ceil(24 * this.density);
        for (let i = 0; i < n; i++) {
          const a = heading + ((i + .5) / n - .5) * angle;
          const dx = Math.sin(a), dz = Math.cos(a);
          const f = scatter(i), d = r * (.15 + .85 * (this.reduced ? f : clamp(f * .63 + p * .72)));
          const px = x + dx * d, pz = z + dz * d, py = height * (.55 + .55 * scatter(i + 57));
          this.point(px, py, pz, .42 + .36 * f, i % 3 ? tex : GLOW, i % 3 ? color : core, .74 * fade);
          if (i % 3 === 0) this.streak(px, py, pz, dx, 0, dz, .36, d * .58, tex, color, .68 * fade, .5);
        }
        break;
      }
      default: {
        const mask = kind as Mask;
        if (MASKS.includes(mask)) this.layers.add(mask, x, y, z, mask === SLASH ? dir : yaw, r, color, fade, r, p, 1.38);
        this.spray(e, r, 10, element ? tex : STAR, color, .32, core);
        this.point(x, y, z, .64, GLOW, color, fade * .80);
      }
    }
  }

  reset() {
    for (const b of this.bursts) this.releaseBurst(b);
    this.particles.reset();
    this.trails.reset();
    this.lights.reset();
    this.seed = this.t = this.frameDt = this.auraMotes = this.auraRings = 0;
    this.auraQueue.length = 0;
    this.hasLastStaffPos = false;
    this.launchOrigins.clear();
    this.previousShots.clear();
    this.currentShots.clear();
    this.hasPendingStaff = false;
    this.heatWaves.fill(0);
    this.footPending = false;
    this.exit.set(0, 0, 0);
    this.duplicateFields.clear();
    this.fieldPulses.clear();
    this.seen.clear();
    this.active.clear();
    this.warningFrame++;
    this.warningTiming.forEach(this.retireWarning);
    this.current.clear();
    this.selected.length = 0;
    this.tethers.length = 0;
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
