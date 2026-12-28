import * as THREE from 'three';
import { ARENAS } from '../src/data/enemies';
import { describe, expect, it, vi } from 'vitest';
import { acidRainPhase, EnvironmentBuilder, SanctuaryStage } from '../src/engine/EnvironmentBuilder';
import { calculatePlayfieldRect, PlayfieldProjection, TIER_PROFILES } from '../src/engine/SceneManager';
import { V2Renderer } from '../src/engine';
import type { AssetLoader, ModelLease } from '../src/engine/AssetLoader';
import { HordeDirector, type HordeDirectorOptions } from '../src/gameplay/HordeDirector';
import { createArenaLayout } from '../src/systems/DungeonGenerator';
import type { ArenaId, GameSettings, RenderEntitySnapshot, RenderVfxEvent, WorldSnapshot } from '../src/types/game';

const textures = new Map(['soft_glow','fire_ember','smoke_steam','prism_star','arcane_rune']
  .map(name => ['vfx_tex_' + name, new THREE.Texture()] as const));
const settings = (reducedMotion: boolean) => ({ graphicsQuality: 'high', reducedMotion } as GameSettings);
const player = { x: 0, z: 0, faction: 'ally', kind: 'player' } as RenderEntitySnapshot;
const marsh = createArenaLayout('marsh');
const director = new HordeDirector({
  layout: marsh, player: {}, index: { upsert: vi.fn() },
} as unknown as HordeDirectorOptions);
const frame = (tick: number, props: Partial<WorldSnapshot> = {}) => ({
  tick, player, arena: 'marsh', entities: [], activeEffects: [], ambientEvent: director.ambientEvent(tick), ...props,
} as WorldSnapshot);

function fixture(mobile = false) {
  const scene = new THREE.Scene();
  const env = new EnvironmentBuilder(scene, mobile, ARENAS.marsh.event);
  const warmup = vi.fn();
  env.build(marsh, textures, warmup);
  const mesh = scene.getObjectByName('marsh-acid-rain') as THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  const uniforms = mesh.material.uniforms;
  return { scene, env, warmup, mesh, uniforms };
}

describe('marsh weather, separate from spell rain', () => {
  it('uses the live window, including the warning and the four non-replayed beats', () => {
    const { env, mesh, warmup, uniforms, scene } = fixture();
    expect(warmup).toHaveBeenCalledExactlyOnceWith(mesh);
    for (const tick of [0, 1139, 1140, 1199, 1200, 1289, 1290, 1380, 1470, 1559, 1560, 1590, 2400]) {
      const world = frame(tick);
      env.render(world);
      const expected = tick === 2400 || (tick >= 1200 && tick < 1560) ? 'rain'
        : tick === 1560 ? 'drain' : tick === 1140 || tick === 1199 ? 'warning' : 'dry';
      const phase = acidRainPhase(tick,world.ambientEvent,1560,ARENAS.marsh.event);
      expect(phase.phase).toBe(expected);
      expect(mesh.visible).toBe(expected !== 'dry');
      if (phase.phase === 'rain') {
        expect(phase.beat).toBe(Math.floor((tick % 1200)/90));
        expect(uniforms.uWeather.value.w).toBe([1200,1290,1380,1470,2400].includes(tick) ? 1 : 0);
      }
      const fog = scene.fog!.color.clone();
      env.render(world);
      expect(scene.fog!.color.equals(fog)).toBe(true);
    }
    expect(acidRainPhase(1200,null).phase).toBe('dry');
    env.dispose();
    expect(scene.children).toHaveLength(0);
  });

  it.each([-49,49])('keeps three pre-rain wakes on the ground at x=%s, including after a blink', x => {
    for (const z of [-49,49]) {
      const { env, uniforms, mesh } = fixture(true);
      env.render(frame(1140),undefined,{x,z});
      const points = Array.from<number>(uniforms.uWarning.value);
      expect(mesh.geometry.instanceCount).toBe(3);
      expect(Math.max(...points.map(Math.abs))).toBeLessThanOrEqual(49);
      for (let i=0;i<6;i+=2) {
        const d = Math.hypot(points[i]-x,points[i+1]-z);
        expect(d).toBeGreaterThan(3);
        expect(d).toBeLessThan(7.5);
      }
      env.render(frame(1199),undefined,{x:x*.9,z});
      expect(Array.from(uniforms.uWarning.value)).toEqual(points);
      env.dispose();
    }
  });

  it('keeps reduced-motion drops static, stops at the exclusive end and clears local rain attenuation', () => {
    const { env, mesh, uniforms } = fixture(true);
    env.applySettings(settings(true));
    const effect = { kind:'core_rain', x:2, z:3, radius:4.5 } as RenderVfxEvent;
    const beats: number[] = [];
    for (const tick of [1200,1290,1380,1470]) {
      env.render(frame(tick,{ activeEffects:[effect] }));
      expect(mesh.visible).toBe(true);
      expect(uniforms.uReduced.value).toBe(1);
      expect(uniforms.uWeather.value.x).toBe(0);
      beats.push(uniforms.uWeather.value.w);
      expect(Array.from(uniforms.uSpellRain.value).slice(0,3)).toEqual([2,3,4.5]);
    }
    expect(beats).toEqual([.25,.5,.75,1]);
    env.render(frame(1559));
    expect(uniforms.uSpellRain.value.every((v: number) => v === 0)).toBe(true);
    env.render(frame(1560));
    expect(mesh.visible).toBe(false);
    env.dispose();
  });

  it('forwards player rain alone, even during deferred loading', () => {
    const receiver = { played:new WeakSet(), ready:false, deferred:[] as RenderVfxEvent[] };
    const emit = V2Renderer.prototype.emitVfx.bind(receiver as unknown as V2Renderer);
    for (const kind of ['acid_rain_pulse','core_rain','duo_permafrost']) emit({kind} as RenderVfxEvent);
    expect(receiver.deferred.map(e=>e.kind)).toEqual(['core_rain','duo_permafrost']);
  });
});

