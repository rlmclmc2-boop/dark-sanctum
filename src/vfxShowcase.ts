import { REGULAR_ENEMIES as enemies } from './data/enemies';
import { CORE_SPELLS } from './data/mageModules';
import { V2Renderer } from './engine';
import { effect } from './gameplay/CombatEngine';
import { createArenaLayout } from './systems/DungeonGenerator';
import type {
  DamageType, FloatingTextEvent, GameSettings, RenderEntitySnapshot, RenderLootDropSnapshot,
  RenderProjectileSnapshot, RenderVfxEvent, Vec2, WorldSnapshot,
} from './types/game';
import type { CoreDef } from './types/spells';
import { FloatingTextManager, type FloatingFrame } from './ui/FloatingTextManager';

declare global {
  interface Window { __VFX_SHOWCASE_READY?: boolean }
}

// These are presentation snapshots, never a raid, a command port, or a save.
const HZ = 60, LENGTH = 288, TAU = 2 * Math.PI;
const party = [enemies.boar, enemies.ghost, enemies.troll, enemies.goblin, enemies.slime];
const formation = [[-3.9, -1.9], [-.55, -4.7], [3.65, -2.25], [3.8, 2.15], [-3.6, 2.35]];
const lootFormation = [[-5, -.65], [-3.7, -3.65], [-1.35, -4.8], [4.45, 2.15], [-5.1, 1.7]];
const chains = [[2, 1, 0, 4], [0, 1, 2, 3], [3, 2, 1, 0]];
const origin = { x: 0, z: 0 };
type Actor = { -readonly [K in keyof RenderEntitySnapshot]: RenderEntitySnapshot[K] };

function actor(assetId: string, height: number, radius: number, x: number, z: number): Actor {
  const hero = assetId === 'hero-4';
  return {
    uid: assetId, assetId, height, radius, x, z, yaw: hero ? 0 : Math.atan2(-x, -z),
    kind: hero ? 'player' : 'enemy', faction: hero ? 'ally' : 'enemy', animState: 'idle',
    animPhase: 0, hpRatio: 1, shieldRatio: 0, hitFlash: 0, freezeTint: 0, ditherFade: 0,
    isElite: false, eliteTint: null, bossUid: null, partUid: null, poiseRatio: null,
  };
}

function makeFrame(tick: number, skill: string) {
  const entities = party.map((e, i) => {
    let [x, z] = formation[i];
    const distance = Math.hypot(x, z);
    if (skill === 'core_orbitblades' || skill === 'core_frostnova') {
      const range = skill === 'core_orbitblades' ? 3.54 : 3.94;
      x *= range / distance;
      z *= range / distance;
    } else if (skill === 'loot_and_xp') {
      // Leave the centre foreground to the pickups and the far right to the gate.
      [x, z] = lootFormation[i];
    }
    const enemy = actor(e.assetId, e.height, e.radius, x, z);
    enemy.animPhase = ((tick + i * 11) % HZ) / HZ;
    return enemy;
  });
  const world = {
    tick, arena: 'crypt', torment: 1, player: actor('hero-4', 1.85, .45, 0, 0), entities,
    projectiles: [] as RenderProjectileSnapshot[], activeEffects: [] as RenderVfxEvent[],
    lootDrops: [] as RenderLootDropSnapshot[], telegraphs: [], bossHud: null, ambientEvent: null,
    portal: { active: skill === 'loot_and_xp', x: 5.65, z: -1.6, radius: 3.2, progress: 0,
      remainingSeconds: 40 - tick / HZ, nextWindowSeconds: 0, canFinish: true },
  } satisfies WorldSnapshot;
  return { world, fx: [] as RenderVfxEvent[], text: [] as FloatingTextEvent[], phase: '', clock: '',
    labels: [] as { node: HTMLElement; transform: string; opacity: string }[] };
}
type Frame = ReturnType<typeof makeFrame>;

// effect() spreads its position argument. Copy just XZ, never the source actor's identity or kind.
function cue(kind: string, p: Vec2, radius: number, type: DamageType, end?: Vec2, y = .85) {
  return effect(kind, { x: p.x, z: p.z }, radius, type, end, y);
}

/** Compile all geometry, attacks and HUD strings once. Only the render timestamp changes on replay. */
class Timeline {
  readonly frames: Frame[];
  readonly events: RenderVfxEvent[] = [];

