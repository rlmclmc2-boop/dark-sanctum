import type { BufferAttribute } from 'three';
import type { RenderLootDropSnapshot, RenderPortalSnapshot } from '../types/game';

// These streaming attributes always upload one contiguous prefix. r174 clears the
// list after each draw. Truncating and pushing again reallocates its backing store
// in V8, even with a cached descriptor. Swap the two lists on this attribute only.
type Ranges = BufferAttribute['updateRanges'];
const uploadRanges = new WeakMap<BufferAttribute, { active: Ranges; empty: Ranges }>();

function clearPrefix(this: BufferAttribute) {
  const empty = uploadRanges.get(this)!.empty;
  if (empty.length) empty.length = 0;
  this.updateRanges = empty;
}

export function reserveUpload(attribute: BufferAttribute) {
  const ranges = { active: [{ start: 0, count: 0 }], empty: attribute.updateRanges };
  uploadRanges.set(attribute, ranges);
  attribute.clearUpdateRanges = clearPrefix;
  return ranges;
}

export function upload(attribute: BufferAttribute, count: number) {
  if (!count) return;
  const { active } = uploadRanges.get(attribute) ?? reserveUpload(attribute);
  active[0].count = count * attribute.itemSize;
  attribute.updateRanges = active;
  attribute.needsUpdate = true;
}

// One world-space exit. The two jambs fill with held progress, independent of time remaining.
export const EXIT = { light: 0xf6d783, amber: 0xe8a848, closed: 0xba9484, shadow: 0x876a62 } as const;

export function gateState(portal: RenderPortalSnapshot, out = { fraction: 0, warning: false, rim: 0, edge: 0 }) {
  const held = portal.heldTicks, required = portal.requiredTicks;
  const fraction = held !== undefined && required && required > 0 ? held / required : portal.progress;
  const warning = portal.canFinish === false;
  out.fraction = Math.min(1, Math.max(0, fraction));
  out.warning = warning;
  out.rim = warning ? EXIT.closed : EXIT.amber;
  out.edge = warning ? EXIT.shadow : EXIT.light;
  return out;
}

export const gateVertex = `
  void main(){
    vec3 p=aP.xyz;
    if(aS.x==0.) p.xz+=(uv*2.-1.)*aP.w;
    else p.xy+=vec2((uv.x-.5)*aP.w,uv.y*aV.y);
    gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);
    vUv=uv; vS=aS; vC=aC;
  }
`;

