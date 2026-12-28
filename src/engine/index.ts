import type * as THREE from 'three';
import type {
  ArenaId, ArenaLayout, DeepReadonly, FloatingTextEvent, GameSettings,
  RenderVfxEvent, V2EnginePorts, WorldSnapshot,
} from '../types/game';
import { AssetLoader, type TextureLease } from './AssetLoader';
import { AudioManager } from './AudioManager';
import { CrowdRenderer } from './CrowdRenderer';
import { EnvironmentBuilder, SanctuaryStage, type AcidRainSchedule, type SanctuaryPreviewOptions } from './EnvironmentBuilder';
import {
  FrameGovernor, releaseContextBindings, SceneManager, TIER_PROFILES,
  type PlayfieldRect, type TierProfile,
} from './SceneManager';
import { VFX_TEXTURES, VfxManager } from './VfxManager';

export {
  AssetLoader, AudioManager, CrowdRenderer, EnvironmentBuilder, FrameGovernor,
  SanctuaryStage, SceneManager, TIER_PROFILES, VfxManager,
};
export { AssetLoadError } from './AssetLoader';
export type { SanctuaryPreviewOptions };
export { VFX_CAPS, VFX_TEXTURES } from './VfxManager';
export {
  calculatePlayfieldRect, PlayfieldProjection,
  type GroundCullBounds, type PerfTier, type PlayfieldRect, type SafeAreaInsets, type TierProfile,
} from './SceneManager';

export interface RendererOptions {
  /** Inject the raid's layout or its shared createArenaLayout factory at composition time. */
  layout: DeepReadonly<ArenaLayout> | ((arena: ArenaId) => DeepReadonly<ArenaLayout>);
  settings?: DeepReadonly<GameSettings>;
  acidRain?: AcidRainSchedule;
  onError?: (error: Error) => void;
  onFloatingText?: (event: FloatingTextEvent) => void;
}

const sounds: Record<string, string> = {
  core_ember: 'sfx_mage_fire', core_meteor: 'sfx_mage_fire', core_icelance: 'sfx_mage_ice',
  core_frostnova: 'sfx_mage_ice', crit: 'sfx_hit_crit', shield: 'sfx_shield_guard',
  boss_part_break: 'sfx_boss_break', poise_break: 'sfx_boss_break', blink: 'sfx_dash_whoosh',
  astral_colossus_fusion: 'sfx_summon_resident', leg_foundry: 'sfx_summon_resident',
  heal: 'sfx_priest_heal', impact: 'sfx_melee_contact',
  chest_open: 'sfx_chest_open', gold_collect: 'sfx_gold_collect', unit_death: 'sfx_unit_death',
};

// Commands, level-ups and pickups already have direct audio callbacks. Menu navigation
// and confirmed result panels are presented outside the engine's world frame stream.
function observeUiAudio(root: HTMLElement, audio: AudioManager) {
  let menu = false, result = false, panel = false;
  let toast: HTMLElement | null;
  const sync = () => {
    const views = root.querySelector('.ds-views');
    const inMenu = !!views?.querySelector('.ds-shell');
    const receipt = views?.querySelector('.ds-dialog-result');
    const modal = !!views?.querySelector('.ds-dialog-preferences') || !!root.querySelector('.ds-prompts [role=alertdialog]');
    if (inMenu && !menu) {
      audio.playBgm('bgm_main_menu');
      audio.setAmbientArena('sanctuary');
    }
    if (receipt && !result) {
      audio.stopBgm();
      audio.setAmbientArena(null);
      audio.playUi(receipt.getAttribute('aria-label') === '撤离成功' ? 'jingle_victory' : 'jingle_defeat');
    } else if (modal !== panel) audio.playUi(modal ? 'sfx_ui_panel_open' : 'sfx_ui_panel_close');
    menu = inMenu;
    result = !!receipt;
    panel = modal;
  };
  const observer = new MutationObserver(records => {
    if (records.some(r => r.target === root)) bind();
    else if (records.some(r => r.target !== toast)) sync();
    if (toast && !toast.hidden && records.some(r => r.target === toast))
      audio.playUi(toast.getAttribute('role') === 'alert' ? 'sfx_ui_error' : 'sfx_ui_notice');
  });
  function bind() {
    observer.disconnect();
    observer.observe(root, { childList: true });
    // Do not subscribe to per-frame HUD text and floating-number mutations.
    for (const target of root.querySelectorAll('.ds-views,.ds-prompts,.ds-toast'))
      observer.observe(target, { childList: true });
    toast = root.querySelector('.ds-toast');
    sync();
  }
  const click = (event: MouseEvent) => {
    const tab = event.target instanceof Element ? event.target.closest('nav button,[role=tab]') : null;
    if (tab && !tab.matches(':disabled,[aria-disabled=true],[aria-current=page]')) audio.playUi('sfx_ui_tab');
  };
  bind();
  root.addEventListener('click', click, true);
  return () => {
    observer.disconnect();
    root.removeEventListener('click', click, true);
  };
}

