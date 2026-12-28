import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { AssetLoader } from '../src/engine/AssetLoader';
import { CrowdRenderer } from '../src/engine/CrowdRenderer';
import { VfxManager, VFX_CAPS, VFX_TEXTURES } from '../src/engine/VfxManager';
import { EXIT, RAIN_EDGE, STATIC_FIRE, STATIC_ICE, WINTER_EDGE, lootProfiles } from '../src/engine/VfxProfiles';
import type {
  GameSettings, RenderEntitySnapshot, RenderLootDropSnapshot, RenderPortalSnapshot, RenderTelegraphSnapshot,
  RenderVfxEvent, WorldSnapshot,
} from '../src/types/game';

const player: RenderEntitySnapshot = {
  uid: 'hero', kind: 'player', faction: 'ally', assetId: 'hero-4', x: 0, z: 0, height: 1.85, yaw: 0,
  radius: .45, hpRatio: 1, shieldRatio: 0, animState: 'idle', animPhase: 0, hitFlash: 0, freezeTint: 0,
  ditherFade: 0, isElite: false, eliteTint: null, bossUid: null, partUid: null, poiseRatio: null,
};
const exit: RenderPortalSnapshot = { active: true, x: 0, z: 0, radius: 3.2, progress: 0, remainingSeconds: 40,
  nextWindowSeconds: 120, heldTicks: 0, requiredTicks: 240, canFinish: true };
const frame = (opts: Partial<WorldSnapshot> = {}): WorldSnapshot => ({
  arena: 'crypt', tick: 0, torment: 1, player, entities: [], projectiles: [], portal: { ...exit, active: false },
  telegraphs: [], lootDrops: [], bossHud: null, ambientEvent: null, activeEffects: [], ...opts,
});
const event = (kind: string, fieldId?: string, radius = 4.5): RenderVfxEvent => ({
  kind, fieldId, x: 0, y: .85, z: 0, yaw: 0, endX: null, endZ: null,
  radius, scale: 1, duration: 0, color: 0x50c7ff, element: 'water', label: null,
});
const settings = (reducedMotion: boolean): GameSettings => ({
  reducedMotion, graphicsQuality: 'high', masterVolume: 0, sfxVolume: 0, ambientVolume: 0, uiVolume: 0, bgmVolume: 0,
  muted: true, damageNumbers: false, cameraShake: false, showFps: false,
});
const disposers: (() => void)[] = [];
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); });

function fixture(mobile = false) {
  const scene = new THREE.Scene();
  const texture = new THREE.Texture();
  const vfx = new VfxManager(scene, new Map(VFX_TEXTURES.map(id => [id, texture])), mobile,
    x => ({ visible: x < 90 }), () => {});
  disposers.push(() => { vfx.dispose(); texture.dispose(); });
  const render = (opts: Partial<WorldSnapshot> = {}) => vfx.render(frame(opts), 0, 626, 1 / 60);
  const mesh = (key: string, root = scene) =>
    root.getObjectByName('ds_vfx_' + key + '_v3') as THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  const rows = (key: string, attr: string) => {
    const m = mesh(key);
    const a = m.geometry.getAttribute(attr);
    const n = !m.visible ? 0 : m.type === 'Points' ? m.geometry.drawRange.count : m.geometry.instanceCount;
    return Array.from({ length: n }, (_, i) => [a.getX(i), a.getY(i), a.getZ(i), a.getW(i)]);
  };
  return { vfx, scene, render, rows, mesh };
}