export const gateFragment = `
  void main(){
    gl_FragColor=vec4(0.);
    vec2 p=vUv*2.-1.;
    float progress=vS.y;
    bool shortWindow=vS.z>.5;
    vec3 amber=tint(vC.x), gold=tint(vC.z);
    // The warning palette reverses the light and dark roles of the two tints.
    vec3 base=shortWindow ? gold : amber;
    vec3 highlight=shortWindow ? amber : gold;
    float warningPulse=shortWindow && vS.w<.5 ? .84+.16*cos(uTime*4.4) : 1.;
    float ink=0., glow=0., light=0., backing=0.;
    if(vS.x==0.){
      float d=length(p), aa=max(.002,.58*fwidth(d));
      float angle=atan(p.x,p.y+.00001);
      float a=angle/6.283185;
      float edgeFade=1.-smoothstep(.99,1.,d);
      float outer=band(d-.979,.008,aa);
      float inner=band(d-.786,.009,aa);

      // Eight lozenges join two interlaced filaments between the rims.
      float sector=abs(fract(a*8.+.5)-.5);
      float radial=abs(d-.862);
      float seal=radial+.78*sector;
      float knot=max(band(seal-.066,.008,aa),1.-smoothstep(.016,.022+aa,seal));
      float braid=band(radial-.043*abs(cos(angle*4.)),.005,aa)*smoothstep(.070,.093,seal);
      float shimmer=.80+.20*sin(angle*3.-uTime*1.65);
      float runes=max(knot,braid*.72)*shimmer;
      if(shortWindow) inner*=smoothstep(.08,.16,sector);

      // Only the held fraction can illuminate the wide outer track.
      float sweep=step(.0001,progress)*step(fract(a+.5),progress);
      float track=band(d-.954,.022,aa)*sweep;
      ink=max(max(outer*.77,inner*.82),max(runes,track))*edgeFade;
      light=max(track,knot*shimmer*.78);
      glow=(.19*exp(-9.*abs(d-.79))+.26*exp(-34.*abs(d-.97)))
           *(1.-smoothstep(.98,1.,d));
      backing=max(band(d-.961,.037,aa),band(d-.786,.025,aa))*.66*edgeFade;
    }else{
      float x=abs(p.x), y=vUv.y;
      float vault=length(vec2(x+.34,max(0.,y-.51)*2.52))-1.02;
      float aa=max(.004,.62*fwidth(vault));
      float jamb=band(vault,.023,aa);
      float bevel=band(vault-.092,.009,aa)*.68;
      float foot=band(y-.045,.019,fwidth(y))*(1.-smoothstep(.13,.16,abs(x-.71)));
      float key=band(x+abs(y-.889)*2.2-.105,.021,aa);
      float rail=band(x-.57,.025,aa)*step(y,.5);
      float fill=step(y,progress*.5)*step(.001,progress);
      float crossMark=shortWindow ? band(x-abs(y-.36)*2.45,.044,aa)*(1.-smoothstep(.21,.27,x)) : 0.;

      // Scroll the folds up inside the vault. Leave the scene visible even at full hold.
      float aperture=(1.-smoothstep(-.08,-.015,vault))*smoothstep(.01,.08,y);
      float flow=fbm(vec2(p.x*3.5,y*1.85-uTime*.48));
      float silk=noise2(vec2(p.x*8.+flow*2.,y*3.1-uTime*.91));
      float folds=sin(p.x*15.+6.*flow+1.5*silk);
      float caustic=exp(-3.2*abs(folds));
      float stars=smoothstep(.90,.99,noise2(vec2(p.x*26.,y*38.-uTime*3.2)));
      float ends=1.-smoothstep(.02,.42,min(y,abs(.89-y)));
      float pulse=.94+.06*sin(uTime*2.1);
      float density=.12+.14*silk+.18*ends+.16*progress;
      float veil=aperture*min(.68,density+.28*caustic+.34*stars)*pulse;
      if(shortWindow) veil*=.24;

      ink=max(max(max(jamb,bevel),max(foot,key)),max(crossMark,rail*(.21+.79*fill)));
      light=max(max(jamb*.69,key),max(rail*fill,crossMark));
      light=max(light,aperture*min(1.,.68*caustic+.26*ends+.12*progress+stars));
      if(!shortWindow) base*=mix(vec3(1.),vec3(1.,.68,.31),aperture);
      glow=max(veil,.38*exp(-11.*abs(vault))+.09*exp(-4.*abs(vault)));
      backing=max(band(vault-.03,.092,aa),crossMark)*.88;
    }
    vec3 metal=mix(base,highlight,light);
    float alpha=max(backing,max(ink,glow));
    vec3 col=mix(vec3(.044,.021,.012),metal,max(ink,glow)/max(alpha,.001));
    gl_FragColor=vec4(col,alpha*vC.y*warningPulse);
`;

// This small mark is composited once, after the last page of warnings. No solid centre disk.
export const footFragment = `
  void main(){
    vec2 p=vUv/vS.y;
    float d=length(p), aa=max(.012,fwidth(d));
    float arc=band(d-.755,.041,aa)*smoothstep(.15,.30,abs(p.x));
    float claw=band(d-.88,.023,aa)*smoothstep(.56,.72,abs(p.x));
    float core=1.-smoothstep(.14,.14+aa,abs(p.x)+abs(p.y));
    float key=max(core,band(abs(p.x)+abs(p.y)-.24,.022,aa)*step(abs(p.x),.16));
    float ink=max(max(arc,claw),key);
    float backing=max(band(d-.78,.12,aa)*smoothstep(.09,.21,abs(p.x)),1.-smoothstep(.26,.26+aa,d));
    vec3 col=mix(tint(vC.x),tint(vC.z),max(claw,key));
    gl_FragColor=vec4(mix(vec3(.005,.016,.027),col,ink),max(backing*.88,ink));
`;

