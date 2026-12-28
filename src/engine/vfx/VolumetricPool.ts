import * as THREE from 'three';
import { reserveUpload, upload } from '../VfxProfiles';

// Each mesh supplies a silhouette and a local coordinate system for a procedural
// material. No lighting, textures or uniforms are allocated for individual casts.
const simplex = `
  vec3 gradient3(vec3 cell) {
    vec3 h=fract(cell*vec3(.1031,.11369,.13787));
    h+=dot(h,h.yzx+19.19);
    vec3 g=fract((h.xxy+h.yzz)*h.zyx)*2.-1.;
    return g*inversesqrt(max(.0001,dot(g,g)));
  }
  float simplex3(vec3 p) {
    vec3 cell=floor(p+dot(p,vec3(1./3.)));
    vec3 d0=p-cell+dot(cell,vec3(1./6.));
    vec3 rank=step(d0.yzx,d0);
    vec3 a=min(rank,1.-rank.zxy), b=max(rank,1.-rank.zxy);
    vec3 d1=d0-a+1./6., d2=d0-b+1./3., d3=d0-.5;
    vec4 falloff=max(vec4(.6)-vec4(dot(d0,d0),dot(d1,d1),dot(d2,d2),dot(d3,d3)),0.);
    falloff*=falloff;
    vec4 wave=vec4(dot(d0,gradient3(cell)),dot(d1,gradient3(cell+a)),
                   dot(d2,gradient3(cell+b)),dot(d3,gradient3(cell+1.)));
    return 32.*dot(falloff*falloff,wave);
  }
  float turbulence(vec3 p) {
    float f=.57*simplex3(p);
    p=p.zxy*2.07+vec3(7.2,13.5,-3.4);
    f+=.29*simplex3(p);
    return f+.14*simplex3(p.yzx*2.13-5.7);
  }
`;

const vertex = `
  attribute vec4 aOrigin, aPose, aData, aColors;
  uniform float uTime;
  varying vec3 vLocal, vWorld, vNormal;
  varying vec2 vUv;
  flat varying vec4 vColors, vData;

  // Intrinsic YXZ in radians. A positive quarter-turn around X takes +Y to +Z.
  mat3 orientation(vec3 angles) {
    vec3 s=sin(angles), c=cos(angles);
    return mat3(c.x,0.,-s.x, 0.,1.,0., s.x,0.,c.x)
          *mat3(1.,0.,0., 0.,c.y,s.y, 0.,-s.y,c.y)
          *mat3(c.z,s.z,0., -s.z,c.z,0., 0.,0.,1.);
  }
  void main() {
    vec3 p=position, n=normal;
    vLocal=position;
    vUv=uv;
    vData=aData;
    vColors=aColors;
`;
const project = `
    vec4 world=modelMatrix*vec4(p,1.);
    vWorld=world.xyz;
    vNormal=mat3(modelMatrix)*n;
    gl_Position=projectionMatrix*viewMatrix*world;
  }
`;
const fragment = `
  uniform float uTime, uDetailWidth;
  varying vec3 vLocal, vWorld, vNormal;
  varying vec2 vUv;
  flat varying vec4 vColors, vData;
  vec3 linearTint(float hex) {
    vec3 rgb=mod(floor(hex/vec3(65536.,256.,1.)),256.)/255.;
    return sRGBTransferEOTF(vec4(rgb,1.)).rgb;
  }
  float ridge(float d, float width) {
    return 1.-smoothstep(0.,width*uDetailWidth,abs(d));
  }
  void main() {
    vec3 N=normalize(vNormal), V=normalize(cameraPosition-vWorld);
    float facing=clamp(abs(dot(N,V)),0.,1.);
    float fresnel=pow(1.-facing,2.4);
    vec3 core=linearTint(vColors.x), edge=linearTint(vColors.y);
    float mode=vData.w;
    vec3 light=vec3(0.);
    float opacity=1.;
`;
const finish = `
    float coverage=clamp(opacity*vColors.z,0.,1.);
    if(coverage<.002) discard;
    gl_FragColor=vec4(clamp(light,0.,2.8),coverage);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const fireVertex = `
    float age=aData.x, seed=aData.y;
    vec3 q=position*(1.55+.85*age)+vec3(seed,-uTime*1.8,seed*.74);
    float lobe=turbulence(q);
    float flare=smoothstep(-.15,.68,lobe);
    p*=1.+lobe*(.14+.24*age)+.065*flare;
    p.y+=flare*flare*(.14+.26*age)*smoothstep(-.6,.8,position.y);
    p=aOrigin.xyz+p*aOrigin.w;