  constructor(id: string, spell?: CoreDef) {
    this.frames = Array.from({ length: LENGTH }, (_, t) => makeFrame(t, id));
    if (spell) this.spell(spell);
    else if (id === 'reactions') this.reactions();
    else this.loot();
    let phase = '施法';
    for (let t = 0; t < LENGTH; t++) {
      const frame = this.frames[t];
      this.events.push(...frame.fx);
      frame.phase = phase = frame.phase || phase;
      frame.clock = (Math.floor(t / 6) / 10).toFixed(1) + ' 秒';
    }
  }

  private cast(tick: number, target: Vec2, type: DamageType) {
    const yaw = Math.atan2(target.x, target.z);
    const cast = cue('cast', origin, .4, type, target, 1.15);
    this.frames[tick].fx.push({ ...cast, yaw });
    for (let t = tick; t < LENGTH; t++) {
      const hero = this.frames[t].world.player;
      hero.aimYaw = hero.yaw = yaw;
      hero.animState = t < tick + 16 ? 'attack' : 'idle';
      hero.animPhase = Math.min(1, (t - tick) / 16);
    }
  }

  private hit(tick: number, index: number, type: DamageType, amount: number, crit = false, recipe?: string) {
    const frame = this.frames[tick];
    const e = frame.world.entities[index];
    const hit: FloatingTextEvent = {
      id: 'hit-' + tick + '-' + index + '-' + frame.text.length, tier: crit ? 1 : 3,
      kind: 'damage', targetUid: e.uid, x: e.x, y: e.height, z: e.z, damageType: type,
      amount, isCrit: crit, isKill: false, absorbed: 0, sourceX: 0, sourceZ: 0,
    };
    if (recipe) {
      const triune = type === 'arcane';
      frame.text.push({ ...hit, kind: triune ? 'triune' : 'reaction', tier: triune ? 0 : 1,
        id: hit.id + '-name', isCrit: false, amount: 0, recipeLabel: recipe });
    }
    frame.text.push(hit);
    for (let t = tick; t < Math.min(tick + 64, LENGTH); t++) {
      const target = this.frames[t].world.entities[index];
      if (t < tick + 9) {
        target.hitFlash = 1 - (t - tick) / 9;
        target.animState = 'hit';
      }
      if (recipe) continue;
      if (type === 'fire' || type === 'water' || type === 'lightning' || type === 'ice') target.auras = [type];
      if (type === 'ice') target.freezeTint = Math.min(1, (tick + 64 - t) / 16);
    }
  }

  private area(tick: number, center: Vec2, radius: number, spell: CoreDef, amount: number) {
    this.frames[tick].world.entities.forEach((e, i) => {
      if (Math.hypot(e.x - center.x, e.z - center.z) <= radius + e.radius)
        this.hit(tick, i, spell.damageType, amount, spell.heavy && i === 2);
    });
  }