// Glyphs stay aligned to the camera. A book has a missing corner, a leaf has a diagonal vein.
export const lootProfiles = {
  white:   { glyph: 0, color: 0xe6e2dc, height: 0,    width: .43 },
  green:   { glyph: 1, color: 0x9dde57, height: 1.45, width: .63 },
  blue:    { glyph: 2, color: 0x509aff, height: 2.35, width: .73 },
  module:  { glyph: 3, color: 0x32efc0, height: 3.20, width: .85 },
  gold:    { glyph: 4, color: 0xe8a848, height: 4.40, width: 1.02 },
  rainbow: { glyph: 5, color: 0xc96dff, height: 5.60, width: 1.14 },
} as const;
export const lootProfile = (drop: RenderLootDropSnapshot) =>
  lootProfiles[drop.kind === 'module' ? 'module' : drop.rarity ?? 'white'];

export const lootVertex = `
  void main(){
    vec4 eye=modelViewMatrix*vec4(aP.xyz,1.);
    if(aS.y==0.){
      eye=modelViewMatrix*vec4(aP.xyz+vec3(0.,uv.y*aP.w,0.),1.);
      eye.x+=(uv.x-.5)*aS.z;
    }else{
      float bob=uTime>0. ? sin(uTime*2.8+aP.x+aP.z)*.08 : 0.;
      eye=modelViewMatrix*vec4(aP.xyz+vec3(0.,bob,0.),1.);
      float unit=max(aS.z*.95,22.*uWarningDpr*abs(eye.z)/(uPixels*projectionMatrix[1][1]));
      eye.xy+=(uv-.5)*unit;
    }
    gl_Position=projectionMatrix*eye;
    vUv=uv*2.-1.; vS=aS; vC=aC;
  }
`;
export const lootFragment = `
  vec3 prism(float phase){
    vec3 hue=.5+.5*cos(phase+vec3(0.,4.19,2.09));
    return .012+.97*hue*hue;
  }

  // Fold the four points into one octant, then measure to the tip-to-notch segment.
  float legendaryStar(vec2 p){
    vec2 q=abs(p);
    vec2 v=vec2(max(q.x,q.y),min(q.x,q.y))-vec2(.89,0.);
    vec2 edge=vec2(-.69,.20);
    float t=clamp(dot(v,edge)/dot(edge,edge),0.,1.);
    return length(v-t*edge)*sign(v.x*edge.y-v.y*edge.x);
  }

  void main(){
    gl_FragColor=vec4(0.);
    vec2 p=vUv;
    float x=abs(p.x), y=p.y, k=vS.x;
    vec3 col=tint(vC.x);
    if(vS.y==0.){
      float wisp=noise2(vec2(p.x*11.+k,y*4.5-uTime*1.7));
      if(k==5.){
        float offset=.18+.024*sin(y*4.-uTime*1.2);
        x=abs(x-offset)*1.42;
        col=prism(p.x*6.5+2.35*y-uTime*1.4);
      }
      float core=exp(-x*18.);
      float aura=exp(-x*5.);
      float flare=(1.-smoothstep(-1.,-.75,y))*exp(-abs(p.x)*3.2);
      float mist=(1.-smoothstep(.45,1.,y))*smoothstep(-1.,-.965,y);
      float shimmer=.82+.27*wisp+.07*sin(y*14.-uTime*4.2+k);
      float density=mix(.78*aura*shimmer,1.,core)+.54*flare;
      vec3 saturated=col*mix(vec3(1.),col,.38);
      vec3 hot=mix(col,vec3(1.,.96,.88),k==5. ? .14 : .32);
      gl_FragColor=vec4(mix(saturated,hot,core),min(1.,density)*mist*vC.y);
    }else{
      float aa=max(.008,.48*fwidth(p.x));
      float shape=1., inner=0.;
      if(k==1.){
        vec2 leaf=turn(.52)*p;
        shape=length(vec2(abs(leaf.x)+.36,leaf.y))-.82;
        inner=band(leaf.x,.032,aa)*step(abs(leaf.y),.62);
      }else if(k==2.){
        shape=max(x*.92+abs(y+.04)*.72-.68,abs(y)-.76);
        inner=max(band(abs(x-.22)-.12*(y+.1),.03,aa)*step(abs(y),.48),band(y+.18,.03,aa)*step(x,.26));
      }else if(k==3.){
        shape=max(max(x-.54,abs(y)-.68),p.x+y-.82);
        inner=band(x+abs(y+.05)*.82-.24,.032,aa);
      }else if(k==4.){
        shape=legendaryStar(p);
        inner=1.-smoothstep(.09,.09+aa,x+abs(y));
      }else{
        shape=x+abs(y)*.76-.66;
        inner=band(x-.26+.34*abs(y),.028,aa);
        col=prism(p.x*4.2+y*3.2-uTime*1.2);
      }

      // Opposing crown and bevel facets catch light on different sides of the cut.
      float facet=mix(.25+.50*step(p.x,0.),step(0.,y),step(x,abs(y)));
      float bevel=smoothstep(-.14-aa,-.14,shape);
      float cut=mix(facet,1.-facet,bevel);
      vec3 jewel=col*mix(.35,.85,cut);
      vec3 glint=mix(col,vec3(1.,.96,.90),.19);
      jewel=mix(jewel,glint,inner*.84);
      float fill=1.-smoothstep(-aa,0.,shape);
      float rim=1.-smoothstep(.028-.5*aa,.028+.5*aa,abs(shape));
      float outerEdge=1.-smoothstep(.09,.09+aa,shape);
      vec3 framed=mix(vec3(.018,.014,.024),jewel,fill);
      framed=mix(framed,glint,rim);
      gl_FragColor=vec4(framed,outerEdge*vC.y);
    }
`;

