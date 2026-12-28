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
      float unit=max(aS.z,14.*uWarningDpr*abs(eye.z)/(uPixels*projectionMatrix[1][1]));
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
    float aa=max(.018,fwidth(p.x));
    if(vS.y==0.){
      float width=.06+.018*k;
      float offset=k==5. ? .145 : 0.;
      float spine=band(x-offset,width,aa);
      float haze=exp(-x*4.)*.44;
      if(k==4.) spine=max(spine,band(x-.22-.08*y,.024,aa)*.65);
      if(k==5.) col=mix(col,.56+.44*cos(vec3(0.,4.19,2.09)+p.x*7.+2.35*y),.74);
      float fade=(1.-smoothstep(.62,1.,y))*(.88-.13*y);
      gl_FragColor=vec4(mix(col,col*1.24+vec3(.04),spine),min(.96,(spine+haze)*fade*vC.y));
    }else{
      float glyph=0., paper=0.;
      if(k==1.){
        vec2 leaf=turn(.56)*p;
        float shape=length(vec2(abs(leaf.x)+.37,leaf.y))-.81;
        glyph=max(band(shape,.058,aa),band(leaf.x,.044,aa)*step(abs(leaf.y),.65));
        paper=1.-smoothstep(0.,aa,shape);
      }else if(k==2.){
        float horns=abs(x-.31-.33*y);
        glyph=max(band(horns,.078,aa)*step(abs(y),.68),band(y+.35,.055,aa)*step(x,.25));
      }else if(k==3.){
        float page=max(max(x-.57,abs(y)-.70),p.x+y-.86);
        float rune=abs(p.x)+abs(y+.065)*.84;
        glyph=max(band(page,.063,aa),band(rune-.255,.045,aa));
        paper=1.-smoothstep(0.,aa,page);
      }else if(k==4.){
        float d=length(p);
        float ray=abs(sin(atan(p.y,p.x+.0001)*4.))*d;
        glyph=max(band(ray,.108,aa)*smoothstep(.32,.42,d)*(1.-smoothstep(.73,.89,d)),
                  1.-smoothstep(.21,.24+aa,d));
      }else{
        float facet=x+abs(y)*.76;
        glyph=max(band(facet-.59,.054,aa),band(x-.27+.34*abs(y),.032,aa)*step(facet,.59));
        paper=1.-smoothstep(0.,aa,facet);
        col=mix(col,.65+.35*cos(vec3(0.,4.19,2.09)+p.x*4.+y*3.),.66);
      }
      float dark=max(paper*.78,.65*(1.-smoothstep(.48,.96,length(p))));
      gl_FragColor=vec4(mix(vec3(.012,.015,.024),col*1.22,glyph),max(dark,glyph));
    }
`;

// Single instanced pass. The falling streak ends at the same world anchor as its splash.
export const rainVertex = `
  void main(){
    float phase=aP.w;
    vec3 anchor=aP.xyz;
    vec4 eye=modelViewMatrix*vec4(anchor,1.);
    if(aS.x==0.){
      float height=(1.-phase)*aV.x + uv.y*min(aV.y,phase*aV.x+.16);
      eye=modelViewMatrix*vec4(anchor+vec3(-.235,1.,-.095)*height,1.);
      float pixel=abs(eye.z)*uWarningDpr/(uPixels*projectionMatrix[1][1]);
      eye.x+=(uv.x-.5)*max(.104,4.6*pixel);
    }else{
      eye.xy+=(uv-.5)*vec2(.78,.68);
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
      float lobe=1.-smoothstep(.04,.54,x);
      float fade=(1.-smoothstep(.04,1.,vUv.y))*smoothstep(0.,.075,vUv.y);
      float crystal=vS.z==2. ? 1.-abs(p.y) : 1.;
      vec3 c=mix(vec3(.015,.075,.115),mix(col,tint(vC.z),lobe*.59),lobe);
      gl_FragColor=vec4(c,fade*crystal*vC.y*(1.-smoothstep(.42,.97,x)));
    }else{
      float d=length(p*vec2(1.,1.5));
      float breakUp=smoothstep(.01,.21,abs(p.x+vS.w*p.y));
      float ripple=band(d-.14-.77*t,.019,max(.018,fwidth(d)))*.32*breakUp;
      float x=abs(p.x+.08*vS.w);
      float side=sign(p.x)*vS.w;
      vec2 spray=vec2(.08+(.46+.15*side)*t,(1.92+.76*side)*t*(1.-t));
      float splash=length((vec2(x,p.y)-spray)*vec2(1.35,1.));
      float foam=1.-smoothstep(.04,.14,splash);
      gl_FragColor=vec4(mix(col,tint(vC.z),foam),max(foam,ripple)*(1.-t)*vC.y);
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
        float bead=length(vec2(sector*1.8,(d-.93)*1.5));
        light=trim*gap*.39+.45*(1.-smoothstep(.022,.042+aa,bead));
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