`;
const fireFragment = `
    float age=vData.x, seed=vData.y;
    vec3 mid=linearTint(vColors.w);
    vec3 q=vLocal*2.6+vec3(seed,-uTime*1.95,seed*.74);
    float swirl=turbulence(q);
    float flame=turbulence(q*1.92+swirl*1.33-vec3(0.,uTime*.85,0.));
    float heat=clamp(.085+.68*facing+.5*swirl+.32*flame-.48*age,0.,1.);
    // Keep the cool lobes dark. Only the hottest pockets reach white gold.
    vec3 soot=vec3(.012,.008,.009)*(.9+.54*swirl);
    vec3 plasma=mix(soot,edge*1.18,smoothstep(.12,.32,heat));
    plasma=mix(plasma,mid*1.24,smoothstep(.32,.64,heat));
    plasma=mix(plasma,core*vec3(1.78,.84,.19),smoothstep(.62,.84,heat));
    plasma=mix(plasma,core*vec3(2.12,1.8,1.18),smoothstep(.82,1.,heat));
    light=plasma*min(1.18,vData.z*.54);
    float ash=smoothstep(.13,.39,.6+swirl*.52+flame*.39-1.1*smoothstep(.48,1.,age));
    opacity=ash*(1.-smoothstep(.87,1.,age))*(.54+.46*smoothstep(.08,.44,heat))
           *smoothstep(.0,.28,facing+.13*flame);
`;

// Duplicated corners preserve the razor-sharp face normals. U runs across each
// individual facet so the luminous bevel follows the six longitudinal seams.
function crystalGeometry() {
  const positions: number[] = [], uvs: number[] = [];
  function corner(i: number, r: number, y: number, u: number) {
    const a = (i % 6) * Math.PI / 3;
    positions.push(Math.cos(a) * r, y, Math.sin(a) * r);
    uvs.push(u, y);
  }
  for (let i = 0; i < 6; i++) {
    const j = i + 1;
    corner(i, .61, 0, 0); corner(j, .61, 0, 1); corner(0, 0, 0, .5);
    corner(i, .61, 0, 0); corner(i, 1, .61, 0); corner(j, 1, .61, 1);
    corner(i, .61, 0, 0); corner(j, 1, .61, 1); corner(j, .61, 0, 1);
    corner(i, 1, .61, 0); corner(i, .68, .81, 0); corner(j, .68, .81, 1);
    corner(i, 1, .61, 0); corner(j, .68, .81, 1); corner(j, 1, .61, 1);
    corner(i, .68, .81, 0); corner(0, 0, 1, .5); corner(j, .68, .81, 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.computeVertexNormals();
  return g;
}
const crystalVertex = `
    mat3 basis=orientation(aPose.xyz);
    vec3 size=vec3(aOrigin.w,aData.x,aData.y);
    p=aOrigin.xyz+basis*(position*size);
    n=basis*(normal/max(vec3(.0001),size));
`;
const crystalFragment = `
    vec3 ray=refract(-V,N,.755);
    vec3 reflected=reflect(-V,N);
    vec3 key=normalize(vec3(-.47,.79,.39));
    float flash=pow(max(0.,dot(reflected,key)),28.);
    float pane=clamp(.5+.52*dot(N,key)+.21*ray.y,.0,1.);
    float depth=vLocal.y;
    float tip=max(0.,(depth-.81)/.19);
    float border=max(0.,min(vUv.x,1.-vUv.x)-tip*.5);
    // Filter subpixel bevels without lighting an entire narrow facet.
    vec2 width=max(vec2(.059,.012)*uDetailWidth,.92*fwidth(vUv));
    vec2 weight=min(vec2(1.),vec2(.092,.017)/width);
    float seam=1.-smoothstep(.0,width.x,border);
    float cuts=max(.51*(1.-smoothstep(.0,width.y,abs(depth-.81))),
                   .23*(1.-smoothstep(.0,width.y,abs(depth-.61))));
    float bevel=max(seam*weight.x,cuts*weight.y);
    float path=vUv.x+ray.x*.33+.17*sin(8.*depth+ray.z*4.+uTime*1.7);
    float vein=ridge(path-.48,.076)+.43*ridge(path-.64+.18*sin(depth*16.),.043);
    float inner=pow(max(0.,1.-abs(2.*vUv.x-1.)),1.6);
    // Even a near-white ice tint absorbs red through the thick facets.
    float ice=smoothstep(.0,.24,min(edge.g,edge.b)-edge.r);
    vec3 transmitted=mix(edge,core,.15)*mix(vec3(1.),vec3(.075,.45,.94),ice);
    vec3 glass=transmitted*(.04+.56*pane*pane)*(.6+.4*depth);
    float glint=bevel*(.29+.46*pane+.36*fresnel)+.66*flash*inner+.42*tip*tip*tip;
    light=glass+transmitted*(.055*inner+.19*vein+.12*fresnel)
          +mix(edge,core,.42+.38*pane)*min(2.45,vColors.w*glint);
    opacity=clamp(.76+.11*pane+.22*bevel+.13*tip,0.,1.);