// Single instanced pass. The falling streak ends at the same world anchor as its splash.
export const rainVertex = `
  void main(){
    float phase=aP.w;
    vec3 anchor=aP.xyz;
    vec4 eye=modelViewMatrix*vec4(anchor,1.);
    if(aS.x==0.){
      float height=(1.-phase)*aV.x + uv.y*min(aV.y,phase*aV.x+.24);
      eye=modelViewMatrix*vec4(anchor+vec3(-.235,1.,-.095)*height,1.);
      float pixel=abs(eye.z)*uWarningDpr/(uPixels*projectionMatrix[1][1]);
      eye.x+=(uv.x-.5)*max(.042,2.1*pixel);
    }else{
      // Rotate the entire splash about its impact point, parallel to the floor.
      vec2 offset=turn(aS.z*7.13)*(uv*2.-1.)*(.39+.065*aS.z);
      eye=modelViewMatrix*vec4(anchor+vec3(offset.x,0.,-offset.y),1.);
    }
    gl_Position=projectionMatrix*eye;
    vUv=uv; vS=vec4(aS.x,phase,aS.y,aS.z); vC=aC;
  }
`;
export const rainFragment = `
  void main(){
    gl_FragColor=vec4(0.);
    float t=vS.y;
    vec3 col=tint(vC.x);
    vec2 p=vUv*2.-1.;
    if(vS.x==0.){
      float x=abs(p.x);
      if(vS.z==3.) x=abs(p.x+.29*sign(p.y)*(.8-abs(p.y)));
      float fade=smoothstep(0.,.11,vUv.y)*(1.-smoothstep(.12,1.,vUv.y));
      float strand=1.-smoothstep(.0,.4+.59*fade,x);
      float crystal=vS.z==2. ? 1.-abs(p.y) : 1.;
      vec3 silver=mix(col,tint(vC.z),.18+.24*strand*fade);
      float density=(.51+.10*vS.w)*fade*crystal*strand;
      gl_FragColor=vec4(silver*.82,density*vC.y);
    }else{
      float d=length(p), aa=clamp(fwidth(d),.035,.2);
      float seed=vS.w;
      float n=noise2(p*4.6+seed*17.);
      float radius=.105+.73*t*(1.6-.6*t)+.075*(n-.5);
      float ripple=(1.-smoothstep(.0,.014+.78*aa,abs(d-radius)))
                   *smoothstep(.23,.61,n)*(1.-smoothstep(.06,1.,t));
      vec2 dropA=vec2(.06+.81*t,(.18+.23*seed)*t);
      vec2 dropB=vec2(-.37*t,.08+(.56-.25*seed)*t);
      float glint=1.-smoothstep(.0,.041+.43*aa,length(p-dropA));
      glint=max(glint,(.5+.35*seed)*(1.-smoothstep(.0,.031+.37*aa,length(p-dropB))));
      glint*=1.-smoothstep(.09,.58,t);
      vec3 c=mix(col*.64,tint(vC.z),glint);
      gl_FragColor=vec4(c,max(.52*ripple,.77*glint)*vC.y);
    }
`;