  private spell(s: CoreDef) {
    const amount = Math.round(s.flatDamage + 85 * s.spellRatio);
    const casts = s.shape === 'gravity' || s.shape === 'orbit' ? [0, 144]
      : s.shape === 'rain' ? [0, 77] : [0, 100, 200];
    for (let k = 0; k < casts.length; k++) {
      const tick = casts[k], frame = this.frames[tick];
      const index = s.shape === 'arc' ? chains[k][0] : [2, 0, 1][k];
      const target = frame.world.entities[index];
      this.cast(tick, target, s.damageType);
      if (s.shape === 'projectile') {
        const distance = Math.hypot(target.x, target.z);
        const speed = s.projectileSpeed!, radius = s.projectileRadius!;
        const vx = target.x / distance * speed, vz = target.z / distance * speed;
        const contact = (distance - target.radius - radius) / speed;
        const impact = tick + Math.ceil(contact * HZ);
        const burst = cue(s.id, { x: vx * contact, z: vz * contact }, s.radius ?? radius, s.damageType);
        const uid = 'missile-' + k;
        frame.phase = '飞弹';
        for (let t = tick; t < impact + (s.pierceCount ? 10 : 0); t++) {
          const age = (t - tick) / HZ;
          this.frames[t].world.projectiles.push({ uid, kind: 'player', element: s.damageType,
            x: vx * age, y: .95, z: vz * age, vx, vz, radius, scale: 1, color: burst.color });
        }
        this.frames[impact].fx.push(burst);
        this.frames[impact].phase = s.pierceCount ? '穿透' : '爆发';
        this.hit(impact, index, s.damageType, amount, k === 1);
        this.frames[impact + 20].phase = '余韵';
      } else if (s.shape === 'arc') {
        frame.phase = '跃迁';
        let source: Vec2 = origin;
        for (let jump = 0; jump <= s.chainCount!; jump++) {
          const i = chains[k][jump];
          const next = frame.world.entities[i];
          frame.fx.push(cue(s.id, source, s.radius!, s.damageType, next));
          this.hit(tick, i, s.damageType, amount, jump === 0);
          source = next;
        }
        this.frames[tick + 16].phase = '余韵';
      } else if (s.shape === 'rain' || s.shape === 'gravity') {
        this.field(s, tick, k, amount);
      } else if (s.shape === 'orbit') {
        frame.phase = k === 0 ? '环绕' : '续刃';
        if (k === 0) this.blades(s, amount);
      } else {
        const center = s.shape === 'nova' ? origin : target;
        const impact = tick + (s.delayTicks ?? 0);
        frame.phase = s.id === 'core_meteor' ? '坠落' : '蓄雷';
        frame.fx.push(cue(s.id, center, s.radius!, s.damageType, undefined, 0));
        this.frames[impact].phase = '爆发';
        this.area(impact, center, s.radius!, s, amount);
        this.frames[impact + 23].phase = '余韵';
      }
    }
  }

  private field(s: CoreDef, tick: number, k: number, amount: number) {
    const point = { x: k ? -2.55 : 2.55, z: -.95 };
    const field = { ...cue(s.id, point, s.radius!, s.damageType), fieldId: 'field-' + k };
    const end = tick + s.durationTicks!;
    for (let t = tick; t < end; t++) this.frames[t].world.activeEffects.push(field);
    if (s.shape === 'rain') {
      this.frames[tick].phase = k ? '双重雨幕' : '降雨';
      for (let t = tick + s.pulseTicks!; t <= end; t += s.pulseTicks!) {
        this.frames[t].fx.push({ ...field, kind: 'core_rain_pulse' });
        this.area(t, point, s.radius!, s, amount);
      }
      this.frames[210].phase = '降雨';
      return;
    }
    this.frames[tick].phase = '牵引';
    this.frames[tick].world.entities.forEach((e, i) => {
      const dx = e.x - point.x, dz = e.z - point.z, d = Math.hypot(dx, dz);
      if (d > s.radius!) return;
      for (let t = tick; t < end + 30; t++) {
        const shift = Math.min(d - (.65 + e.radius), (t - tick) * s.pullSpeed! / HZ);
        const scale = 1 - shift / d * (t <= end ? 1 : (1 - (t - end) / 30) ** 3);
        const target = this.frames[t].world.entities[i];
        target.x = point.x + dx * scale;
        target.z = point.z + dz * scale;
        target.moveReason = 'knockback';
      }
    });
    this.frames[end].phase = '坍缩';
    this.frames[end].fx.push({ ...field, kind: 'core_gravity_collapse', y: 0 });
    this.area(end, point, s.radius!, s, amount);
    this.frames[end + 20].phase = '余韵';
  }

  private blades(s: CoreDef, amount: number) {
    const radius = s.orbitRadius!, blade = s.radius!;
    const base = cue(s.id, origin, radius, s.damageType);
    const ready = party.map(() => 0);
    for (let t = 0; t < LENGTH; t++) {
      const world = this.frames[t].world;
      const yaw = t / HZ * TAU * s.rotationsPerSecond!;
      world.activeEffects.push({ ...base, fieldId: 'orbit', yaw, label: String(s.bladeCount), scale: blade });
      for (let j = 0; j < s.bladeCount!; j++) {
        const a = yaw + TAU * j / s.bladeCount!, x = radius * Math.cos(a), z = radius * Math.sin(a);
        world.entities.forEach((e, i) => {
          if (t < ready[i] || Math.hypot(e.x - x, e.z - z) > e.radius + blade) return;
          this.hit(t, i, s.damageType, amount);
          ready[i] = t + s.contactLockTicks!;
        });
      }
    }
  }