`;

const domeVertex = `
    float phase=aData.x;
    float expansion=1.-pow(1.-phase,3.);
    float width=aOrigin.w*(.14+.86*expansion);
    float lift=aData.y*(.23+.77*sin(phase*2.72));
    float roll=turbulence(position*3.2-vec3(0.,uTime*1.8,0.));
    float ripple=1.+roll*.075*smoothstep(.03,.62,position.y);
    vec3 scale=vec3(width,lift,width);
    p=aOrigin.xyz+position*scale*ripple;
    n=normal/max(vec3(.0001),scale);
`;
const domeFragment = `
    float phase=vData.x, h=vLocal.y;
    float ice=step(.5,mode)*(1.-step(1.5,mode));
    float arc=step(1.5,mode)*(1.-step(2.5,mode));
    float steam=step(2.5,mode);
    float flow=uTime*(1.35+arc*1.94+steam*.4);
    float n=turbulence(vLocal*vec3(3.7,2.3,3.7)-vec3(0.,flow,0.));
    float angle=atan(vLocal.z,vLocal.x+.0001);
    float facets=abs(cos(angle*3.));
    float phaseBand=h*15.+n*(4.3+arc*7.)+ice*facets*2.6-flow*3.;
    float band=pow(.5+.5*cos(phaseBand),3.+arc*6.);
    float filament=ridge(sin(.48*phaseBand),.13);
    float frost=ice*ridge(facets,.12)*(1.-smoothstep(.53,.98,h));
    // Feather before the equator, including the grazing back of the shell.
    float radial=length(vLocal.xz)+.13*n;
    float feather=(1.-smoothstep(.80,.995,radial))*smoothstep(.0,.25,h);
    float mist=smoothstep(.57,.91,radial)*smoothstep(-.26,.34,n);
    float breakup=smoothstep(.01,.33,.88+.57*n+.13*band-phase*(.64+max(0.,h)*.56));
    float plasma=band*.42+filament*.5+frost+smoothstep(.31,.69,n)*.28;
    float hot=clamp(.31*plasma+.24*filament+.16*frost,0.,1.);
    light=mix(edge*(.64+.28*band),core*1.38,hot*hot);
    float density=.024+.043*steam+.38*plasma+.14*mist+.11*fresnel*band;
    opacity=min(.54,density)*breakup*feather*smoothstep(.015,.28,facing)*(1.-smoothstep(.61,1.,phase));
`;

const ringVertex = `
    float radial=clamp((length(position.xy)-.18)/.82,0.,1.);
    vec2 dir=normalize(position.xy);
    float r=mix(aData.x,aOrigin.w,radial);
    mat3 basis=orientation(aPose.xyz);
    float curl=(1.-radial)*(1.-radial);
    p=vec3(dir.x*r,aOrigin.w*(.067*curl+.012*sin(radial*13.-uTime*aData.y)),-dir.y*r);
    p=aOrigin.xyz+basis*p;
    n=basis*vec3(0.,1.,0.);
    vLocal=vec3(dir.x,radial,-dir.y);