describe('battlefield silhouette hierarchy', () => {
  it('draws one amber arch and one exact rim from frame zero, changes to a muted warning and closes cleanly', () => {
    const { vfx, render, rows } = fixture();
    vfx.emit(event('portal_open'));
    vfx.emit(event('portal_tick'));
    render({ portal: exit });
    expect(rows('gate', 'aC').map(c => [c[0], c[2]])).toEqual([[EXIT.amber, EXIT.light], [EXIT.amber, EXIT.light]]);
    expect(rows('gate', 'aP')[0][3]).toBeCloseTo(3.2);
    expect(rows('gate', 'aS').map(s => s[0])).toEqual([0, 1]);
    expect(rows('ground_rune', 'aP')).toEqual([]);
    render({ tick: 1, portal: { ...exit, heldTicks: 120 } });
    expect(rows('gate', 'aS')[1][1]).toBe(.5);
    render({ tick: 2, portal: { ...exit, heldTicks: 120, canFinish: false } });
    expect(rows('gate', 'aC')[1][0]).toBe(EXIT.closed);
    expect(rows('gate', 'aS')[1].slice(1, 3)).toEqual([.5, 1]);
    vfx.emit(event('portal_close'));
    render({ tick: 3 });
    expect(rows('gate', 'aP')).toEqual([]);
    expect(rows('points_add', 'aP')).toEqual([]);
  });

  it('deduplicates by field identity, preserves same-position casts and replaces only the retired instance', () => {
    const { vfx, render, rows } = fixture();
    const rains = ['a', 'b', 'c'].map((id, i) => event('core_rain', id, i === 2 ? 6.3 : 4.5));
    vfx.emit(rains[0]);
    vfx.emit(event('core_rain_pulse', 'a'));
    const activeEffects = [...rains, { ...rains[0] }];
    render({ activeEffects });
    expect(rows('ground_rune', 'aS').map(s => s[0])).toEqual([RAIN_EDGE, RAIN_EDGE, RAIN_EDGE]);
    const before = rows('rain', 'aP');
    expect(before.length).toBeGreaterThan(20);
    expect(rows('rain', 'aS').some(s => s[0] === 1)).toBe(true);
    render({ activeEffects: [rains[1], rains[2], event('core_rain', 'd', 5.5)], tick: 275 });
    expect(rows('ground_rune', 'aP').map(p => +p[3].toFixed(1)).sort()).toEqual([4.5, 5.5, 6.3]);
    const later = rows('rain', 'aP');
    render({ activeEffects: [rains[1], rains[2], event('core_rain', 'd', 5.5)], tick: 278 });
    expect(rows('rain', 'aP')).not.toEqual(later);
    vfx.reset();
    render({ activeEffects: [rains[0]] });
    expect(rows('ground_rune', 'aP')).toHaveLength(1);
    render({ tick: 1 });
    expect(rows('rain', 'aP')).toEqual([]);
  });

  it('keeps winter pools grounded, ignores arena rain and shadow copies, attenuates only the exit overlap', () => {
    const { vfx, render, rows } = fixture();
    vfx.emit(event('acid_rain_pulse', 'acidRain:1200', 6));
    vfx.emit(event('duo_permafrost_pulse', 'pool', 3));
    render({ activeEffects: [event('duo_permafrost', 'pool', 3), event('leg_froststep', 'copy', .75)] });
    expect(rows('ground_rune', 'aS').map(s => s[0])).toEqual([WINTER_EDGE]);
    expect(rows('rain', 'aP')).toEqual([]);
    const activeEffects = [event('core_rain', 'real-3m', 3)];
    render({ activeEffects });
    const full = rows('rain', 'aC');
    render({ activeEffects, portal: exit });
    expect(rows('rain', 'aC')[0][1]).toBeCloseTo(full[0][1] * .24);
    expect(rows('ground_rune', 'aV')[0][2]).toBe(1);
    render({ activeEffects, portal: { ...exit, x: 30 } });
    expect(rows('rain', 'aC')).toEqual(full);
  });

  it('renders the interpolated foot once after all 97 warnings and without warnings', () => {
    const { vfx, render, mesh } = fixture();
    const pages: number[][] = [];
    let previousRange: { start: number; count: number } | undefined;
    const renderer = { autoClear: true, getPixelRatio: () => 1, render(overlay: THREE.Scene) {
      const danger = mesh('warning', overlay), foot = mesh('mage_foot', overlay);
      if (danger.visible) {
        const positions = danger.geometry.getAttribute('aP') as THREE.BufferAttribute;
        const range = positions.updateRanges[0];
        expect(range).toEqual({ start: 0, count: danger.geometry.instanceCount * 4 });
        if (previousRange) expect(range).toBe(previousRange);
        previousRange = range;
        positions.clearUpdateRanges(); // Three.js clears this list after each GPU upload.
      }
      expect(danger.material.depthTest).toBe(false);
      expect(foot.material.depthTest).toBe(false);
      expect(foot.renderOrder).toBeGreaterThan(danger.renderOrder);
      pages.push([danger.visible ? danger.geometry.instanceCount : 0, +foot.visible, foot.geometry.getAttribute('aP').getX(0)]);
    } } as unknown as THREE.WebGLRenderer;
    const warnings = Array.from({ length: 97 }, (_, i): RenderTelegraphSnapshot => ({
      id: String(i), shape: 'line', sourceKind: 'charge', radius: .7, length: 7, x: 0, z: 1, yaw: .65,
      angleDeg: 0, innerRadius: 0, progress: .93, urgent: true, color: 0xd93829,
    }));
    vfx.playerFoot(.125, 2);
    render();
    vfx.renderWarnings(renderer, new THREE.Camera(), warnings);
    render({ tick: 1 });
    vfx.renderWarnings(renderer, new THREE.Camera(), []);
    expect(pages).toEqual([[96, 0, .125], [1, 1, .125], [0, 1, 0]]);
    expect(renderer.autoClear).toBe(true);
  });

  it('reuses live warning timing but forgets an expired duration when the ID returns', () => {
    const { vfx, render } = fixture();
    const renderer = { autoClear: true, getPixelRatio: () => 1, render() {} } as unknown as THREE.WebGLRenderer;
    const camera = new THREE.Camera();
    const sample = (tick: number, progress?: number) => {
      render({ tick });
      vfx.renderWarnings(renderer, camera, progress === undefined ? [] : [{
        id: 'slam', shape: 'circle', radius: 2, x: 0, z: 0, yaw: 0, length: 0,
        innerRadius: 0, angleDeg: 360, progress, urgent: true, color: 0xd93829,
      }]);
      return vfx['warningTiming'].get('slam');
    };
    const first = sample(10, .25);
    expect(first).toBeDefined();
    expect(sample(25, .5)).toBe(first);
    expect(first).toMatchObject({ tick: 25, progress: .5, duration: 60 });
    expect(sample(25)).toBeUndefined();
    const next = sample(27, .75);
    expect(next).toBe(first);
    expect(next?.duration).toBeUndefined();
  });

  it('retains the last staff position without replaying its glow or aliasing remote lightning', () => {
    const { vfx, render, rows } = fixture();
    const local = event('core_chainlightning');
    const remote = { ...local, x: 4, y: .1 };
    const world = frame();
    vfx.staffOrb(.2, 1.4, .3, 1);
    render();
    expect(rows('points_add', 'aP')).toHaveLength(2);
    const staff = vfx['electricOrigin'](local, world);
    const far = vfx['electricOrigin'](remote, world);
    expect(far).toEqual({ x: 4, y: .75, z: 0 });
    expect(staff).toEqual({ x: .2, y: 1.4, z: .3 });
    render({ tick: 1 });
    expect(rows('points_add', 'aP')).toHaveLength(0);
    vfx.staffOrb(.4, 1.6, .5, 0);
    expect(vfx['electricOrigin'](local, world)).toBe(staff);
    expect(staff.x).toBe(.4);
    expect(vfx['electricOrigin']({ ...remote, x: 6 }, world)).toBe(far);
    vfx.emit(event('blink'));
    expect(vfx['electricOrigin'](local, world)).toBe(far);
    vfx.staffOrb(.4, 1.6, .5, 0);
    vfx.reset();
    expect(vfx['electricOrigin'](local, world)).toBe(far);
    render();
    expect(rows('points_add', 'aP')).toHaveLength(0);
  });

  it('keeps the mage wrist swinging and casting with reduced motion enabled', async () => {
    // One named joint exercises the real pose update without a browser or a model download.
    const scene = new THREE.Scene(), model = new THREE.Group(), hand = new THREE.Bone();
    hand.name = 'Hand_L';
    const body = new THREE.Mesh(new THREE.PlaneGeometry(1, 1.85), new THREE.MeshStandardMaterial());
    model.add(body, hand);
    const assets = {
      getAsset: () => ({ role: 'hero' }),
      acquireTexture: async () => ({ texture: new THREE.Texture(), release() { this.texture.dispose(); } }),
      acquireModel: async () => ({ scene: model, animations: [], release() { body.geometry.dispose(); body.material.dispose(); } }),
    } as unknown as AssetLoader;
    const crowd = new CrowdRenderer(scene, assets, error => { throw error; }, () => {});
    disposers.push(() => crowd.dispose());
    await crowd.prepare([player.assetId]);
    crowd.setReducedMotion(true);
    let tick = 0;
    const step = (hero: RenderEntitySnapshot) => crowd.render(frame({ tick: tick++, player: hero }), 1, 1 / 60);
    step(player);
    const wrist = scene.getObjectByName(player.uid)!.getObjectByName(hand.name)!;
    const swings = [];
    for (let i = 1; i <= 36; i++) {
      step({ ...player, z: i * .09, animState: 'move', moveReason: 'walk' });
      swings.push(wrist.rotation.x);
    }
    expect(Math.min(...swings)).toBeLessThan(-.05);
    expect(Math.max(...swings)).toBeGreaterThan(.05);
    const stopped = { ...player, z: 36 * .09 };
    for (let i = 0; i < 36; i++) step(stopped);
    const rest = wrist.rotation.x;
    crowd.emit({ ...event('cast'), z: stopped.z });
    for (let i = 0; i < 8; i++) step(stopped);
    expect(wrist.rotation.x - rest).toBeGreaterThan(.1);
    for (let i = 0; i < 12; i++) step(stopped);
    expect(wrist.rotation.x).toBeCloseTo(rest, 3);
  });

  it('uses distinct ordered loot glyphs, no white pillar, and leaves a glint past the column cap', () => {
    const { render, rows } = fixture();
    const drops = Object.keys(lootProfiles).map((key, x): RenderLootDropSnapshot => ({
      uid: key, x, z: 0, kind: key === 'module' ? 'module' : 'equipment',
      rarity: key === 'module' ? null : key as RenderLootDropSnapshot['rarity'], label: '', unextracted: false,
    }));
    render({ lootDrops: drops });
    const beams = rows('loot_marks', 'aP').filter((_, i) => i % 2 === 0);
    expect(beams.map(p => p[0])).toEqual([5, 4, 3, 2, 1]);
    expect(beams.every((p, i) => !i || beams[i - 1][3] > p[3])).toBe(true);
    expect(new Set(rows('loot_marks', 'aS').map(s => s[0])).size).toBe(5);
    expect(new Set(rows('loot_marks', 'aC').map(s => s[0])).size).toBe(5);
    const pile = Array.from({ length: 33 }, (_, x) => ({ ...drops[1], uid: String(x), x }));
    render({ lootDrops: [...pile, { ...drops[5], x: 100 }] });
    expect(rows('loot_marks', 'aP')).toHaveLength(VFX_CAPS.loot * 2);
    expect(rows('points_add', 'aP')).toHaveLength(33);
    render({ lootDrops: [drops[0]] });
    expect(rows('loot_marks', 'aP')).toEqual([]);
  });

  it.each([true, false])('uses fixed full-radius signs and purges animated particles on switching, mobile=%s', mobile => {
    const { vfx, scene, render, rows, mesh } = fixture(mobile);
    vfx.emit({ ...event('core_ember', undefined, 1.8), element: 'fire' });
    render();
    const particles = scene.getObjectByName('ds_incandescent_particles')!;
    expect(particles.visible).toBe(true);
    vfx.applySettings(settings(true));
    vfx.emit({ ...event('core_frostnova', 'ice', 4.2), element: 'ice' });
    const activeEffects = [event('core_rain', 'rain')];
    render({ tick: 1, activeEffects, portal: exit });
    expect(particles.visible).toBe(false);
    expect(rows('ground_rune', 'aS').map(s => s[0])).toEqual([RAIN_EDGE, STATIC_FIRE, STATIC_ICE]);
    expect(rows('ground_rune', 'aP').map(p => +p[3].toFixed(1))).toEqual([4.5, 1.8, 4.2]);
    const sample = () => ['ground_rune', 'points_add', 'rain', 'gate'].map(k =>
      ['aP', 'aV', 'aS', 'aC'].map(a => rows(k, a)));
    const before = sample();
    render({ tick: 16, activeEffects, portal: exit });
    expect(sample()).toEqual(before);
    expect(mesh('ground_rune').material.uniforms.uTime.value).toBe(0);
    expect(rows('rain', 'aS').every(s => s[0] === 0)).toBe(true);
    expect(vfx.heatWaves.every(n => n === 0)).toBe(true);
    expect(scene.getObjectByName('ds_billowing_mist')?.visible).toBe(false);
  });

  it('keeps all 64 real lightning paths before the overflow fallback', () => {
    const { vfx, render, rows } = fixture();
    for (let i = 1; i <= 65; i++) vfx.emit({ ...event('core_chainlightning'), element: 'lightning',
      endX: i * .125, endZ: 2 });
    render();
    const ends = rows('arc_ribbon', 'aV');
    expect(ends).toHaveLength(64);
    expect(ends.map(p => p[0])).toEqual(Array.from({ length: 64 }, (_, i) => (i + 1) * .125));
    expect(rows('vel_quad', 'aP')).toHaveLength(1);
  });

  it('renders real repeat impacts without repeating the cast delay or simulating a second rain', () => {
    const { vfx, render, rows } = fixture();
    for (const kind of ['core_meteor_pulse', 'core_thunderpillar_pulse', 'core_gravity_collapse',
      'core_gravity_pulse', 'core_frostnova_pulse']) vfx.emit({ ...event(kind, kind, 2), element: 'lightning' });
    render();
    const radii = rows('ground_rune', 'aP').map(p => p[3]);
    expect(radii.length).toBeGreaterThanOrEqual(5);
    expect(radii).toContain(2);
    expect(radii.every(r => r > 0 && r <= 2.1)).toBe(true);
    expect(rows('rain', 'aP')).toEqual([]);
    expect(rows('vert_beam', 'aP')).toEqual([]);
    expect(rows('arc_ribbon', 'aP')).toEqual([]);
  });

  it('keeps actual missile and orbit positions moving in reduced mode', () => {
    const { vfx, render, rows } = fixture();
    vfx.applySettings(settings(true));
    for (const x of [0, 1]) {
      const orbit = { ...event('core_orbitblades', 'blade', 2.8), yaw: x * Math.PI / 2, scale: .45, label: '2' };
      render({ tick: x, activeEffects: [orbit], projectiles: [{ uid: 's', kind: 'player', x, y: .65, z: 0,
        vx: 2, vz: 0, radius: .2, scale: 1, color: 0, element: 'fire' }] });
      const positions = rows('vel_quad', 'aP');
      expect(positions[0][0]).toBe(x);
      expect(positions[1][2]).toBeCloseTo(x * 2.8);
    }
  });

  it('uses volumetric fireball particles without STATIC_FIRE, dense rain, and visible dual-layer XP orbs', () => {
    const { vfx, scene, render, rows } = fixture();
    vfx.emit({ ...event('core_ember', undefined, 1.8), element: 'fire' });
    render();
    expect(rows('ground_rune', 'aS').every(s => s[0] !== STATIC_FIRE)).toBe(true);
    expect(scene.getObjectByName('ds_incandescent_particles')?.visible).toBe(true);
    expect(scene.getObjectByName('ds_billowing_mist')?.visible).toBe(true);

    render({ tick: 1, activeEffects: [event('core_rain', 'heavy-rain', 4.5)] });
    expect(rows('rain', 'aP').length).toBeGreaterThanOrEqual(80);
    expect(rows('rain', 'aS').some(s => s[0] === 1)).toBe(true);

    const xpDrop: RenderLootDropSnapshot = {
      uid: 'xp-1', x: 1, z: 0, kind: 'xp', rarity: null, label: '', unextracted: false,
    };
    render({ tick: 2, lootDrops: [xpDrop] });
    const xpPoints = rows('points_add', 'aP');
    expect(xpPoints.length).toBeGreaterThanOrEqual(2);
    expect(xpPoints.every(p => p[3] >= 0.35)).toBe(true);
  });
});
