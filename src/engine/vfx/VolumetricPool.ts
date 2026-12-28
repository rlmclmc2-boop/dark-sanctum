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
  // Filter the signed distance before folding it around the centreline. Preserve
  // coverage when the whole stroke projects to less than one physical pixel.
  float ridge(float d, float width) {
    float px=max(.00001,.5*fwidth(d));
    float w=width*uDetailWidth, r=max(w,px);
    return (1.-smoothstep(r-px,r+px,abs(d)))*w/r;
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
    vec3 q=position*vec3(1.6,.96,1.6)+vec3(seed,-uTime*1.32,seed*.74);
    float lobe=simplex3(q);
    float flare=smoothstep(-.22,.55,lobe)*smoothstep(-.6,.8,position.y);
    p*=1.+lobe*(.046+.058*age);
    p.y+=flare*(.16+.17*age);
    p.x+=flare*.11*sin(position.y*3.7+seed-uTime*2.4);
    p.z-=flare*.08;
    p=aOrigin.xyz+p*aOrigin.w;
`;
const fireFragment = `
    float age=vData.x, seed=vData.y;
    vec3 mid=linearTint(vColors.w);
    float rise=dot(vLocal.yz,vec2(3.7,-3.1))-uTime*3.2+seed;
    vec3 q=vLocal*vec3(2.2,1.32,2.2)+vec3(seed,-uTime*1.82,seed*.74);
    float curl=simplex3(q+vec3(.36*sin(rise),0.,.24*cos(rise)));
    float eddy=simplex3(q.zxy*1.87+vec3(.33*curl,.7,-.51*uTime));
    float tongue=sin(10.2*vLocal.x+2.45*curl+1.35*sin(rise));
    float up=dot(vLocal.yz,vec2(.5,-.8660254));
    float notch=smoothstep(-.35,.86,up)*(.29-.26*tongue);
    float density=facing+.23*curl+.12*eddy-notch-.13;
    float aa=.5*fwidth(density);
    float filament=.5+.5*sin(3.6*rise+5.2*curl+1.5*eddy);
    float heat=.055+.94*facing*facing*facing+.32*curl+.13*eddy+.105*tongue
              +.15*filament*filament-.51*notch-.39*age;
    float warm=smoothstep(.08,.52,mid.r-max(mid.g,mid.b));
    // Radiance falls off continuously into transparent crimson. Only the
    // hottest filaments reach white, even when adjacent vents overlap.
    vec3 crimson=mix(edge*1.38,vec3(.72,.002,.001),warm);
    vec3 orange=mix(mid*1.68,vec3(1.60,.095,.001),warm);
    vec3 gold=mix(core*1.86,vec3(2.53,.76,.008),warm);
    vec3 white=mix(core,vec3(1.,.95,.55),warm)*2.78;
    light=mix(crimson,orange,smoothstep(.12,.48,heat));
    light=mix(light,gold,smoothstep(.57,.79,heat));
    light=mix(light,white,smoothstep(.90,1.12,heat));
    light*=min(1.13,.48+.38*vData.z);
    float convection=smoothstep(.035,.55,density+.25*tongue+.21*eddy-age*.71);
    opacity=smoothstep(.01-aa,.56+aa,density)*(.11+.89*convection)
           *(1.-smoothstep(.4,1.,age))*min(1.,vData.z);
    // Without the HDR composer, blending happens after display conversion.
    // Reserve headroom for the trail and the contact sparks in that path.
    #ifdef TONE_MAPPING
      opacity*=.64;
    #endif
`;

// The strip is anchored in world space. Bend only its cross-section in the
// camera plane so the projected trail stays joined through a steep descent.
const plasmaVertex = `
    float t=uv.x, seed=aData.y;
    vec3 axis=aPose.xyz-aOrigin.xyz;
    vec3 side=cross(cameraPosition-aOrigin.xyz,axis);
    side=dot(side,side)>.00001 ? normalize(side) : vec3(1.,0.,0.);
    float flow=seed+8.*t-6.*uTime;
    float bend=t*(1.-t)*(.38*sin(flow)+.17*sin(1.81*flow));
    float width=(1.-t*t)*(1.21+.11*sin(1.5*flow));
    p=aOrigin.xyz+t*axis+side*aOrigin.w*(bend+(uv.y*2.-1.)*width);
    n=normalize(cameraPosition-p);
`;
const plasmaFragment = `
    float t=vUv.x, lateral=vUv.y*2.-1.;
    float flow=10.*t-8.*uTime+vData.y;
    float x=lateral+.14*sin(flow)*t;
    float strand=x+.47*sin(flow*.63+.4)+.07*sin(flow*1.52);
    float wisp=x-.57*cos(flow*.48+.24);
    float column=exp(-7.*x*x);
    float silk=exp(-92.*strand*strand)+.76*exp(-120.*wisp*wisp);
    float heat=clamp((.72*column+.52*silk)*(1.-.72*t),0.,1.);
    vec3 mid=linearTint(vColors.w);
    light=mix(edge*1.18,mid*1.88,smoothstep(.04,.52,heat));
    light=mix(light,core*2.16,smoothstep(.72,1.,heat));
    opacity=(.55*column+.54*silk+.13)*(1.-smoothstep(.61,1.,abs(lateral)))
           *smoothstep(.0,.16,t)*(1.-smoothstep(.32,1.,t));
    #ifdef TONE_MAPPING
      opacity*=.7;
    #endif
`;

// Duplicated corners preserve the razor-sharp face normals. U runs across each
// individual facet so the luminous bevel follows the six longitudinal seams.
function crystalGeometry(enclosure = false) {
  const base = enclosure ? 1 : .61, shoulder = enclosure ? .96 : .68;
  const crown = enclosure ? .72 : .81;
  const positions: number[] = [], uvs: number[] = [];
  function corner(i: number, r: number, y: number, u: number) {
    const a = (i % 6) * Math.PI / 3;
    positions.push(Math.cos(a) * r, y, Math.sin(a) * r);
    uvs.push(u, y);
  }
  for (let i = 0; i < 6; i++) {
    const j = i + 1;
    corner(i, base, 0, 0); corner(j, base, 0, 1); corner(0, 0, 0, .5);
    corner(i, base, 0, 0); corner(i, 1, .61, 0); corner(j, 1, .61, 1);
    corner(i, base, 0, 0); corner(j, 1, .61, 1); corner(j, base, 0, 1);
    corner(i, 1, .61, 0); corner(i, shoulder, crown, 0); corner(j, shoulder, crown, 1);
    corner(i, 1, .61, 0); corner(j, shoulder, crown, 1); corner(j, 1, .61, 1);
    corner(i, shoulder, crown, 0); corner(0, 0, 1, .5); corner(j, shoulder, crown, 1);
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
    // The adjacent hexagonal faces are rotated by +/- 60 degrees. Flag only
    // back-facing neighbours, so internal bevels never open transparent cracks.
    vec3 eye=transpose(basis)*(cameraPosition-p)/size;
    float side=.5*dot(normal.xz,eye.xz)+normal.y*eye.y;
    float turn=.8660254*dot(vec2(normal.z,-normal.x),eye.xz);
    vData.xy=step(vec2(side+turn,side-turn),vec2(0.));
`;
const crystalFragment = `
    vec3 ray=refract(-V,N,.755);
    vec3 reflected=reflect(-V,N);
    vec3 key=normalize(vec3(-.47,.79,.39));
    float flash=pow(max(0.,dot(reflected,key)),38.);
    float pane=clamp(.51+.46*dot(N,key)+.12*ray.y,.0,1.);
    float depth=vLocal.y;
    float crown=mode>.5 ? .72 : .81;
    float tip=clamp((depth-crown)/(1.-crown),0.,1.);
    vec2 border=vec2(vUv.x,1.-vUv.x)-.5*tip;
    float seamWidth=mode>.5 ? .010 : .041;
    float seam=max(ridge(border.x,seamWidth),ridge(border.y,seamWidth));
    float cuts=max(.75*ridge(depth-.81,.007),.42*ridge(depth-.61,.005));
    float bevel=max(seam,cuts);
    float path=vUv.x+.36*ray.x-.54*depth+.075*sin(4.*depth+ray.z*3.+uTime*1.3);
    float refraction=ridge(path-.17,.036)+.35*ridge(path-.32,.018);
    float ice=smoothstep(.025,.23,edge.b-edge.r)*smoothstep(.0,.065,edge.g-edge.r);
    vec3 deep=mix(edge*.21,vec3(.003,.018,.21),ice);
    vec3 shallow=mix(mix(edge,core,.42),vec3(.022,.7,1.19),ice);
    float transmission=smoothstep(.24,1.09,.63*depth+.48*pane+.16*ray.x);
    vec3 glass=mix(deep,shallow,transmission)*(.29+.64*pane);
    float glint=bevel*(.48+.44*pane+.27*fresnel)+flash*.81+.38*tip*tip;
    light=glass+shallow*(.29*refraction+.12*fresnel)
          +mix(edge,core,.74+.25*pane)*min(2.36,vColors.w*glint);
    vec2 silhouette=mix(vec2(1.),smoothstep(vec2(0.),max(vec2(.0001),.78*fwidth(border)),border),vData.xy);
    if(mode>.5) {
      // Vertical, translucent panes leave the trapped actor visible. The
      // six converging cap edges and beveled foot carry the brightest light.
      float lines=max(max(seam,.72*ridge(depth-crown,.003)),ridge(depth-.012,.004));
      float gleam=clamp(.68*lines+.24*refraction+.21*tip,0.,1.);
      float crownLight=smoothstep(crown-.02,crown+.02,depth);
      vec3 plane=mix(deep,edge,.1+.86*pane);
      light=mix(plane*(.81+.42*crownLight),core*1.65,gleam);
      opacity=.115+.105*pane+.36*lines+.105*tip+.085*refraction;
    } else {
      opacity=min(1.,.74+.15*pane+.23*bevel+.14*tip+.1*fresnel);
    }
    opacity*=min(silhouette.x,silhouette.y);
`;

const domeVertex = `
    float phase=aData.x;
    float expansion=1.-pow(1.-phase,3.);
    float width=aOrigin.w*(.14+.86*expansion);
    float lift=aData.y*(.23+.77*sin(phase*2.72));
    float roll=simplex3(position*1.85-vec3(0.,uTime*1.15,0.));
    float ripple=1.+roll*.045*smoothstep(.03,.62,position.y);
    vec3 scale=vec3(width,lift,width);
    p=aOrigin.xyz+position*scale*ripple;
    n=normal/max(vec3(.0001),scale);
`;
const domeFragment = `
    float phase=vData.x, h=vLocal.y;
    float ice=step(.5,mode)*(1.-step(1.5,mode));
    float arc=step(1.5,mode)*(1.-step(2.5,mode));
    float steam=step(2.5,mode);
    float flow=uTime*(1.32+arc*1.43+steam*.38);
    float roll=sin(3.8*vLocal.x+flow)*cos(3.2*vLocal.z-flow*.61);
    float angle=atan(vLocal.z,vLocal.x+.0001);
    float facet=cos(angle*3.);
    float skirt=1.-smoothstep(.56,.96,h);
    float phaseBand=h*(10.8+arc*2.8)+roll*(1.22+arc*.67)+ice*abs(facet)*skirt-flow*2.;
    float band=pow(.5+.5*cos(phaseBand),3.);
    float thread=ridge(sin(phaseBand*.5),.086+.09*steam);
    float frost=ice*ridge(facet,.052)*skirt;
    float rim=ridge(facing-.17,.085);
    float shell=fresnel*.72+rim*.45;
    float accent=clamp(.67*shell+.58*thread+.44*frost,0.,1.);
    light=mix(edge*(.81+.33*band),core*1.76,accent);
    float feather=smoothstep(.0,.135+.5*fwidth(h),h)*smoothstep(.0,.084,facing);
    float mist=steam*(.075+.05*roll);
    opacity=min(.62,.035+mist+.33*shell+.12*band+.21*thread+.22*frost)
           *feather*(1.-smoothstep(.56,1.,phase));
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
    float angle=atan(dir.y,dir.x);
    float spin=time+log(.24+r)*(1.61+.54*water-.65*blade);
    if(mode<.5) spin=time*.64+log(.25+r)*2.43;
    float sweep=sin(2.*angle+time+4.*r);
    float phase=(angle+spin)*(3.+3.*blade+water+lava)+sweep*(.43+.48*lava);
    float arms=pow(.5+.5*cos(phase),3.+4.*blade);
    // Use periodic distances for the strokes so the angular seam stays invisible.
    float silk=ridge(sin(phase),.21+.07*water)*smoothstep(.2,.8,cos(phase));
    float wake=phase-.94-1.06*r;
    float strand=ridge(sin(wake),.092)*smoothstep(.2,.8,cos(wake));
    float crescent=smoothstep(-.3,.95,dot(dir,vec2(-.8,.6)));
    float orbit=ridge(r-.064,.022);
    float inner=exp(-r*12.);
    float filament=.47*arms+.37*silk+.19*strand;
    float hot=clamp(.7*inner+.83*orbit+.78*filament+.12*crescent,0.,1.);
    light=mix(edge*.88,core*1.92,hot*hot)+core*(.61*orbit+.24*silk);
    float aa=.5*fwidth(r);
    float feather=smoothstep(.0,.033+aa,r)*(1.-smoothstep(.67-aa,.997,r));
    opacity=min(.94,.044+filament*(.68+.32*crescent)+.68*inner+.56*orbit)
           *feather*(.78+.22*facing);
    if(mode<.5){
      float thread=ridge(sin(phase+.18+.23*r),.052)*smoothstep(.18,.84,cos(phase));
      float ribbon=.48*pow(arms,2.)+.76*silk+.32*thread+.21*strand;
      light=mix(edge*1.53,core*2.17,clamp(ribbon+.27*inner,0.,1.));
      opacity=(.09*arms+ribbon+.28*inner)*feather*(1.-.47*r);
    }
`;

const boulderVertex = `
    mat3 basis=orientation(aPose.xyz);
    float ice=step(1.5,aData.w);
    float crag=simplex3(position*1.85+vec3(1.8,3.6,.52));
    float ridgeHeight=abs(simplex3(position*3.1))-.35;
    vec3 rock=position*(1.+(.24-.09*ice)*crag+.084*ridgeHeight);
    rock.y*=1.+.24*ice;
    p=aOrigin.xyz+basis*rock*aOrigin.w;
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
    float fold=simplex3(vLocal.zxy*1.64+3.1);
    vec3 rock=vLocal*vec3(1.44,1.83,1.53)+fold*vec3(.13,-.16,.11);
    float gap=cracks(rock);
    float gloss=pow(max(.0,dot(reflect(-V,facet),key)),23.);
    if(mode<.5) {
      float pressure=smoothstep(-.51,.43,fold);
      float width=.021+.058*pressure;
      float fissure=ridge(gap,width)*(.26+.74*pressure);
      float embers=exp(-gap*10.)*(.25+.75*pressure);
      vec3 basalt=core*(.32+1.19*diffuse)+vec3(.082,.061,.056)*diffuse*diffuse;
      float molten=fissure*(.93+.07*sin(uTime*2.7+fold*4.));
      light=basalt+edge*(.22*gloss+.14*fresnel+.46*embers+1.35*molten)
           +mix(edge,vec3(1.),.22)*molten*molten;
    } else {
      float vein=ridge(gap,.036), seam=exp(-gap*8.);
      vec3 ray=refract(-V,facet,.76);
      float strata=.5+.5*cos(dot(vLocal+ray*.32,vec3(4.,6.,2.))+fold);
      light=mix(core*.32,edge*.86,.12+.52*diffuse+.19*strata)
           +edge*(.19*seam+.82*vein+.73*fresnel)+vec3(1.68)*gloss;
      opacity=.74+.18*fresnel+.14*vein;
    }
`;

// Resolve the horizon and the front/back of its tilted photon orbit together.
// This keeps the far arc behind the sphere without a depth-writing alpha pass.
const horizonVertex = `
    vec2 local=(uv*2.-1.)*2.4;
    mat3 eyeToWorld=transpose(mat3(viewMatrix));
    p=aOrigin.xyz+eyeToWorld*vec3(local*aOrigin.w,0.);
    n=eyeToWorld[2];
    float c=cos(aPose.z), s=sin(aPose.z);
    vLocal=vec3(mat2(c,-s,s,c)*local,0.);
`;
const horizonFragment = `
    vec2 q=vLocal.xy;
    float d=length(q), px=max(.0001,fwidth(d));
    float sphere=1.-smoothstep(1.-px,1.+px,d);
    float facingZ=sqrt(max(0.,1.-d*d));
    float angle=atan(q.y,q.x+.0001);
    float caustic=.5+.5*cos(3.*angle+uTime*2.9);
    float lens=pow(1.-facingZ,3.);
    vec3 violet=vec3(.36,.023,1.68), gold=vec3(2.62,1.06,.105);
    vec3 obsidian=core+vec3(.005,.002,.033)*d*d+violet*(.045+.18*caustic)*lens;
    float horizon=ridge(d-.994,.022);
    float image=ridge(d-1.081,.008)*(.28+.48*caustic);
    float halo=exp(-abs(d-1.)*9.);
    // Project a tilted, thin disk. Light from the rear limb is bent above
    // the pole while the near limb crosses the lower third of the void.
    vec2 polar=vec2(q.x,q.y*2.94);
    float radial=length(polar);
    float theta=atan(polar.y,polar.x+.0001);
    float turn=theta*3.+radial*6.+uTime*3.4;
    float hot=smoothstep(-.73,.91,-q.x+.22*cos(turn));
    // During collapse only the indigo event horizon flashes back into view.
    float nearSide=mode>2.5 ? 0. : 1.-smoothstep(-.03,.03,q.y)*sphere;
    float orbit=radial-1.72;
    float bandLight=ridge(orbit,.044)+.43*ridge(orbit-.14,.017);
    float vapor=exp(-abs(orbit)*4.5)*(.52+.28*cos(turn));
    float disk=nearSide*(bandLight+.77*vapor);
    float arc=ridge(d-1.145,.019)*smoothstep(.08,.97,q.y)*.87;
    vec3 orbitTint=mix(violet,gold,hot);
    vec3 corona=mix(violet,edge*1.65,caustic);
    float rim=horizon+image+.36*halo+arc;
    float alpha=max(sphere,clamp(rim+disk,0.,1.));
    vec3 radiance=obsidian*sphere+corona*rim+vec3(1.24,.79,1.31)*horizon
                 +orbitTint*disk+vec3(.62,.46,.5)*nearSide*bandLight;
    light=radiance/max(.001,alpha);
    opacity=alpha*(1.-smoothstep(2.14,2.38,d));
`;

const gemVertex = `
    float coin=step(.5,aData.w)*(1.-step(1.5,aData.w));
    float soul=step(1.5,aData.w)*(1.-step(2.5,aData.w));
    float relic=step(2.5,aData.w);
    vec3 size=mix(vec3(1.,1.46+soul*.44+relic*.23,1.),vec3(1.14,1.1,.32),coin);
    size*=1.+.11*(1.-step(.5,aData.w));
    mat3 basis=orientation(vec3(0.,-.93,relic*.21))*orientation(vec3(aPose.x,0.,0.));
    p=aOrigin.xyz+basis*(position*size)*aOrigin.w;
    n=basis*(normal/size);
    // Adjacent octahedral faces differ in the sign of one normal component.
    vec3 incidence=sign(normal)*(transpose(basis)*(cameraPosition-p))/size;
    vData.xyz=step(vec3(dot(incidence,vec3(1.))),2.*incidence);
`;
const gemFragment = `
    float coin=step(.5,mode)*(1.-step(1.5,mode));
    float soul=step(1.5,mode)*(1.-step(2.5,mode));
    float relic=step(2.5,mode);
    vec3 L=normalize(vec3(-.64,.74,.21));
    float flash=pow(max(.0,dot(reflect(-V,N),L)),34.);
    float pane=clamp(.45+.58*dot(N,L),0.,1.);
    vec3 bary=abs(vLocal)/.32;
    float seam=max(ridge(bary.x,.045),max(ridge(bary.y,.056),ridge(bary.z,.045)));
    // Broad crown and pavilion planes survive minification. Only the moving
    // reflection and the upper edges get near-white specular light.
    float cut=bary.y-max(bary.x,bary.z);
    float aa=max(.0001,.48*fwidth(cut));
    float crown=smoothstep(-aa,aa,cut);
    float upper=smoothstep(-.28,.34,vLocal.y/.32);
    float glint=ridge(dot(bary,vec3(.37,1.,-.49))-.27-.58*sin(uTime*2.1+1.4*N.x),.054);
    float shine=.09+.94*pane*pane+.31*upper+.25*crown*(2.*upper-1.);
    vec3 jewel=mix(core*core*.21,core*1.42,clamp(shine*.74,.04,1.));
    float sparkle=flash*(.18+.83*glint+.54*seam);
    light=jewel+core*(.27*seam+.12*soul+.08*coin)
         +edge*(sparkle+glint*(.20+.25*coin)+seam*(.08+.18*upper+.07*relic));
    light*=1.-.49*smoothstep(.52,.95,fresnel);
    vec3 edgePx=mix(vec3(1.),bary/max(vec3(.0001),fwidth(bary)),vData.xyz);
    opacity=smoothstep(.0,.72,min(edgePx.x,min(edgePx.y,edgePx.z)));
`;

const waveVertex = `
    float t=position.y+.5, phase=aData.x;
    vec2 dir=normalize(position.xz);
    float lift=.32+.68*sin(phase*2.94);
    float churn=simplex3(vec3(dir*2.16,-uTime*1.62));
    float crown=smoothstep(-.19,.58,churn);
    float radius=aOrigin.w*(.43+.57*(1.-pow(1.-phase,3.)));
    float roll=.087*sin(t*3.1)+t*t*(.23+.052*crown);
    p.xz=dir*radius*(length(position.xz)+roll);
    p.y=t*aData.y*lift*(.84+.29*t*crown+.095*churn);
    p=aOrigin.xyz+orientation(aPose.xyz)*p;
    n=orientation(aPose.xyz)*vec3(dir.x,.33-.67*t,dir.y);
    vLocal=vec3(dir.x,t,dir.y);
`;

const waveFragment = `
    float h=vLocal.y, phase=vData.x;
    float a=vUv.x*6.2831853, flow=uTime*2.1;
    float swell=sin(4.*a+flow+.62*sin(3.*a-flow));
    float roll=h+.058*swell+.023*sin(9.*a-flow);
    float lip=ridge(roll-.854,.042);
    float curl=sin(5.*a+4.3*h-flow+1.22*swell);
    float caustic=ridge(roll-.56-.13*curl,.017)+.57*ridge(roll-.35+.11*curl,.013);
    float foam=smoothstep(.64,.99,roll)*(.43+.19*curl)+.68*lip;
    vec3 ocean=mix(core*vec3(.26,.47,.81),core*1.16,smoothstep(.08,.86,h));
    light=mix(ocean,edge*1.58,min(1.,foam))+edge*(.23*caustic+.19*fresnel);
    opacity=(.27+.13*caustic+.11*fresnel+.39*foam)*smoothstep(.0,.21,h)
           *(1.-smoothstep(.92-.42*fwidth(h),1.,h))*(1.-smoothstep(.57,1.,phase));
`;

const boltVertex = `
    float t=position.y+.5, seed=aData.x;
    vec3 axis=normalize(aPose.xyz-aOrigin.xyz);
    vec3 ref=abs(axis.y)>.94 ? vec3(1.,0.,0.) : vec3(0.,1.,0.);
    vec3 right=normalize(cross(axis,ref)), front=cross(right,axis);
    float pin=min(1.,19.*t*(1.-t));
    // Correlated large bends and small, sharp branches. All vertices of an
    // axial slice share the center. The offset AND width vanish at either end.
    vec3 q=vec3(t*5.6,seed,uTime*4.8);
    float lateral=turbulence(q);
    float depth=turbulence(q.zxy+4.88);
    vec3 center=mix(aOrigin.xyz,aPose.xyz,t)+pin*aData.y*(lateral*right+depth*front);
    n=right*normal.x+front*normal.z;
    p=center+n*aOrigin.w*pin*(.94+.08*sin(t*17.-uTime*7.+seed));
    // Project across the tube, independent of the foreshortening of its axis.
    vec3 eye=cameraPosition-center;
    vec2 sight=vec2(dot(eye,right),dot(eye,front));
    vUv.x=dot(normal.xz,vec2(-sight.y,sight.x))/max(.0001,length(sight));
    vData.z=aOrigin.w;
    vLocal.y=t;
`;
const boltFragment = `
    float t=vLocal.y, x=vUv.x;
    float pulse=.93+.07*cos(t*19.-uTime*14.+vData.x);
    // Wide strikes layer a second sheath and crossed beams over the same axis.
    float column=smoothstep(.14,.36,vData.z);
    float filament=ridge(x,.29-.12*column);
    float sheath=exp(-(3.65+2.15*column)*x*x);
    light=mix(edge*(1.22+.49*sheath),core*2.72,filament)*pulse;
    float ends=smoothstep(.0,.042,min(t,1.-t));
    opacity=min(1.,(.18+.65*sheath)*(1.-.31*column)+.32*filament)*ends
           *(1.-smoothstep(.76-.36*fwidth(x),1.,abs(x)));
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
  private readonly plasma: VolumeBatch;
  private readonly crystals: VolumeBatch;
  private readonly prisons: VolumeBatch;
  private readonly domes: VolumeBatch;
  private readonly rings: VolumeBatch;
  private readonly boulders: VolumeBatch;
  private readonly horizons: VolumeBatch;
  private readonly gems: VolumeBatch;
  private readonly waves: VolumeBatch;
  private readonly bolts: VolumeBatch;
  private readonly batches: readonly VolumeBatch[];

  constructor(scene: THREE.Object3D, mobile: boolean, uTime: THREE.IUniform<number>) {
    const uniforms = { uTime, uDetailWidth: { value: mobile ? 1.12 : 1 } };
    this.fireballs = new VolumeBatch(scene, uniforms, 'fireball', 64,
      new THREE.IcosahedronGeometry(1, 3), fireVertex, fireFragment, 26, THREE.AdditiveBlending);
    this.plasma = new VolumeBatch(scene, uniforms, 'plasmaTrail', 64,
      new THREE.PlaneGeometry(1, 1, mobile ? 12 : 24), plasmaVertex, plasmaFragment, 25,
      THREE.AdditiveBlending, THREE.DoubleSide);
    this.crystals = new VolumeBatch(scene, uniforms, 'crystal', 128,
      crystalGeometry(), crystalVertex, crystalFragment, 26, THREE.NormalBlending);
    this.prisons = new VolumeBatch(scene, uniforms, 'freezePrism', 80,
      crystalGeometry(true), crystalVertex, crystalFragment, 27, THREE.NormalBlending);
    this.domes = new VolumeBatch(scene, uniforms, 'shockDome', 48,
      new THREE.SphereGeometry(1, 32, 16, 0, Math.PI * 2, 0, Math.PI * .54),
      domeVertex, domeFragment, 23, THREE.AdditiveBlending, THREE.DoubleSide);
    this.rings = new VolumeBatch(scene, uniforms, 'accretionRing', 32,
      new THREE.RingGeometry(.18, 1, 64, 4), ringVertex, ringFragment, 24, THREE.AdditiveBlending, THREE.DoubleSide);
    this.boulders = new VolumeBatch(scene, uniforms, 'boulder', 32,
      new THREE.IcosahedronGeometry(1, 3), boulderVertex, boulderFragment, 26, THREE.NormalBlending, THREE.FrontSide, faults);
    this.horizons = new VolumeBatch(scene, uniforms, 'singularity', 32,
      new THREE.PlaneGeometry(1, 1), horizonVertex, horizonFragment, 29, THREE.NormalBlending);
    this.gems = new VolumeBatch(scene, uniforms, 'gem', 128,
      new THREE.OctahedronGeometry(.32, 0), gemVertex, gemFragment, 31, THREE.NormalBlending);
    this.waves = new VolumeBatch(scene, uniforms, 'waterWave', 64,
      new THREE.CylinderGeometry(.58, 1, 1, 32, 4, true), waveVertex, waveFragment, 26,
      THREE.NormalBlending, THREE.DoubleSide);
    this.bolts = new VolumeBatch(scene, uniforms, 'boltTube', 96,
      new THREE.CylinderGeometry(1, 1, 1, 12, 48, true), boltVertex, boltFragment, 30, THREE.AdditiveBlending);
    this.batches = [this.fireballs, this.plasma, this.crystals, this.prisons, this.domes, this.rings,
      this.boulders, this.horizons, this.gems, this.waves, this.bolts];
  }

  begin() {
    for (let i = 0; i < this.batches.length; i++) this.batches[i].count = 0;
  }

  fireball(x: number, y: number, z: number, radius: number, age: number, intensity: number,
    colorCore: number, colorMid: number, colorEdge: number, seed: number,
    tailX?: number, tailY?: number, tailZ?: number, trailAlpha = 1) {
    if (age >= 1 || intensity <= 0) return;
    this.fireballs.push(x, y, z, radius, 0, 0, 0, unit(age), seed % 1024, intensity, 0,
      colorCore, colorEdge, 1, colorMid);
    if (tailX !== undefined && tailY !== undefined && tailZ !== undefined) {
      this.plasma.push(x, y, z, radius, tailX, tailY, tailZ, unit(age), seed % 1024, 0, 0,
        colorCore, colorEdge, trailAlpha, colorMid);
    }
  }

  /** Base at the anchor, tip along +Y, with independent radial X/Z scales. */
  crystal(x: number, y: number, z: number, scaleX: number, scaleY: number, scaleZ: number,
    yaw: number, pitch: number, roll: number, colorCore: number, colorEdge: number, alpha: number, hdr: number) {
    if (scaleY <= 0 || scaleZ <= 0) return;
    this.crystals.push(x, y, z, scaleX, yaw, pitch, roll, scaleY, scaleZ, 0, 0,
      colorCore, colorEdge, alpha, hdr);
  }

  freezePrism(x: number, z: number, radius: number, height: number, alpha: number) {
    this.prisons.push(x, 0, z, radius, .19, 0, 0, height, radius, 0, 1,
      0xecffff, 0x39bfff, alpha);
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
    // Basalt (0) and ice (2) tumble in 3D. Both singularity phases use the analytical surface.
    const batch = mode === 1 || mode === 3 ? this.horizons : this.boulders;
    batch.push(x, y, z, radius, yaw, pitch, roll, 0, 0, 0, mode, colorCrust, colorMagma, alpha);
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