`;
const ringFragment = `
    float r=vLocal.y, time=uTime*vData.y;
    vec2 dir=normalize(vLocal.xz);
    float blade=step(.5,mode)*(1.-step(1.5,mode));
    float water=step(1.5,mode)*(1.-step(2.5,mode));
    float lava=step(2.5,mode);
    float spin=time+log(.19+r)*(2.24+water*.84-blade*.72);
    float c=cos(spin),s=sin(spin);
    vec2 q=mat2(c,s,-s,c)*dir;
    float stream=turbulence(vec3(q*(1.55+r),r*7.-time*.35));
    float armPhase=atan(q.y,q.x)*(3.+blade*3.+water+lava)+stream*(1.7+lava*1.8);
    float arms=pow(.5+.5*cos(armPhase),3.6+blade*5.);
    float lace=ridge(sin(r*39.+stream*3.7+armPhase),.17);
    float filament=clamp(.68*arms+lace*.41+.37*stream,.0,1.);
    float crescent=pow(max(0.,dot(dir,vec2(-.8,.6))),2.1);
    float inner=exp(-r*22.), orbit=ridge(r-.105,.019);
    float hot=clamp(filament*.51+inner+.2*orbit+crescent*.6,0.,1.);
    light=mix(edge*edge*(1.69+.49*stream),core*2.45,hot*hot)+core*(.58*orbit+.45*inner);
    light+=vec3(.22,.48,.82)*crescent*filament*(1.-lava);
    float density=.102+.77*filament+.79*inner+.38*orbit+.12*crescent;
    opacity=density*(1.-smoothstep(.54,1.,r+.09*stream))*(.72+.28*facing);
`;

const boulderVertex = `
    mat3 basis=orientation(aPose.xyz);
    float gravity=step(.5,aData.w)*(1.-step(1.5,aData.w));
    float ice=step(1.5,aData.w);
    float crag=turbulence(position*2.7+vec3(1.8,3.6,.52));
    float ridgeHeight=abs(simplex3(position*5.3))-.35;
    vec3 rock=position*(1.+.22*crag+.095*ridgeHeight);
    if(aData.w<.5) rock*=1.+.14*crag+.11*ridgeHeight;
    rock.y*=1.+.24*ice;
    p=aOrigin.xyz+basis*mix(rock,position,gravity)*aOrigin.w;
    n=basis*normal;
`;

// The gap between the two closest cell distances is zero on the fracture.
// Evaluate the field in object space to avoid seams when the meteor tumbles.
const faults = `
  float cracks(vec3 p) {
    vec3 cell=floor(p), f=fract(p);
    vec2 best=vec2(10.);
    for(int z=-1;z<=1;z++) for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){
      vec3 offset=vec3(float(x),float(y),float(z));
      vec3 d=offset+.5+.4*gradient3(cell+offset)-f;
      float dist=dot(d,d);
      best=vec2(min(best.x,dist),min(best.y,max(best.x,dist)));
    }
    return sqrt(best.y)-sqrt(best.x);
  }
`;
const boulderFragment = `
    vec3 facet=normalize(cross(dFdx(vWorld),dFdy(vWorld)));
    vec3 key=normalize(vec3(-.48,.78,.54));
    float diffuse=clamp(.24+.76*dot(facet,key),.0,1.);
    if(mode>.5 && mode<1.5) {
      // Deflect the virtual sky around the photon orbit. The center absorbs it.
      vec3 bent=reflect(-V,N);
      float angle=atan(bent.z,bent.x+.0001);
      float lens=angle*3.+1.3*log(max(.018,facing))-uTime*1.72;
      float streak=.52+.48*cos(lens+1.54*turbulence(bent*2.6+uTime*.3));
      float halo=pow(1.-facing,2.32), orbit=ridge(facing-.29,.084);
      float secondary=ridge(facing-.5,.025);
      light=edge*(halo*(1.31+streak)+.38*secondary)+mix(edge,core,.47)
           *orbit*(1.58+.93*streak)+vec3(1.15)*pow(halo,3.);
    } else {
      float mineral=turbulence(vLocal*6.3);
      float gloss=pow(max(.0,dot(reflect(-V,facet),key)),29.);
      if(mode<.5) {
        // Warp the faults with the rock. Vary their aperture so some seal over.
        float fold=simplex3(vLocal.zxy*2.65+3.1);
        float chips=simplex3(vLocal.yzx*18.7+mineral);
        vec3 rock=vLocal*vec3(1.74,2.47,1.63)+vec3(mineral,fold,-mineral)*.47;
        float gap=cracks(rock+chips*.023);
        float pressure=smoothstep(-.34,.29,fold+.62*mineral+.19*chips);
        float width=.026+.108*pressure;
        float aperture=max(width*uDetailWidth,.68*fwidth(gap));
        float fissure=(1.-smoothstep(.0,aperture,gap))*smoothstep(.015,.47,pressure)
                      *(width*uDetailWidth/aperture);
        float ledge=ridge(gap-width*1.35,.054)*pressure;
        float grit=clamp(.44+mineral+.51*abs(chips),.04,1.);
        vec3 basalt=core*(.17+.97*diffuse)*grit+vec3(.073,.055,.047)*diffuse*diffuse*grit*grit;
        basalt*=smoothstep(.0,width,gap)+.42*ledge;
        float molten=fissure*(.88+.12*sin(uTime*3.2+mineral*6.));
        light=basalt+edge*(.085*gloss+.053*fresnel+.13*ledge+1.85*molten)
             +vec3(1.1,.56,.054)*molten*molten;
      } else {
        float gap=cracks(vLocal*2.19+mineral*.24);
        float vein=ridge(gap,.088), seam=exp(-gap*8.);
        vec3 ray=refract(-V,facet,.76);
        float strata=.5+.5*cos(dot(vLocal+ray*.37,vec3(8.,13.,2.))+mineral*4.);
        light=mix(core*.29,edge*.94,.25+.51*diffuse+.19*strata)
             +edge*(.53*seam+1.32*vein+fresnel)+vec3(1.92)*gloss;
        opacity=.71+.25*fresnel+.21*seam;
      }
    }