  private reactions() {
    const beats: [string, string, number, DamageType, number, number][] = [
      ['vaporize', '蒸发 ×1.5', 0, 'fire', 1.75, 156],
      ['melt', '融化 ×2', 2, 'fire', 1.85, 208],
      ['shatter', '碎冰', 1, 'physical', 3, 173],
      ['overload', '超载', 4, 'fire', 3.5, 184],
      ['superconduct', '超导 减防', 3, 'ice', 3.5, 99],
      ['electro_charged', '感电', 0, 'lightning', 5, 76],
      ['cataclysm_prism_annihilation', '棱镜湮灭', 2, 'arcane', 3.2, 351],
    ];
    beats.forEach(([kind, name, index, type, radius, amount], i) => {
      const tick = i * 38, frame = this.frames[tick], target = frame.world.entities[index];
      frame.phase = name;
      this.cast(tick, target, type);
      const burst = cue(kind, target, radius, type);
      if (kind === 'shatter') {
        for (let t = tick - 30; t < tick; t++) this.frames[t].world.entities[index].freezeTint = 1;
      }
      if (kind === 'electro_charged') {
        const targets = [party[1].assetId, party[4].assetId];
        for (let t = tick; t < tick + 38; t++) {
          const group = this.frames[t].world.entities;
          group[0].auras = ['water', 'lightning'];
          group[1].auras = group[4].auras = ['water'];
        }
        frame.fx.push({ ...burst, targetUids: targets });
        this.frames[tick + 24].fx.push({ ...burst, targetUids: targets });
        this.hit(tick + 24, 1, type, amount);
        this.hit(tick + 24, 4, type, amount);
      } else {
        frame.fx.push(burst);
      }
      this.hit(tick + (type === 'arcane' ? 9 : 0), index, type, amount, false, name);
    });
  }

  private loot() {
    const drops: RenderLootDropSnapshot[] = [];
    function add(kind: RenderLootDropSnapshot['kind'], rarity: RenderLootDropSnapshot['rarity'], x: number, z: number) {
      drops.push({ uid: 'drop-' + drops.length, kind, rarity, x, z, label: '', unextracted: false });
    }
    add('equipment', 'white', -4.95, 3.40);
    add('equipment', 'green', -3.65, 3.95);
    add('equipment', 'blue', -2.35, 4.30);
    add('module', null, -.95, 4.52);
    add('equipment', 'gold', .55, 4.65);
    add('equipment', 'rainbow', 2.05, 4.95);
    for (let i = 0; i < 12; i++) {
      const angle = i * TAU / 12, d = 1.55 + .65 * (i % 2);
      add(i % 3 === 0 ? 'gold' : i % 3 === 1 ? 'crystals' : 'xp', null, Math.cos(angle) * d, Math.sin(angle) * d);
    }
    for (const f of this.frames) f.world.lootDrops = drops;
    this.frames[0].phase = '装备光柱';
    this.frames[96].phase = '经验球与结晶';
    this.frames[192].phase = '撤离门开启';
  }
}

// The camera is locked. Preflight the real HUD glyphs and collision slots for each beat once
// per viewport, so projection, layout, formatting, and transform strings stay out of playback.
function layoutText(host: HTMLElement, renderer: V2Renderer, frames: Frame[]) {
  const probe = document.createElement('div');
  probe.style.opacity = '0';
  host.replaceChildren(probe);
  const manager = new FloatingTextManager(probe);
  const frame: FloatingFrame = {
    sessionId: 'showcase', tick: 0, heroUid: 'hero-4', rect: renderer.getPlayfieldRect(),
    project: (x, y, z) => renderer.projectWorldToCss(x, y, z), obstacles: [],
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
  };
  const pool = new Map<Element, { key: string; node: HTMLElement }>();
  for (let t = 0; t < LENGTH; t++) {
    const f = frames[t];
    f.labels.length = 0;
    frame.tick = t;
    frame.obstacles = [f.world.player, ...f.world.entities].map(e => {
      const p = renderer.projectWorldToCss(e.x, e.height * .85, e.z);
      return { x: p.x - 16, y: p.y - 14, width: 32, height: 28 };
    });
    for (const event of f.text) manager.emit(event, t);
    manager.update(frame);
    for (const child of probe.children) {
      const source = child as HTMLElement;
      if (source.style.visibility !== 'visible') continue;
      const key = source.textContent + '/' + source.dataset.kind + '/' + source.dataset.tier + '/' + source.dataset.element;
      let item = pool.get(source);
      if (item?.key !== key) {
        const node = source.cloneNode(true) as HTMLElement;
        node.style.visibility = 'hidden';
        host.append(node);
        pool.set(source, item = { node, key });
      }
      f.labels.push({ node: item.node, transform: source.style.transform, opacity: source.style.opacity });
    }
  }
  manager.dispose();
  probe.remove();
}