describe('environment lifetime and visibility', () => {
  it('never creates, updates or draws a covered stage, even on state changes', () => {
    const receiver = { canvas:{style:{visibility:''}}, governor:{resetWarmup:vi.fn()}, sanctuaryActive:false };
    const preview = V2Renderer.prototype.renderSanctuaryPreview.bind(receiver as unknown as V2Renderer);
    for (const arena of ['crypt','marsh','citadel'] as const) preview({arena,visible:false,dt:1/60});
    expect(receiver.canvas.style.visibility).toBe('hidden');
    expect(receiver).not.toHaveProperty('sanctuary');
  });

  it('bakes shadows only on invalidation, limits enemy cutaways to cover and keeps colliders intact', () => {
    const { env, scene } = fixture();
    expect(env.consumeShadowDirty()).toBe(true);
    const mesh = scene.getObjectByName('pillars') as THREE.InstancedMesh;
    const shader = { ...THREE.ShaderLib.standard, uniforms: {} } as THREE.WebGLProgramParametersWithUniforms;
    (mesh.material as THREE.MeshStandardMaterial).onBeforeCompile(shader,{} as THREE.WebGLRenderer);
    const enemy = { ...player, kind:'enemy', faction:'enemy', x:12, z:-2, height:1.72, radius:.4, hpRatio:1 } as RenderEntitySnapshot;
    env.render(frame(31,{entities:[enemy,{...enemy,x:0},{...enemy,animState:'death'}]}));
    expect(shader.uniforms.uOccludedCount.value).toBe(1);
    expect(Array.from(shader.uniforms.uOccluded.value).slice(0,2)).toEqual([12,-2]);
    expect(env.consumeShadowDirty()).toBe(false);
    env.render(frame(32),undefined,{x:3.6,z:0});
    expect(shader.uniforms.uOccludedCount.value).toBe(0);
    expect(env.consumeShadowDirty()).toBe(true);
    for (const id of ['crypt','marsh','foundry','citadel'] as const) {
      env.build(createArenaLayout(id),textures);
      const pillars = scene.getObjectByName('pillars') as THREE.InstancedMesh;
      expect(pillars.count).toBe(8);
      const pos = pillars.geometry.getAttribute('position');
      for (let i=0;i<pos.count;i++) expect(Math.hypot(pos.getX(i),pos.getZ(i))).toBeLessThanOrEqual(1.00001);
      expect(!!scene.getObjectByName('marsh-acid-rain')).toBe(id === 'marsh');
    }
    env.dispose();
  });

  it('changes actual apse geometry, keeps the camera fixed and releases replaced batches', async () => {
    const lease = { scene:new THREE.Group(), animations:[], release:vi.fn() } as ModelLease;
    const assets = { acquireModel:vi.fn().mockResolvedValue(lease) } as unknown as AssetLoader;
    const stage = new SanctuaryStage(assets,textures,true);
    stage.setReducedMotion(true);
    const counts = new Set<number>();
    let lastDispose: ReturnType<typeof vi.fn> | undefined;
    for (const arena of ['crypt','marsh','foundry','citadel'] as ArenaId[]) {
      stage.update({arena,dt:.05},1440,810);
      if (lastDispose) expect(lastDispose).toHaveBeenCalledOnce();
      const relief = stage.scene.getObjectByName('apse-'+arena) as THREE.Mesh;
      counts.add(relief.geometry.getAttribute('position').count);
      lastDispose = vi.fn();
      relief.geometry.addEventListener('dispose',lastDispose);
      const p = stage.camera.position.clone().sub(new THREE.Vector3(0,.92,0));
      expect(p.length()).toBeCloseTo(7.35,6);
      expect(Math.atan2(p.y,p.z)*180/Math.PI).toBeCloseTo(20,6);
      expect(stage.scene.children.filter(c=>c instanceof THREE.PointLight).length).toBeLessThanOrEqual(2);
    }
    expect(counts.size).toBe(4);
    await Promise.resolve();
    stage.consumeShadowDirty();
    for (let i=0;i<30;i++) stage.update({arena:'citadel',dt:.05},1440,810);
    expect(stage.consumeShadowDirty()).toBe(false);
    stage.dispose();
    expect(lease.release).toHaveBeenCalledOnce();
    expect(lastDispose).toHaveBeenCalledOnce();
  });

  it('retries the selected pet and returns a late lease without overwriting the new pet', async () => {
    const lease = (): ModelLease => ({ scene:new THREE.Group(), animations:[], release:vi.fn() });
    const hero = lease(), first = lease(), stale = lease(), latest = lease();
    let complete!: (value: ModelLease) => void;
    const delayed = new Promise<ModelLease>(resolve => { complete = resolve; });
    const acquireModel = vi.fn().mockResolvedValueOnce(hero).mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error('读取失败')).mockReturnValueOnce(delayed).mockResolvedValueOnce(latest);
    const clock = vi.spyOn(performance,'now').mockReturnValue(0);
    const stage = new SanctuaryStage({acquireModel} as unknown as AssetLoader,textures,false);
    const update = (petAssetId: string) => stage.update({arena:'crypt',petAssetId,dt:0},1440,810);
    try {
      update('pet-4'); await Promise.resolve();
      update('pet-1'); await Promise.resolve();
      expect(first.scene.parent!.parent!.visible).toBe(false);
      expect(stage.retryDue()).toBe(false);
      clock.mockReturnValue(2001);
      expect(stage.retryDue()).toBe(true);
      update('pet-1');
      update('pet-2'); await Promise.resolve();
      complete(stale); await Promise.resolve();
      expect(first.release).toHaveBeenCalledOnce();
      expect(stale.release).toHaveBeenCalledOnce();
      expect(latest.release).not.toHaveBeenCalled();
      expect(latest.scene.parent!.parent!.parent).toBe(stage.scene);
    } finally {
      clock.mockRestore();
      stage.dispose();
    }
    expect(latest.release).toHaveBeenCalledOnce();
  });
});