`;

const gemVertex = `
    float coin=step(.5,aData.w)*(1.-step(1.5,aData.w));
    float soul=step(1.5,aData.w)*(1.-step(2.5,aData.w));
    float relic=step(2.5,aData.w);
    vec3 size=mix(vec3(1.,1.46+soul*.44+relic*.23,1.),vec3(1.14,1.1,.32),coin);
    mat3 basis=orientation(vec3(0.,-.93,relic*.21))*orientation(vec3(aPose.x,0.,0.));
    p=aOrigin.xyz+basis*(position*size)*aOrigin.w;
    n=basis*(normal/size);
`;
const gemFragment = `
    float coin=step(.5,mode)*(1.-step(1.5,mode));
    float soul=step(1.5,mode)*(1.-step(2.5,mode));
    float relic=step(2.5,mode);
    vec3 L=normalize(vec3(cos(uTime*2.1),.44,sin(uTime*2.1)));
    vec3 R=reflect(-V,N);
    float flash=pow(max(.0,dot(R,L)),29.);
    float pane=.5+.5*dot(N,normalize(vec3(-.76,.15,-.77)));
    vec3 bary=abs(vLocal)/.32;
    float seam=ridge(min(bary.x,min(bary.y,bary.z)),.048);
    // Three reflected triangular cuts per facet. Their relative brightness
    // changes as the gem turns, with a narrow moving highlight along each cut.
    vec3 cuts=step(bary.yzx,bary)*step(bary.zxy,bary);
    float bevel=dot(cuts,vec3(.31,1.,.63));
    float glint=ridge(dot(bary,vec3(.37,1.,-.49))-.19-.52*sin(uTime*2.6+1.4*N.x),.086);
    float glow=pow(1.-clamp(bary.y,0.,1.),3.)*(.36+.33*soul);
    vec3 cut=mix(core*core*.105,core*1.63,pane*pane)*(.16+bevel);
    light=cut+edge*(flash*2.4+glint*(.13+.36*coin)+fresnel*.14+seam*(.16+relic*.41))
         +mix(core*core,edge,.097)*(glow+seam*.61+bevel*.16);
`;

const waveVertex = `
    float t=position.y+.5, phase=aData.x;
    vec2 dir=normalize(position.xz);
    float lift=.32+.68*sin(phase*2.94);
    float churn=turbulence(vec3(dir*3.4,-uTime*2.15));
    float crown=smoothstep(-.19,.58,churn);
    float radius=aOrigin.w*(.43+.57*(1.-pow(1.-phase,3.)));
    float roll=.16*sin(t*3.84)+t*t*(.23+.12*crown);
    p.xz=dir*radius*(length(position.xz)+roll);
    p.y=t*aData.y*lift*(.73+.54*t*crown+.23*churn);
    p=aOrigin.xyz+orientation(aPose.xyz)*p;
    n=orientation(aPose.xyz)*vec3(dir.x,.33-.67*t,dir.y);
    vLocal=vec3(dir.x,t,dir.y);