/** One renderer per canvas. No game loop or writable simulation state lives here. */
export class V2Renderer implements V2EnginePorts {
  readonly scene: SceneManager;
  readonly assets: AssetLoader;
  readonly audio: AudioManager;
  readonly crowd: CrowdRenderer;
  readonly env: EnvironmentBuilder;
  private readonly governor: FrameGovernor;
  private readonly disconnectUiAudio?: () => void;
  private readonly leases: TextureLease[] = [];
  private readonly textures = new Map<string, THREE.Texture>();
  private readonly deferred: RenderVfxEvent[] = [];
  private readonly rare = new Set<string>();
  private readonly shown = new Set<string>();
  private played = new WeakSet<RenderVfxEvent>();
  private readonly floating = new Set<string>();
  private settings?: DeepReadonly<GameSettings>;
  private loading?: Promise<void>;
  private readonly startupAssets = new Set<string>();
  private ready = false;
  private vfx?: VfxManager;
  private sanctuary?: SanctuaryStage;
  private sanctuaryActive = false;
  private sanctuaryStateKey = '';
  private sanctuaryDrawnOnce = false;
  private sanctuaryAccum = 0;
  private sanctuarySkipped = false;
  private lastSanctuaryVisible = false;
  private lastRenderWallMs = -1;
  private arena?: ArenaId;
  private session?: string;
  private previous?: WorldSnapshot;
  private interpolation = 0;
  private frameTime = -1;
  private paused = false;
  private disposed = false;
  private failed = false;
  private lastWarning?: string;
  private bossMusic = false;
  private warming?: Promise<unknown>;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly options: RendererOptions) {
    this.scene = new SceneManager(canvas);
    this.scene.renderer.info.autoReset = false;
    this.governor = new FrameGovernor(this.scene.mobile, options.settings?.graphicsQuality ?? 'high');
    this.assets = new AssetLoader(this.scene.mobile);
    this.audio = new AudioManager(this.assets);
    const ui = canvas.parentElement?.querySelector<HTMLElement>('#ui-root');
    if (ui) this.disconnectUiAudio = observeUiAudio(ui, this.audio);
    this.env = new EnvironmentBuilder(this.scene.scene, this.scene.mobile, options.acidRain);
    this.crowd = new CrowdRenderer(this.scene.scene, this.assets, this.report, this.warmup);
    canvas.addEventListener('webglcontextlost', this.onLost);
    canvas.addEventListener('webglcontextrestored', this.redraw);
    if (options.settings) this.applySettings(options.settings);
    else this.updateMotion();
  }

  private readonly report = (cause: unknown) => {
    if (this.disposed) return;
    const error = cause instanceof Error ? cause : new Error('战场资源加载失败，请重试');
    if (this.options.onError) this.options.onError(error);
    else console.error(error);
  };

  private readonly warmup = (node?: THREE.Object3D) => {
    if (this.disposed || this.scene.renderer.getContext().isContextLost()) return;
    // A despawn can dispose an actor on the very next frame. Scope shader compilation to
    // the newly added subtree instead of traversing the entire scene graph mid-combat.
    if (node) this.scene.renderer.compile(node, this.scene.camera, this.scene.scene);
    else this.scene.renderer.compile(this.scene.scene, this.scene.camera);
  };

  private applyPerfTier(profile: TierProfile) {
    this.scene.applyPerfTier(profile);
    this.env.applyPerfTier(profile);
    this.vfx?.applyPerfTier(profile);
    this.sanctuary?.applyPerfTier(profile);
  }

  /** Call before enabling play. Lazy initialization also accepts a first frame while assets load. */
  async prepare(assetIds: readonly string[] = ['hero-4']): Promise<void> {
    if (this.disposed) throw new Error('战场已关闭');
    // Mask loading can fail before the crowd has seen the selected party.
    if (!this.ready) for (const id of assetIds) this.startupAssets.add(id);
    this.loading ??= this.initialize().catch(error => {
      this.releaseEffects();
      this.failed = true;
      this.loading = undefined;
      this.report(error);
      throw error;
    });
    await this.loading;
    if (!this.disposed) await this.crowd.prepare(assetIds);
    this.startupAssets.clear();
  }

  private async initialize() {
    await this.assets.loadManifest();
    const results = await Promise.allSettled(VFX_TEXTURES.map(id => this.assets.acquireTexture(id)));
    const failure = results.find(r => r.status === 'rejected');
    if (failure || this.disposed) {
      for (const r of results) if (r.status === 'fulfilled') r.value.release();
      if (failure) throw failure.reason;
      return;
    }
    results.forEach((r, i) => {
      if (r.status !== 'fulfilled') return;
      this.leases.push(r.value);
      this.textures.set(VFX_TEXTURES[i], r.value.texture);
    });
    const scratch = { x: 0, y: 0, visible: false };
    this.vfx = new VfxManager(this.scene.scene, this.textures, this.scene.mobile,
      (x, y, z) => this.scene.projectWorldToCss(x, y, z, scratch), (s, d) => this.scene.addCameraShake(s, d));
    this.updateMotion();
    void this.audio.preloadCoreSfx();
    await this.vfx.loadMasks(this.assets);
    if (this.disposed) return;
    // At this point only permanent batches are attached, before the first arena.
    const { renderer, scene, camera } = this.scene;
    if (renderer.extensions.has('KHR_parallel_shader_compile')) {
      this.warming = renderer.compileAsync(scene, camera);
      try { await this.warming; } finally { this.warming = undefined; }
      if (this.disposed) return;
    } else renderer.compile(scene, camera);
    this.ready = true;
    this.failed = false;
    for (const e of this.deferred) {
      this.crowd.emit(e);
      this.vfx.emit(e);
    }
    this.deferred.length = 0;
  }

  async retry() {
    if (this.disposed) return;
    if (!this.ready && !this.loading) await this.assets.retryManifest();
    this.crowd.retry();
    const snapshot = this.previous;
    const ids = [...this.startupAssets];
    if (snapshot) ids.push(snapshot.player.assetId, ...snapshot.entities.map(e => e.assetId));
    await this.prepare(ids.length ? ids : undefined);
    this.redraw();
  }

  setSession(sessionId: string, layout?: RendererOptions['layout']) {
    if (this.session !== sessionId || layout) this.reset();
    this.session = sessionId;
    if (layout) this.layout = layout;
  }
  private layout?: RendererOptions['layout'];

  private reset() {
    this.previous = undefined;
    this.frameTime = -1;
    this.lastRenderWallMs = -1;
    this.governor.resetWarmup(30);
    this.arena = undefined;
    this.lastWarning = undefined;
    this.bossMusic = false;
    this.rare.clear();
    this.shown.clear();
    this.floating.clear();
    this.played = new WeakSet();
    this.deferred.length = 0;
    this.vfx?.reset();
    this.crowd.reset();
    this.env.dispose();
    this.audio.resetEffects();
  }

  private readonly onLost = () => {
    this.lastRenderWallMs = -1;
    this.sanctuaryDrawnOnce = false;
    this.crowd.releaseCachedBindings();
    this.vfx?.releaseWarningBindings();
    if (this.sanctuary) releaseContextBindings(this.sanctuary.scene);
  };
  private readonly redraw = () => {
    this.lastRenderWallMs = -1;
    this.governor.resetWarmup(30);
    this.env.markShadowDirty();
    this.sanctuary?.markDirty();
    this.sanctuaryDrawnOnce = false;
    if (this.previous && this.ready && !this.disposed && !this.paused && !this.sanctuaryActive) this.draw(this.previous, this.interpolation);
  };

  /**
   * Render the live 3D Dark Sanctum diorama stage while in Sanctuary UI.
   * Gates rendering to 0 GPU draws while obscured on non-deploy tabs/modals/mobile,
   * and paces visible frames to the FrameGovernor's Sanctuary cadence.
   */
  renderSanctuaryPreview(opts: SanctuaryPreviewOptions): void {
    if (this.disposed) return;
    if (!this.sanctuaryActive) {
      this.sanctuaryActive = true;
      this.lastSanctuaryVisible = false;
      this.governor.resetWarmup(20);
    }
    // The canvas is shared with combat. A skipped draw alone leaves its last image
    // visible through column gutters. Keep its CSS size for the resize observer.
    if (opts.visible === false) {
      if (this.canvas.style.visibility !== 'hidden') this.canvas.style.visibility = 'hidden';
      this.lastSanctuaryVisible = false;
      this.lastRenderWallMs = -1;
      this.sanctuarySkipped = false;
      this.sanctuaryAccum = 0;
      return;
    }
    if (this.paused || this.scene.renderer.getContext().isContextLost()) return;
    if (!this.ready) {
      if (!this.loading && !this.failed) {
        const ids = opts.petAssetId ? ['hero-4', opts.petAssetId] : ['hero-4'];
        void this.prepare(ids).catch(() => { /* Asset errors are reported once by the owning loader. */ });
      }
      return;
    }
    if (!this.sanctuary) {
      this.sanctuary = new SanctuaryStage(this.assets, this.textures, this.scene.mobile);
      const reducedMotion = !!this.settings?.reducedMotion;
      this.sanctuary.setReducedMotion(reducedMotion);
      this.sanctuary.applyPerfTier(this.governor.profile);
    }
    const { width, height } = this.scene.getCanvasSize();
    const stateKey = opts.arena + '|' + (opts.starterElement ?? '') + '|' + (opts.petAssetId ?? '') + '|' + width + 'x' + height;
    const reducedMotion = !!this.settings?.reducedMotion;
    const stageDirty = this.sanctuary.consumeNeedsRender();
    if (reducedMotion && this.lastSanctuaryVisible && this.sanctuaryDrawnOnce && !stageDirty
        && this.sanctuaryStateKey === stateKey && !this.sanctuary.retryDue()) {
      this.lastRenderWallMs = -1;
      return;
    }

    if (!this.lastSanctuaryVisible) {
      this.lastSanctuaryVisible = true;
      this.lastRenderWallMs = -1;
      this.sanctuarySkipped = false;
      this.sanctuaryDrawnOnce = false;
      this.sanctuaryAccum = 0;
    }
    const maxFps = reducedMotion
      ? Math.min(15, this.governor.profile.sanctuaryMaxFps)
      : this.governor.profile.sanctuaryMaxFps;
    this.sanctuaryAccum += Math.max(0, Number.isFinite(opts.dt) ? opts.dt : 0);
    if (maxFps < 60 && !stageDirty && this.sanctuaryDrawnOnce && this.sanctuaryStateKey === stateKey
        && this.sanctuaryAccum < 1 / maxFps - 0.002) {
      this.sanctuarySkipped = true;
      return;
    }
    const wallNow = performance.now();
    if (!this.sanctuarySkipped && this.lastRenderWallMs >= 0) {
      const nextProfile = this.governor.sample(wallNow - this.lastRenderWallMs);
      if (nextProfile) this.applyPerfTier(nextProfile);
    }
    this.lastRenderWallMs = wallNow;
    this.sanctuarySkipped = false;

    const stepDt = Math.min(0.1, this.sanctuaryAccum);
    this.sanctuaryAccum = 0;
    this.sanctuary.update({ ...opts, dt: stepDt }, width, height);
    this.scene.renderer.info.reset();
    this.scene.renderCustomStage(this.sanctuary.scene, this.sanctuary.camera, undefined, this.sanctuary.consumeShadowDirty());
    if (this.canvas.style.visibility === 'hidden') this.canvas.style.visibility = '';
    this.sanctuaryStateKey = stateKey;
    this.sanctuaryDrawnOnce = true;
  }

  render(world: WorldSnapshot, interpolation: number) {
    if (this.disposed || this.paused) return;
    if (this.sanctuaryActive) {
      this.sanctuaryActive = false;
      this.canvas.style.visibility = '';
      this.lastRenderWallMs = -1;
      this.governor.resetWarmup(30);
    }
    if (this.previous && (world.arena !== this.previous.arena || world.tick < this.previous.tick)) this.reset();
    this.previous = world;
    this.interpolation = Math.max(0, Math.min(1, interpolation));
    if (!this.ready) {
      if (!this.loading && !this.failed) {
        void this.prepare([world.player.assetId, ...world.entities.map(e => e.assetId)])
          .then(this.redraw).catch(() => { /* Asset errors are reported once by the owning loader. */ });
      }
      return;
    }
    this.draw(world, this.interpolation);
  }

  private draw(world: WorldSnapshot, interpolation: number) {
    const { renderer, camera } = this.scene;
    if (!this.vfx || renderer.getContext().isContextLost()) return;
    if (!this.paused) {
      const wallNow = performance.now();
      if (this.lastRenderWallMs >= 0) {
        const nextProfile = this.governor.sample(wallNow - this.lastRenderWallMs);
        if (nextProfile) this.applyPerfTier(nextProfile);
      }
      this.lastRenderWallMs = wallNow;
    }
    const changed = this.arena !== world.arena;
    if (changed) {
      const provider = this.layout ?? this.options.layout;
      const layout = typeof provider === 'function' ? provider(world.arena) : provider;
      if (layout.id !== world.arena) throw new Error('战场与地图布局不一致，请重新进入');
      this.env.build(layout, this.textures, this.warmup);
      this.arena = world.arena;
      this.governor.resetWarmup(30);
      this.updateMotion();
    }
    if (!this.paused) this.soundscape(world, changed);
    // Simulated time includes the sub-tick remainder. Resizes and paused redraws consume no time.
    const now = (world.tick + interpolation) / 60;
    const dt = this.paused || this.frameTime < 0 ? 0 : Math.min(.05, Math.max(0, now - this.frameTime));
    this.frameTime = now;
    const cullBounds = this.scene.getGroundCullBounds(world.player);
    this.crowd.render(world, interpolation, dt, this.vfx, cullBounds);
    const foot = this.crowd.getPlayerFootPosition() ?? world.player;
    this.scene.setCameraTarget(foot);
    renderer.info.reset();
    const height = this.scene.getPlayfieldHeight();
    this.vfx.render(world, interpolation, height * renderer.getPixelRatio(), dt, renderer);
    const bounds = this.scene.getGroundCullBounds(foot, 1.6, 2.5, 1);
    this.env.render(world, this.vfx.heatWaves, foot, bounds, height, interpolation, camera.position.y);
    this.scene.render(this.drawWarnings, this.env.consumeShadowDirty());
  }

  private readonly drawWarnings = () => {
    this.vfx!.renderWarnings(this.scene.renderer, this.scene.camera, this.previous!.telegraphs);
  };

  /** Replay the same presentation cues without destroying the warmed scene or rewinding actor clocks. */
  rewindPresentation(events: readonly RenderVfxEvent[], startTick: number) {
    for (let i = 0; i < events.length; i++) this.played.delete(events[i]);
    this.floating.clear();
    this.vfx?.reset(startTick);
  }

  private soundscape(world: WorldSnapshot, changed: boolean) {
    const boss = !!world.bossHud;
    if (changed || this.bossMusic !== boss) {
      this.bossMusic = boss;
      this.audio.playBgm(boss ? 'bgm_battle_boss' : world.arena === 'marsh' ? 'bgm_battle_wild' : 'bgm_battle_dungeon');
    }
    const windup = world.bossHud?.windup;
    const warning = windup ? world.bossHud!.uid + '/' + windup.startTick : undefined;
    if (warning && warning !== this.lastWarning) this.audio.playSfx('sfx_boss_roar_alert');
    this.lastWarning = warning;
    this.shown.clear();
    for (const drop of world.lootDrops) {
      if (drop.rarity !== 'gold' && drop.rarity !== 'rainbow' && drop.rarity !== 'blue') continue;
      if (!this.rare.has(drop.uid)) this.audio.playSfx('sfx_equip_drop_rare');
      this.shown.add(drop.uid);
    }
    this.rare.clear();
    for (const uid of this.shown) this.rare.add(uid);
  }

  emitVfx(event: RenderVfxEvent, startTick = -1) {
    // Weather is reconstructed from the absolute ambient window in EnvironmentBuilder.
    if (this.disposed || this.paused || event.kind === 'acid_rain_pulse' || this.played.has(event)) return;
    this.played.add(event);
    if (this.ready) {
      this.crowd.emit(event);
      this.vfx?.emit(event, startTick);
    }
    else if (this.deferred.length < 256) this.deferred.push(event);
    if (sounds[event.kind]) this.audio.playSfx(sounds[event.kind]);
  }

  emitFloatingText(event: FloatingTextEvent) {
    if (this.disposed || this.paused || this.floating.has(event.id)) return;
    if (event.kind === 'heal' && event.amount <= 0) return;
    if (this.floating.size >= 512) this.floating.delete(this.floating.values().next().value!);
    this.floating.add(event.id);
    this.crowd.hit(event);
    this.vfx?.contact(event);
    if (event.kind === 'damage' && event.isKill) this.audio.playSfx('sfx_unit_death');
    if (event.kind === 'triune') this.audio.playSfx('sfx_ult_scroll');
    if (this.settings?.damageNumbers === false && event.tier > 0) return;
    this.options.onFloatingText?.(event);
  }

  private readonly updateMotion = () => {
    const reducedMotion = !!this.settings?.reducedMotion;
    this.crowd.setReducedMotion(reducedMotion);
    const visual: GameSettings = {
      graphicsQuality: 'high', cameraShake: true, damageNumbers: true, showFps: false,
      masterVolume: 1, bgmVolume: 1, ambientVolume: 1, sfxVolume: 1, uiVolume: 1, muted: false,
      ...this.settings, reducedMotion,
    };
    const profile = this.governor.setCeiling(visual.graphicsQuality, this.scene.mobile);
    this.scene.applySettings(visual);
    this.env.applySettings(visual);
    this.vfx?.applySettings(visual);
    this.sanctuary?.setReducedMotion(reducedMotion);
    this.applyPerfTier(profile);
  };

  applySettings(settings: DeepReadonly<GameSettings>) {
    this.settings = settings;
    this.audio.applySettings(settings);
    this.updateMotion();
  }
  setPaused(paused: boolean) {
    if (this.disposed || paused === this.paused) return;
    this.paused = paused;
    this.lastRenderWallMs = -1;
    if (paused) this.deferred.length = 0;
    this.audio.setPaused(paused);
  }
  setPlayfieldRect(rect: PlayfieldRect) { this.scene.setPlayfieldRect(rect); this.redraw(); }
  projectWorldToCss(x: number, y: number, z: number) { return this.scene.projectWorldToCss(x, y, z); }
  unprojectCssToGround(x: number, y: number) { return this.scene.unprojectCssToGround(x, y); }
  getPlayfieldRect() { return this.scene.getPlayfieldRect(); }
  getSafeInscribedRadius() { return this.scene.getSafeInscribedRadius(); }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.style.visibility = '';
    this.canvas.removeEventListener('webglcontextlost', this.onLost);
    this.canvas.removeEventListener('webglcontextrestored', this.redraw);
    this.previous = undefined;
    this.deferred.length = 0;
    this.startupAssets.clear();
    this.disconnectUiAudio?.();
    this.audio.dispose();
    if (this.warming) {
      void this.warming.then(() => this.releaseGraphics(), () => this.releaseGraphics());
    } else this.releaseGraphics();
  }

  private releaseEffects() {
    this.vfx?.dispose();
    this.vfx = undefined;
    for (const lease of this.leases) lease.release();
    this.leases.length = 0;
    this.textures.clear();
  }

  private releaseGraphics() {
    this.sanctuary?.dispose();
    this.sanctuary = undefined;
    this.sanctuaryActive = false;
    this.crowd.dispose();
    this.env.dispose();
    this.releaseEffects();
    this.assets.dispose();
    this.scene.dispose();
  }
}

export function createEngineServices(canvas: HTMLCanvasElement, options: RendererOptions) {
  return new V2Renderer(canvas, options);
}