describe('battle camera and four quality profiles', () => {
  it('uses the expanded ground footprint in CSS pixels, with no loss of the pulse on lower tiers', () => {
    expect(TIER_PROFILES.map(t=>t.bloomScale)).toEqual([.75,.5,0,0]);
    expect(TIER_PROFILES.map(t=>t.dprCap)).toEqual([2,1.5,1.25,1]);
    const { env, mesh, uniforms } = fixture(true);
    for (const [width,height,top,right,bottom,left] of [[1440,810,0,0,0,0],[390,844,47,0,34,0],[844,390,0,47,21,47]]) {
      const rect = calculatePlayfieldRect(width,height,{top,right,bottom,left});
      const view = new PlayfieldProjection(width,height,rect);
      expect(view.getSafeInscribedRadius()).toBeGreaterThanOrEqual(7.5-1e-8);
      expect(view.camera.position.x).toBe(0);
      expect(Math.atan2(view.camera.position.y,view.camera.position.z)).toBeCloseTo(52 * Math.PI / 180,8);
      const bounds = view.getGroundCullBounds(player,1.6,2.5,1);
      for (const tier of TIER_PROFILES) {
        env.applyPerfTier(tier);
        env.render(frame(1380),undefined,player,bounds,rect.height);
        expect(mesh.visible).toBe(true);
        expect(uniforms.uHeight.value).toBe(rect.height);
        expect(uniforms.uBounds.value.z).toBeCloseTo(bounds.maxX-bounds.minX);
        expect(uniforms.uWeather.value.w).toBe(1);
      }
      let gap = Infinity;
      for (let i=0;i<3600;i++) {
        const a = i*Math.PI/1800;
        const point = view.projectWorldToCss(6*Math.sin(a),0,6*Math.cos(a));
        gap = Math.min(gap,point.x-rect.x,rect.x+rect.width-point.x,point.y-rect.y,rect.y+rect.height-point.y);
      }
      expect(gap).toBeGreaterThanOrEqual(8);
    }
    env.dispose();
  });
});