`;

const caustics = `
  float causticGap(vec2 p, float time) {
    vec2 cell=floor(p), f=fract(p), best=vec2(10.);
    for(int i=-1;i<=1;i++) for(int j=-1;j<=1;j++) {
      vec2 offset=vec2(float(i),float(j));
      vec2 key=cell+offset;
      key.x=mod(key.x,16.);
      vec2 h=fract(sin(vec2(dot(key,vec2(27.6,51.3)),dot(key,vec2(65.2,13.4))))*5931.42);
      vec2 d=offset+.5+.38*sin(h*6.283185+time*2.62)-f;
      float dist=dot(d,d);
      best=vec2(min(best.x,dist),min(best.y,max(best.x,dist)));
    }
    return sqrt(best.y)-sqrt(best.x);
  }
`;
const waveFragment = `
    float h=vLocal.y, phase=vData.x;
    float mixFlow=turbulence(vLocal*4.3-vec3(0.,uTime*2.,0.));
    float gap=causticGap(vec2(vUv.x*16.,h*2.96-uTime*1.17)+mixFlow*.39,uTime);
    float net=ridge(gap,.13), inner=ridge(gap,.047);
    float roll=h+.17*mixFlow+.055*net;
    float crest=smoothstep(.61,.91,roll);
    float lip=ridge(roll-.9,.083);
    float foam=clamp(lip*(.28+.72*net)+crest*(.56*inner+.19*net),0.,1.);
    vec3 ocean=core*vec3(.045,.19,.56)*(.62+.55*h+.24*mixFlow);
    vec3 caustic=vec3(.018,.33,.64)*(net*.44+inner*.4+.23*fresnel);
    light=mix(ocean+caustic,edge*1.12,foam);
    opacity=(.24+.14*net+.065*fresnel+.30*foam)*smoothstep(.0,.28,h)
           *(1.-smoothstep(.89,1.,h))*(1.-smoothstep(.57,1.,phase));
`;

const boltVertex = `
    float t=position.y+.5, seed=aData.x;
    vec3 axis=normalize(aPose.xyz-aOrigin.xyz);
    vec3 ref=abs(axis.y)>.94 ? vec3(1.,0.,0.) : vec3(0.,1.,0.);
    vec3 right=normalize(cross(axis,ref)), front=cross(right,axis);
    float pin=min(1.,19.*t*(1.-t));
    // Correlated large bends and small, sharp branches. All vertices of an
    // axial slice share the center. The offset AND width vanish at either end.
    vec3 q=vec3(t*5.6,seed,uTime*6.8);
    float lateral=turbulence(q)+.27*simplex3(q*vec3(5.,1.,1.7));
    float depth=turbulence(q.zxy+4.88)+.27*simplex3(q*vec3(6.,1.,1.1)+7.43);
    vec3 center=mix(aOrigin.xyz,aPose.xyz,t)+pin*aData.y*(lateral*right+depth*front);
    n=right*normal.x+front*normal.z;
    p=center+n*aOrigin.w*pin*(.94+.16*simplex3(q*3.));
    vLocal.y=t;
`;
const boltFragment = `
    float current=.83+.17*cos(vLocal.y*46.-uTime*32.+vData.x);
    float filament=pow(facing,4.8);
    float ion=pow(facing,.54);
    light=mix(edge*1.83,core*2.8,filament)+vec3(.6,.63,.86)*pow(filament,3.);
    light*=current;
    opacity=clamp(.14+.82*ion+.25*filament,0.,1.);