function mountOverlay(root: HTMLElement, title: string) {
  const heading = document.createElement('h1');
  const status = document.createElement('div');
  const labels = document.createElement('div');
  const time = document.createTextNode('');
  const phase = document.createTextNode('正在加载');
  const clock = document.createElement('span');
  const panel = 'position:absolute;left:calc(var(--ds-sal) + 16px);max-width:calc(100% - var(--ds-sal) - var(--ds-sar) - 32px);' +
    'background:rgb(12 10 15 / 88%);color:var(--ds-text-primary);box-shadow:0 2px 10px #0006;pointer-events:none;';
  heading.style.cssText = panel + 'top:calc(var(--ds-sat) + 16px);border-left:2px solid var(--ds-accent-bronze);' +
    'font:600 16px/24px var(--ds-font-sans);padding:6px 14px;margin:0';
  heading.textContent = document.title = title;
  status.style.cssText = panel + 'bottom:calc(var(--ds-sab) + 16px);display:flex;align-items:center;gap:10px;' +
    'padding:6px 14px;border-radius:18px;font-size:14px;line-height:21px';
  clock.style.cssText = 'color:var(--ds-bronze-400);font-size:13px;border-right:1px solid #c69c5866;padding-right:10px';
  clock.append(time);
  status.append(clock, phase);
  root.replaceChildren(labels, heading, status);
  let previous: Frame | undefined;
  return {
    labels,
    show(f: Frame) {
      if (previous?.clock !== f.clock) time.data = f.clock;
      if (previous?.phase !== f.phase) phase.data = f.phase;
      if (previous) for (let i = 0; i < previous.labels.length; i++)
        previous.labels[i].node.style.visibility = 'hidden';
      for (let i = 0; i < f.labels.length; i++) {
        const l = f.labels[i], style = l.node.style;
        style.transform = l.transform;
        style.opacity = l.opacity;
        style.visibility = 'visible';
      }
      previous = f;
    },
  };
}