// The outer edge follows the simulation radius. Interior marks identify the material.
export const RAIN_EDGE = 18, WINTER_EDGE = 19, STATIC_FIRE = 20, STATIC_ICE = 21,
  STATIC_WATER = 22, STATIC_ARC = 23, STATIC_RUNE = 24, STATIC_BLAST = 25, STATIC_PRISM = 26;

export const fieldInk = `
    if(k>=${RAIN_EDGE}.){
      float sector=fract(a*1.909859+.5)-.5;
      float gap=1.-smoothstep(.245,.33,abs(sector));
      float trim=band(d-(1.-stroke*1.46),stroke*.72,aa);
      if(k==${RAIN_EDGE}.){
        vec2 drift=vec2(.18,-.13)*uTime;
        float warp=fbm(p*3.7+drift);
        float wet=1.-smoothstep(.53+.25*warp,.94+.04*warp,d);
        float film=noise2(p*vec2(8.,13.)+warp*2.7-drift*1.8);
        float caustic=(1.-smoothstep(.0,.12,abs(film-.5)))*smoothstep(.31,.71,warp);
        float mist=smoothstep(.52,.84,d+.18*(warp-.5))*smoothstep(.34,.72,film);
        col=mix(vec3(.022,.038,.092),col,.19*caustic+.13*mist);
        light=wet*(.19+.18*warp+.19*caustic+.23*mist);
      }else if(k==${WINTER_EDGE}.){
        float h=hex(turn(floor(a*1.909859+.5)*.523599)*p);
        float floe=band(h-.82,.011,aa)*smoothstep(.06,.18,abs(sector));
        float fissure=band(abs(sector)-.16-(d-.81)*.63,.018,aa)*smoothstep(.54,.95,d);
        float shallow=.07+.15*smoothstep(.52,.94,d)+.086*band(honeycomb(vUv*1.34)-.44,.018,aa);
        light=trim*gap*.83+.30*floe+.42*fissure+shallow*.74;
        col=mix(vec3(.023,.19,.275),col,smoothstep(.24,.78,light));
      }else{
        float tip=abs(fract(a*.95493+.5)-.5);
        float tick=band(tip,.017,aa)*smoothstep(.74,.9,d);
        light=trim*(.45+.43*gap)+tick*.42;
        if(k==${STATIC_FIRE}.) light+=band(tip-.26*(d-.54),.018,aa)*smoothstep(.44,.79,d)*gap;
        if(k==${STATIC_ICE}.) light+=band(hex(p)-.78,.016,aa)*.88;
        if(k==${STATIC_WATER}.) light+=band(d-.78,.012,aa)*smoothstep(.14,.35,tip)*.65;
        if(k==${STATIC_ARC}.) light+=band(tip-.22*abs(fract(d*3.)-.5),.016,aa)*smoothstep(.38,.86,d);
        if(k==${STATIC_RUNE}.) light+=band(abs(p.x)+abs(p.y)-.83,.021,aa)*.75;
        if(k==${STATIC_BLAST}.) light+=band(d-.82-.12*gap,.02,aa);
        if(k==${STATIC_PRISM}.) light+=band(abs(p.x)*2.+abs(p.y)-.86,.025,aa);
      }
    }else `;
