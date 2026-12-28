import type { BufferAttribute } from 'three';
import type { RenderLootDropSnapshot, RenderPortalSnapshot } from '../types/game';

// WebGL clears updateRanges after an upload. Keep one descriptor per attribute,
// including when several pages of the same batch are uploaded in a single frame.
const uploadRanges = new WeakMap<BufferAttribute, { start: number; count: number }>();
export function upload(attribute: BufferAttribute, count: number) {
  if (!count) return;
  let range = uploadRanges.get(attribute);
  if (!range) {
    range = { start: 0, count: 0 };
    uploadRanges.set(attribute, range);
  }
  range.count = count * attribute.itemSize;
  attribute.clearUpdateRanges();
  attribute.updateRanges.push(range);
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
    float warningPulse=shortWindow && vS.w<.5 ? .86+.12*cos(uTime*4.4) : 1.;
    float ink=0., glow=0., light=0., backing=0.;
    if(vS.x==0.){
      float d=length(p), aa=max(.002,fwidth(d));
      float a=atan(p.x,p.y+.00001)/6.283185;
      float teeth=abs(fract(a*24.+.5)-.5);
      float cut=abs(fract(a*4.+.5)-.5);
      float deep=1.-smoothstep(.007,.014,cut);
      float notch=(1.-smoothstep(.045,.082,teeth))*smoothstep(.91-.05*deep,.92-.05*deep,d);
      float seam=band(d-.984,.007,aa);
      float dashed=shortWindow ? smoothstep(.06,.14,teeth) : 1.;
      ink=max(seam*dashed,notch)*(1.-smoothstep(1.-aa,1.,d));
      glow=exp(-52.*abs(d-.976))*.26;
      light=max(deep,step(fract(a+.5),progress))*.85;
      backing=band(d-.978,.021,aa)*.78;
    }else{
      // Two offset circular vaults meet in a pointed arch. Keep the aperture transparent.
      float x=abs(p.x), y=vUv.y;
      float vault=length(vec2(x+.34,max(0.,y-.51)*2.52))-1.02;
      float aa=max(.004,fwidth(vault));
      float jamb=band(vault,.023,aa);
      float bevel=band(vault-.092,.009,aa)*.68;
      float foot=band(y-.045,.019,fwidth(y))*(1.-smoothstep(.13,.16,abs(x-.71)));
      float key=band(x+abs(y-.889)*2.2-.105,.021,aa);
      float rail=band(x-.57,.025,aa)*step(y,.5);
      float fill=step(y,progress*.5)*step(.001,progress);
      float cross=shortWindow ? band(x-abs(y-.34)*2.45,.036,aa)*(1.-smoothstep(.16,.22,x)) : 0.;
      float exitArrow=shortWindow ? 0. : max(
        band(y-.46+x*.39,.014,fwidth(y))*(1.-smoothstep(.16,.20,x)),
        band(x,.022,aa)*smoothstep(.235,.27,y)*(1.-step(.45,y)));
      ink=max(max(max(jamb,bevel),max(foot,key)),max(max(cross,exitArrow),rail*(.21+.79*fill)));
      light=max(max(jamb*.69,key),max(rail*fill,exitArrow));
      glow=exp(-abs(vault)*10.)*.48+exp(-abs(vault)*3.8)*.13;
      backing=max(band(vault-.03,.092,aa),max(cross,exitArrow))*.88;
    }
    vec3 metal=mix(amber,gold,light);
    vec3 col=mix(vec3(.044,.021,.012),metal,clamp(ink+glow,0.,1.));
    gl_FragColor=vec4(col,clamp(max(backing,ink+glow)*vC.y*warningPulse,0.,1.));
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
  void main(){
    gl_FragColor=vec4(0.);
    vec2 p=vUv;
    float x=abs(p.x), y=p.y, k=vS.x;
    vec3 col=tint(vC.x);
    float aa=max(.016,fwidth(p.x));
    if(vS.y==0.){
      float width=.052+.016*k;
      float offset=k==5. ? .13 : 0.;
      float spine=band(x-offset,width,aa);
      float haze=exp(-x*4.4)*.42;
      if(k==4.) spine=max(spine,band(x-.20-.07*y,.022,aa)*.62);
      if(k==5.) col=mix(col,.58+.42*cos(vec3(0.,4.19,2.09)+p.x*6.5+2.35*y-uTime*1.4),.76);
      float shimmer=uTime>0. ? .90+.10*sin(y*14.-uTime*4.2+k) : 1.;
      float fade=(1.-smoothstep(.58,1.,y))*(.92-.16*y)*smoothstep(-.98,-.82,y);
      vec3 beamCol=mix(col*1.08,mix(col,vec3(1.,.98,.94),.62)*1.38,spine);
      gl_FragColor=vec4(beamCol,min(.96,(spine*.95+haze)*fade*shimmer*vC.y));
    }else{
      float shape=1., inner=0., bevel=0.;
      if(k==1.){
        vec2 leaf=turn(.52)*p;
        shape=length(vec2(abs(leaf.x)+.36,leaf.y))-.82;
        inner=band(leaf.x,.045,aa)*step(abs(leaf.y),.62);
      }else if(k==2.){
        float d=max(x*.92+abs(y+.04)*.72-.68,abs(y)-.76);
        shape=d;
        inner=max(band(abs(x-.22)-.12*(y+.1),.042,aa)*step(abs(y),.48),band(y+.18,.042,aa)*step(x,.26));
      }else if(k==3.){
        shape=max(max(x-.54,abs(y)-.68),p.x+y-.82);
        inner=band(abs(p.x)+abs(y+.05)*.82-.24,.048,aa);
      }else if(k==4.){
        float d=length(p);
        float a=atan(p.y,p.x+.0001);
        float star=.52+.28*cos(a*4.);
        shape=d-star;
        inner=1.-smoothstep(.16,.18+aa,d);
      }else{
        shape=x+abs(y)*.76-.66;
        inner=band(x-.26+.34*abs(y),.038,aa);
        col=mix(col,.64+.36*cos(vec3(0.,4.19,2.09)+p.x*4.2+y*3.2-uTime*1.2),.70);
      }
      float fill=1.-smoothstep(-aa,0.,shape);
      float rim=band(shape,.055,aa);
      float outerEdge=1.-smoothstep(.04,.04+aa*1.4,shape);
      bevel=clamp((p.y*.5-p.x*.35+.35)*fill,0.,1.);
      vec3 jewel=mix(col*.72,mix(col*1.25,vec3(1.,.98,.94),.55),clamp(bevel*.72+inner*.85,0.,1.));
      vec3 framed=mix(vec3(.02,.018,.026),jewel,clamp(fill*.94,0.,1.));
      framed=mix(framed,mix(col*1.32,vec3(1.,.98,.92),.68),rim*.96);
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
      eye.x+=(uv.x-.5)*max(.135,5.4*pixel);
    }else{
      eye.xy+=(uv-.5)*vec2(1.18,.96);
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
      float core=1.-smoothstep(.02,.24,x);
      float lobe=1.-smoothstep(.06,.62,x);
      float fade=(1.-smoothstep(.12,1.,vUv.y))*smoothstep(0.,.06,vUv.y);
      float crystal=vS.z==2. ? 1.-abs(p.y) : 1.;
      vec3 sheath=mix(col,tint(vC.z),.38);
      vec3 c=mix(sheath,vec3(.95,.99,1.),core*.78);
      gl_FragColor=vec4(c,fade*crystal*vC.y*(lobe*.82+core*.28)*(1.-smoothstep(.48,.98,x)));
    }else{
      float d=length(p*vec2(1.,1.48));
      float breakUp=smoothstep(.0,.18,abs(p.x+vS.w*p.y));
      float ripple=band(d-.12-.80*t,.032,max(.016,fwidth(d)))*.72*breakUp;
      float inner=band(d-.06-.48*t,.024,max(.016,fwidth(d)))*.46;
      float x=abs(p.x+.06*vS.w);
      float side=sign(p.x)*vS.w;
      vec2 spray=vec2(.10+(.54+.16*side)*t,(2.15+.82*side)*t*(1.-t));
      float splash=length((vec2(x,p.y)-spray)*vec2(1.25,1.));
      float foam=1.-smoothstep(.05,.18,splash);
      vec3 c=mix(col,tint(vC.z),max(foam,inner*.65));
      gl_FragColor=vec4(c,min(1.,max(foam,max(ripple,inner))*(1.-t*.85)*vC.y));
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
        float mistWave=fbm(p*2.6+vec2(uTime*.35,-uTime*.28));
        float wetPool=smoothstep(.52,.98,d)*(.14+.16*mistWave);
        float softRim=exp(-pow((d-.965)/.055,2.))*(.26+.20*mistWave);
        light=wetPool+softRim;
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