export async function runVfxShowcase(canvas: HTMLCanvasElement, root: HTMLElement, id: string, fail: (error: unknown) => void) {
  window.__VFX_SHOWCASE_READY = false;
  const spell = CORE_SPELLS.find(s => s.id === id);
  const title = spell?.name ?? (id === 'reactions' ? '元素反应与灾变' : id === 'loot_and_xp' ? '装备光柱、宝石与经验球' : null);
  if (!title) throw new Error('未找到对应的技能演示');
  const overlay = mountOverlay(root, title);
  const timeline = new Timeline(id, spell);
  // Spawn actors in their settled poses. The reel always plays the full spell animation.
  // OS motion reduction still disables camera shake and keeps combat text in fixed slots.
  const settings: GameSettings = { masterVolume: 0, bgmVolume: 0, uiVolume: 0, ambientVolume: 0, sfxVolume: 0,
    muted: true, cameraShake: false, graphicsQuality: 'high', reducedMotion: true, damageNumbers: true, showFps: false };
  const renderer = new V2Renderer(canvas, { layout: createArenaLayout('crypt'), settings, onError: report });
  const resize = new ResizeObserver(layout);
  let request = 0, start = 0, tick = 0, disposed = false;
  let width = 0, height = 0;

  function dispose() {
    if (disposed) return;
    disposed = true;
    window.__VFX_SHOWCASE_READY = false;
    cancelAnimationFrame(request);
    resize.disconnect();
    window.removeEventListener('pagehide', dispose);
    canvas.removeEventListener('webglcontextlost', lost);
    renderer.dispose();
  }
  function report(error: unknown) {
    if (disposed) return;
    dispose();
    fail(error);
  }
  function lost() { report(new Error('战场画面已中断，请重新加载')); }
  function setViewport() {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    if (id === 'loot_and_xp') for (const f of timeline.frames) {
      f.world.portal.x = width < height ? 3.65 : 5.65;
      f.world.portal.z = width < height ? -3.5 : -1.6;
    }
    renderer.scene.resize(width, height);
    renderer.setPlayfieldRect({ x: 0, y: 0, width, height });
  }
  function layout() {
    if (disposed || !canvas.clientWidth || !canvas.clientHeight ||
        (width === canvas.clientWidth && height === canvas.clientHeight)) return;
    setViewport();
    layoutText(overlay.labels, renderer, timeline.frames);
    overlay.show(timeline.frames[tick % LENGTH]);
  }
  function emit(frame: Frame) {
    for (let i = 0; i < frame.fx.length; i++) renderer.emitVfx(frame.fx[i], tick);
    for (let i = 0; i < frame.text.length; i++) renderer.emitFloatingText(frame.text[i]);
  }
  // Three's compile pass cannot warm invisible batches, MRT state, or deferred driver work.
  // Submit real launch, contact and decay draws once before starting the recorded clock.
  async function warmTimeline() {
    const until = id === 'reactions' ? 247 : id === 'core_gravity' ? 114 : 44;
    for (tick = 0; tick <= until; tick++) {
      const frame = timeline.frames[tick];
      emit(frame);
      if (frame.fx.length || tick === 6 || tick === 19 || tick === 27 || tick === 34 || tick === until)
        renderer.render(frame.world, 1);
    }
    const gl = renderer.scene.renderer.getContext();
    if (!(gl instanceof WebGL2RenderingContext)) throw new Error('技能演示需要 WebGL2 支持');
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence) throw new Error('战场画面预热失败');
    gl.flush();
    try {
      while (!disposed) {
        const state = gl.clientWaitSync(fence, 0, 0);
        if (state === gl.WAIT_FAILED) throw new Error('战场画面预热失败');
        if (state !== gl.TIMEOUT_EXPIRED) break;
        await new Promise(requestAnimationFrame);
      }
    } finally { gl.deleteSync(fence); }
    if (disposed) return;
    tick = LENGTH;
    renderer.rewindPresentation(timeline.events, tick);
  }
  function draw(now: number) {
    if (disposed) return;
    try {
      const next = LENGTH + Math.floor((now - start) * HZ / 1000);
      if (next > tick) {
        while (tick < next) {
          tick++;
          if (tick % LENGTH === 0) renderer.rewindPresentation(timeline.events, tick);
          emit(timeline.frames[tick % LENGTH]);
        }
        const frame = timeline.frames[tick % LENGTH];
        frame.world.tick = tick;
        renderer.render(frame.world, 1);
        overlay.show(frame);
      }
      request = requestAnimationFrame(draw);
    } catch (error) { report(error); }
  }

  window.addEventListener('pagehide', dispose);
  canvas.addEventListener('webglcontextlost', lost);
  if (import.meta.hot) import.meta.hot.dispose(dispose);
  try {
    await renderer.prepare(['hero-4', ...party.map(e => e.assetId)]);
    if (disposed) return;
    const first = timeline.frames[0];
    setViewport();
    canvas.style.visibility = 'hidden';
    renderer.render({ ...first.world, activeEffects: [], projectiles: [], lootDrops: [] }, 1);
    renderer.applySettings({ ...settings, reducedMotion: false });
    layoutText(overlay.labels, renderer, timeline.frames);
    await warmTimeline();
    if (disposed) return;
    first.world.tick = tick;
    emit(first);
    renderer.render(first.world, 1);
    canvas.style.visibility = '';
    overlay.show(first);
    const { scene, renderer: gpu } = renderer.scene;
    const visible = party.every(e => {
      const batch = scene.getObjectByName('crowd/' + e.assetId);
      return batch?.visible && 'count' in batch && batch.count === 1;
    });
    if (!visible || !scene.getObjectByName('hero-4')?.visible || !gpu.info.render.calls || gpu.getContext().isContextLost())
      throw new Error('战场模型未能完整显示');
    // Wait for the first composited frame before starting the 4.8-second clock.
    resize.observe(canvas);
    request = requestAnimationFrame(() => {
      request = requestAnimationFrame(now => {
        if (disposed) return;
        start = now;
        window.__VFX_SHOWCASE_READY = true;
        request = requestAnimationFrame(draw);
      });
    });
  } catch (error) { report(error); }
}