`;

function instanceAttribute(capacity: number) {
  const attribute = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
  attribute.setUsage(THREE.DynamicDrawUsage);
  // Reserve the reusable upload descriptor here, even for rarely used casts.
  reserveUpload(attribute);
  return attribute;
}

class VolumeBatch {
  readonly geometry = new THREE.InstancedBufferGeometry();
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  private readonly origin: THREE.InstancedBufferAttribute;
  private readonly pose: THREE.InstancedBufferAttribute;
  private readonly data: THREE.InstancedBufferAttribute;
  private readonly colors: THREE.InstancedBufferAttribute;
  count = 0;

  constructor(scene: THREE.Object3D, uniforms: Record<string, THREE.IUniform>, name: string,
    readonly capacity: number, shape: THREE.BufferGeometry, vertexCode: string, fragmentCode: string,
    order: number, blending: THREE.Blending, side: THREE.Side = THREE.FrontSide, helpers = '') {
    const g = this.geometry;
    // Transfer the base buffers by reference. Only the instanced geometry is
    // submitted to the GPU, and owns these buffers for the lifetime of the pool.
    g.setIndex(shape.index);
    g.setAttribute('position', shape.attributes.position);
    g.setAttribute('normal', shape.attributes.normal);
    g.setAttribute('uv', shape.attributes.uv);
    g.setAttribute('aOrigin', this.origin = instanceAttribute(capacity));
    g.setAttribute('aPose', this.pose = instanceAttribute(capacity));
    g.setAttribute('aData', this.data = instanceAttribute(capacity));
    g.setAttribute('aColors', this.colors = instanceAttribute(capacity));
    g.instanceCount = 0;
    const material = new THREE.ShaderMaterial({
      name: 'ds_vfx_volume_' + name,
      uniforms, vertexShader: simplex + vertex + vertexCode + project,
      fragmentShader: simplex + helpers + fragment + fragmentCode + finish,
      transparent: true, depthWrite: false, depthTest: true, toneMapped: true,
      forceSinglePass: true, side, blending,
    });
    this.mesh = new THREE.Mesh(g, material);
    this.mesh.name = material.name;
    this.mesh.renderOrder = order;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  // Origin contains a world-space anchor and radius. Pose carries YXZ angles
  // or the other endpoint of a bolt. Colors use exact 24-bit sRGB integers.
  push(x: number, y: number, z: number, radius: number, yaw: number, pitch: number, roll: number,
    a: number, b: number, c: number, mode: number, primary: number, secondary: number,
    alpha: number, extra = 0) {
    if (this.count >= this.capacity || alpha <= 0 || radius <= 0) return;
    const i = this.count++;
    this.origin.setXYZW(i, x, y, z, radius);
    this.pose.setXYZW(i, yaw, pitch, roll, 0);
    this.data.setXYZW(i, a, b, c, mode);
    this.colors.setXYZW(i, primary, secondary, alpha, extra);
  }

  flush() {
    const count = this.count;
    this.mesh.visible = count > 0;
    this.geometry.instanceCount = count;
    if (!count) return;
    upload(this.origin, count);
    upload(this.pose, count);
    upload(this.data, count);
    upload(this.colors, count);
  }

  dispose() {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.mesh.material.dispose();
  }
}

const unit = (value: number) => Math.min(1, Math.max(0, value));

/** Frame-local primitives. All distances are metres, all angles are radians. */
export class VolumetricPool {
  private readonly fireballs: VolumeBatch;
  private readonly crystals: VolumeBatch;
  private readonly domes: VolumeBatch;
  private readonly rings: VolumeBatch;
  private readonly boulders: VolumeBatch;
  private readonly gems: VolumeBatch;
  private readonly waves: VolumeBatch;
  private readonly bolts: VolumeBatch;
  private readonly batches: readonly VolumeBatch[];

  constructor(scene: THREE.Object3D, mobile: boolean, uTime: THREE.IUniform<number>) {
    const uniforms = { uTime, uDetailWidth: { value: mobile ? 1.28 : 1 } };
    this.fireballs = new VolumeBatch(scene, uniforms, 'fireball', 64,
      new THREE.IcosahedronGeometry(1, 3), fireVertex, fireFragment, 26, THREE.NormalBlending);
    this.crystals = new VolumeBatch(scene, uniforms, 'crystal', 128,
      crystalGeometry(), crystalVertex, crystalFragment, 26, THREE.NormalBlending);
    this.domes = new VolumeBatch(scene, uniforms, 'shockDome', 48,
      new THREE.SphereGeometry(1, 32, 16, 0, Math.PI * 2, 0, Math.PI * .54),
      domeVertex, domeFragment, 23, THREE.AdditiveBlending, THREE.DoubleSide);
    this.rings = new VolumeBatch(scene, uniforms, 'accretionRing', 32,
      new THREE.RingGeometry(.18, 1, 64, 4), ringVertex, ringFragment, 24, THREE.AdditiveBlending, THREE.DoubleSide);
    this.boulders = new VolumeBatch(scene, uniforms, 'boulder', 32,
      new THREE.IcosahedronGeometry(1, 3), boulderVertex, boulderFragment, 26, THREE.NormalBlending, THREE.FrontSide, faults);
    this.gems = new VolumeBatch(scene, uniforms, 'gem', 128,
      new THREE.OctahedronGeometry(.32, 0), gemVertex, gemFragment, 31, THREE.NormalBlending);
    this.waves = new VolumeBatch(scene, uniforms, 'waterWave', 64,
      new THREE.CylinderGeometry(.58, 1, 1, 32, 4, true), waveVertex, waveFragment, 26,
      THREE.NormalBlending, THREE.DoubleSide, caustics);
    this.bolts = new VolumeBatch(scene, uniforms, 'boltTube', 96,
      new THREE.CylinderGeometry(1, 1, 1, 12, 48, true), boltVertex, boltFragment, 30, THREE.AdditiveBlending);
    this.batches = [this.fireballs, this.crystals, this.domes, this.rings,
      this.boulders, this.gems, this.waves, this.bolts];
  }

  begin() {
    for (let i = 0; i < this.batches.length; i++) this.batches[i].count = 0;
  }

  fireball(x: number, y: number, z: number, radius: number, age: number, intensity: number,
    colorCore: number, colorMid: number, colorEdge: number, seed: number) {
    if (age >= 1 || intensity <= 0) return;
    this.fireballs.push(x, y, z, radius, 0, 0, 0, unit(age), seed % 1024, intensity, 0,
      colorCore, colorEdge, 1, colorMid);
  }

  /** Base at the anchor, tip along +Y, with independent radial X/Z scales. */
  crystal(x: number, y: number, z: number, scaleX: number, scaleY: number, scaleZ: number,
    yaw: number, pitch: number, roll: number, colorCore: number, colorEdge: number, alpha: number, hdr: number) {
    if (scaleY <= 0 || scaleZ <= 0) return;
    this.crystals.push(x, y, z, scaleX, yaw, pitch, roll, scaleY, scaleZ, 0, 0,
      colorCore, colorEdge, alpha, hdr);
  }

  shockDome(x: number, y: number, z: number, radius: number, height: number, progress: number,
    colorCore: number, colorEdge: number, alpha: number, mode: number) {
    if (progress >= 1 || height <= 0) return;
    this.domes.push(x, y, z, radius, 0, 0, 0, unit(progress), height, 0, mode, colorCore, colorEdge, alpha);
  }

  accretionRing(x: number, y: number, z: number, innerScale: number, outerScale: number,
    tiltX: number, tiltZ: number, yaw: number, colorCore: number, colorEdge: number,
    alpha: number, speed: number, mode: number) {
    if (innerScale >= outerScale) return;
    this.rings.push(x, y, z, outerScale, yaw, tiltX, tiltZ, Math.max(0, innerScale), speed, 0,
      mode, colorCore, colorEdge, alpha);
  }

  boulder(x: number, y: number, z: number, radius: number, yaw: number, pitch: number, roll: number,
    colorCrust: number, colorMagma: number, alpha: number, mode: number) {
    this.boulders.push(x, y, z, radius, yaw, pitch, roll, 0, 0, 0, mode, colorCrust, colorMagma, alpha);
  }

  gem(x: number, y: number, z: number, scale: number, yaw: number, colorMain: number,
    colorSpec: number, alpha: number, mode: number) {
    this.gems.push(x, y, z, scale, yaw, 0, 0, 0, 0, 0, mode, colorMain, colorSpec, alpha);
  }

  waterWave(x: number, y: number, z: number, radius: number, height: number, yaw: number,
    progress: number, colorDeep: number, colorFoam: number, alpha: number) {
    if (progress >= 1 || height <= 0) return;
    this.waves.push(x, y, z, radius, yaw, 0, 0, unit(progress), height, 0, 0, colorDeep, colorFoam, alpha);
  }

  boltTube(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, radius: number,
    colorCore: number, colorEdge: number, alpha: number, seed: number, jag: number) {
    const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
    if (dx * dx + dy * dy + dz * dz < 1e-10) return;
    this.bolts.push(x0, y0, z0, radius, x1, y1, z1, seed % 1024, jag, 0, 0, colorCore, colorEdge, alpha);
  }

  flush() {
    for (let i = 0; i < this.batches.length; i++) this.batches[i].flush();
  }

  reset() {
    this.begin();
    this.flush();
  }

  dispose() {
    this.reset();
    for (let i = 0; i < this.batches.length; i++) this.batches[i].dispose();
  }
}
