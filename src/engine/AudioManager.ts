import type { ArenaId, DeepReadonly, GameSettings } from '../types/game';
import type { AssetLoader, AudioFormat } from './AssetLoader';

const PCM_LIMIT = 24 * 1024 * 1024;
const MUSIC_CACHE_SIZE = 4;
const VOICES = 16;
const CROSSFADE = 0.6;
const FOCUS_FADE = 0.15;
const PAUSE_FADE_OUT = 0.12;
const PAUSE_FADE_IN = 0.18;
const MIN_THROTTLE_MS = 80;
const codecs: Record<AudioFormat, string> = {
  ogg: 'audio/ogg; codecs="vorbis"',
  m4a: 'audio/mp4; codecs="mp4a.40.2"',
};
const CORE_SFX_PRELOAD = [
  'sfx_mage_fire', 'sfx_mage_ice', 'sfx_melee_contact', 'sfx_hit_crit', 'sfx_dash_whoosh',
  'sfx_unit_death', 'sfx_gold_collect', 'sfx_ui_click', 'sfx_ui_tab', 'sfx_boss_roar_alert',
] as const;

type Bus = 'bgm' | 'ambient' | 'sfx' | 'ui';
type Reserved = 'boss' | 'rare';
export type AmbientZone = ArenaId | 'sanctuary';
export type AudioCue =
  | 'xp_pickup' | 'gold_pickup' | 'shard_pickup' | 'crystal_pickup' | 'module_pickup'
  | 'cast_fire' | 'cast_ice' | 'cast_water' | 'cast_lightning' | 'cast_orbit' | 'cast_gravity' | 'cast_summon'
  | 'reaction_vaporize' | 'reaction_melt' | 'reaction_melt_shatter' | 'reaction_freeze'
  | 'reaction_shatter' | 'reaction_overload' | 'reaction_superconduct' | 'reaction_electro' | 'reaction_electro_charged'
  | 'boss_spawn_boss_golem' | 'boss_spawn_boss_hydra' | 'boss_spawn_boss_omega' | 'boss_spawn_boss_dragon'
  | 'boss_defeat' | 'multikill_burst'
  | 'portal_open' | 'portal_tick'
  | 'player_hurt' | 'low_hp_pulse'
  | 'blink_ready' | 'blink_reject'
  | 'drop_gold' | 'drop_rainbow'
  | (string & {});

export interface CueOptions {
  pan?: number;
  intensity?: number;
}

export type SfxOptions = {
  bus?: Exclude<Bus, 'bgm'>;
  volume?: number;
  reserved?: Reserved;
  playbackRate?: number;
  jitter?: number;
  pan?: number;
  filterHz?: number;
  filterType?: 'lowpass' | 'highpass' | 'bandpass';
  duckBgm?: number;
  duckDuration?: number;
  throttleKey?: string;
  throttleMs?: number;
  priority?: 0 | 1 | 2;
};

type Pcm = { buffer: AudioBuffer; bytes: number; active: number };
type Mixer = Record<Bus | 'master' | 'focus' | 'bgmDuck' | 'bgmPause', GainNode> & { context: AudioContext };
interface Track {
  id: string;
  url: string;
  media: HTMLAudioElement;
  source: MediaElementAudioSourceNode;
  gain: GainNode;
  formats: AudioFormat[];
}
interface Voice {
  reserved?: Reserved;
  priority: 0 | 1 | 2;
  startedAt: number;
  stop(fade?: boolean): void;
}
interface AmbientBed {
  zone: AmbientZone;
  gain: GainNode;
  stop(): void;
}

function level(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : min;
}

function ramp(node: GainNode, target: number, duration: number): void {
  const now = node.context.currentTime;
  const gain = node.gain;
  const start = gain.value;
  gain.cancelScheduledValues(now);
  gain.setValueAtTime(start, now);
  gain.linearRampToValueAtTime(target, now + duration);
}

function closeContext(context: AudioContext): void {
  if (context.state !== 'closed') void context.close().catch(() => {});
}

function createMixer(): Mixer | undefined {
  const Context = globalThis.AudioContext ??
    (globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Context) return;
  const context = new Context();
  try {
    const master = context.createGain();
    const focus = context.createGain();
    const bgmDuck = context.createGain();
    const bgmPause = context.createGain();
    const bgm = context.createGain();
    focus.gain.value = 0;
    bgmDuck.gain.value = 1;
    bgmPause.gain.value = 1;
    focus.connect(context.destination);
    master.connect(focus);
    bgm.connect(bgmDuck);
    bgmDuck.connect(bgmPause);
    bgmPause.connect(master);
    const bus = () => {
      const gain = context.createGain();
      gain.connect(master);
      return gain;
    };
    return { context, focus, master, bgm, bgmDuck, bgmPause, ambient: bus(), sfx: bus(), ui: bus() };
  } catch (error) {
    closeContext(context);
    throw error;
  }
}

/** Generate a tiny reusable 2-second stereo pink noise buffer (zero external assets). */
function createPinkNoiseBuffer(context: AudioContext): AudioBuffer {
  const length = Math.max(1, Math.floor(context.sampleRate * 2));
  const buffer = context.createBuffer(2, length, context.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const out = buffer.getChannelData(ch);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    let seed = ch === 0 ? 0x2f6e2b1 : 0x6d2b79f5;
    for (let i = 0; i < length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const white = (seed / 0xffffffff) * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.06;
      b6 = white * 0.115926;
    }
    // Crossfade last 64 samples into first 64 for seamless looping.
    const fade = Math.min(64, length >> 2);
    for (let i = 0; i < fade; i++) {
      const k = i / fade;
      out[length - fade + i] = out[length - fade + i] * (1 - k) + out[i] * k;
    }
  }
  return buffer;
}

function buildAmbientBed(mixer: Mixer, noiseBuffer: AudioBuffer, zone: AmbientZone): AmbientBed {
  const ctx = mixer.context;
  const bedGain = ctx.createGain();
  bedGain.gain.value = 0;
  bedGain.connect(mixer.ambient);

  const nodes: AudioNode[] = [bedGain];
  const stoppables: { stop(): void }[] = [];

  const noise = ctx.createBufferSource();
  noise.buffer = noiseBuffer;
  noise.loop = true;
  const noiseGain = ctx.createGain();
  const lfo = ctx.createOscillator();
  const lfoGain = ctx.createGain();

  const addDrone = (freq: number, type: OscillatorType, volume: number) => {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    g.gain.value = volume;
    osc.connect(g);
    g.connect(bedGain);
    osc.start();
    nodes.push(osc, g);
    stoppables.push(osc);
  };

  if (zone === 'marsh') {
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 900;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 2800;
    noiseGain.gain.value = 0.085;
    lfo.frequency.value = 0.14;
    lfoGain.gain.value = 0.024;
    lfo.connect(lfoGain);
    lfoGain.connect(noiseGain.gain);
    noise.connect(hp);
    hp.connect(lp);
    lp.connect(noiseGain);
    noiseGain.connect(bedGain);
    nodes.push(noise, hp, lp, noiseGain, lfo, lfoGain);
    addDrone(65.4, 'sine', 0.02);
  } else {
    const filter = ctx.createBiquadFilter();
    if (zone === 'sanctuary') {
      filter.type = 'bandpass';
      filter.frequency.value = 320;
      filter.Q.value = 1.8;
      noiseGain.gain.value = 0.11;
      lfo.frequency.value = 0.10;
      lfoGain.gain.value = 65;
      addDrone(55, 'sine', 0.04);
      addDrone(82.4, 'sine', 0.024);
    } else if (zone === 'crypt') {
      filter.type = 'bandpass';
      filter.frequency.value = 260;
      filter.Q.value = 3.2;
      noiseGain.gain.value = 0.13;
      lfo.frequency.value = 0.09;
      lfoGain.gain.value = 55;
      addDrone(46, 'sine', 0.045);
    } else if (zone === 'foundry') {
      filter.type = 'lowpass';
      filter.frequency.value = 180;
      filter.Q.value = 1.4;
      noiseGain.gain.value = 0.20;
      lfo.frequency.value = 0.16;
      lfoGain.gain.value = 38;
      addDrone(62, 'triangle', 0.042);
    } else {
      // citadel
      filter.type = 'bandpass';
      filter.frequency.value = 520;
      filter.Q.value = 6.0;
      noiseGain.gain.value = 0.10;
      lfo.frequency.value = 0.11;
      lfoGain.gain.value = 85;
      addDrone(73.4, 'sine', 0.032);
      addDrone(116.5, 'sine', 0.022);
    }
    lfo.connect(lfoGain);
    lfoGain.connect(filter.frequency);
    noise.connect(filter);
    filter.connect(noiseGain);
    noiseGain.connect(bedGain);
    nodes.push(noise, filter, noiseGain, lfo, lfoGain);
  }

  lfo.type = 'sine';
  noise.start();
  lfo.start();
  stoppables.push(noise, lfo);

  let stopped = false;
  return {
    zone,
    gain: bedGain,
    stop() {
      if (stopped) return;
      stopped = true;
      for (const s of stoppables) {
        try { s.stop(); } catch { /* Already stopped. */ }
      }
      for (const n of nodes) {
        try { n.disconnect(); } catch { /* Already disconnected. */ }
      }
    },
  };
}

function defaultPriority(id: string): 0 | 1 | 2 {
  if (id === 'sfx_hit_crit' || id === 'sfx_boss_break' || id === 'sfx_ult_scroll') return 2;
  if (id.startsWith('sfx_mage_') || id === 'sfx_summon_resident' || id === 'sfx_dash_whoosh' || id === 'sfx_shield_guard') return 1;
  return 0;
}

export class AudioManager {
  private mixer?: Mixer;
  private noiseBuffer?: AudioBuffer;
  private settings?: DeepReadonly<GameSettings>;
  private formats: AudioFormat[] = [];
  private readonly subscriptions = new AbortController();
  private effectGeneration = 0;
  private readonly pcm = new Map<string, Pcm>();
  private pcmBytes = 0;
  private readonly pending = new Map<string, Promise<Pcm | undefined>>();
  private readonly voices = new Set<Voice>();
  private readonly lastPlayed = new Map<string, number>();
  private readonly failed = new Set<string>();
  private readonly music = new Map<string, Promise<Blob>>();
  private requested?: string;
  private current?: Track;
  private loading?: { id: string };
  private opening?: Promise<void>;
  private fading?: Track;
  private releaseTimer?: number;
  private suspendTimer?: number;
  private pauseTimer?: number;
  private ambientZone: AmbientZone | null = null;
  private ambientBed?: AmbientBed;
  private ambientFading?: AmbientBed;
  private ambientTimer?: number;
  private xpStreak = 0;
  private lastXpAt = -Infinity;
  private preloaded = false;
  private paused = false;
  private background = false;
  private disposed = false;
  private transition = 0;
  private diagnostic?: string;

  constructor(private readonly assets: AssetLoader) {
    if (typeof window === 'undefined') return;
    const options = { signal: this.subscriptions.signal, capture: true };
    for (const name of ['pointerdown', 'pointerup', 'keydown', 'touchend']) {
      window.addEventListener(name, this.gesture, options);
    }
    // Capturing descendant blur would suspend the mixer whenever a focused
    // menu button is removed, including the transition into combat.
    const lifecycle = { signal: this.subscriptions.signal };
    window.addEventListener('blur', this.blur, lifecycle);
    window.addEventListener('focus', this.visibilityChanged, lifecycle);
    document.addEventListener('visibilitychange', this.visibilityChanged, options);
    this.background = !this.foreground();
  }

  get lastError(): string | undefined { return this.diagnostic; }

  private readonly gesture = (event: Event) => {
    if (event.isTrusted && !(event instanceof KeyboardEvent && event.repeat)) void this.unlock();
  };

  private foreground(): boolean {
    return typeof document === 'undefined' || (!document.hidden && document.hasFocus());
  }

  private get audible(): boolean {
    return !this.disposed && !this.background;
  }

  async unlock(): Promise<void> {
    if (this.disposed || !this.foreground()) return;
    this.background = false;
    this.failed.clear();
    try {
      if (!this.mixer) {
        const probe = new Audio();
        this.formats = (['ogg', 'm4a'] as const).filter(format => !!probe.canPlayType(codecs[format]));
        if (!this.formats.length) {
          this.diagnostic = '当前设备不支持游戏音频。';
          return;
        }
        this.mixer = createMixer();
        if (!this.mixer) return;
        this.updateGains();
        await this.resume();
        this.preloadCoreSfx();
      } else if (this.mixer.context.state !== 'running' || this.suspendTimer !== undefined) {
        await this.resume();
      } else {
        this.resumeMusic();
        this.syncAmbient();
      }
    } catch {
      this.diagnostic = '声音暂不可用，下次操作时重试。';
    }
  }

  preloadCoreSfx(): void {
    const { mixer } = this;
    if (!mixer || this.preloaded || this.disposed || !this.formats.length) return;
    this.preloaded = true;
    const signal = this.subscriptions.signal;
    void (async () => {
      for (const id of CORE_SFX_PRELOAD) {
        if (signal.aborted || this.disposed || this.mixer !== mixer) return;
        if (this.pcm.has(id) || this.failed.has(id)) continue;
        try {
          await this.buffer(mixer, id);
        } catch { /* Ignore background warm-up errors; playback retries on demand. */ }
      }
    })();
  }

  applySettings(settings: DeepReadonly<GameSettings>): void {
    this.settings = settings;
    this.updateGains();
  }

  private updateGains(): void {
    const { mixer, settings } = this;
    if (!mixer || !settings) return;
    mixer.master.gain.value = settings.muted ? 0 : level(settings.masterVolume);
    mixer.bgm.gain.value = level(settings.bgmVolume);
    mixer.ambient.gain.value = level(settings.ambientVolume);
    mixer.sfx.gain.value = level(settings.sfxVolume);
    mixer.ui.gain.value = level(settings.uiVolume);
  }

  private duckBgm(target: number, holdSeconds = 0.35): void {
    const { mixer } = this;
    if (!mixer || mixer.context.state !== 'running') return;
    const clamped = clamp(target, 0.2, 1);
    const now = mixer.context.currentTime;
    const gain = mixer.bgmDuck.gain;
    const start = gain.value;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(start, now);
    gain.linearRampToValueAtTime(Math.min(start, clamped), now + 0.04);
    gain.setValueAtTime(Math.min(start, clamped), now + 0.04 + Math.max(0.08, holdSeconds));
    gain.linearRampToValueAtTime(1, now + 0.04 + Math.max(0.08, holdSeconds) + 0.38);
  }

  private readonly blur = () => {
    this.background = true;
    this.suspend();
  };

  private readonly visibilityChanged = () => {
    this.background = !this.foreground();
    if (!this.audible) this.suspend();
    else void this.resume();
  };

  private clearPauseTimer(): void {
    if (this.pauseTimer !== undefined) {
      window.clearTimeout(this.pauseTimer);
      this.pauseTimer = undefined;
    }
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    this.clearPauseTimer();
    if (!this.audible) return;
    // Level choices and settlement still need the UI bus. Only blur/hidden
    // suspend the whole mixer, including UI, after the focus fade.
    if (paused) {
      this.cancelLoading();
      this.resetEffects();
      this.finishFade();
      const { mixer } = this;
      if (mixer && mixer.context.state === 'running' && (this.current || this.ambientBed)) {
        ramp(mixer.bgmPause, 0, PAUSE_FADE_OUT);
        if (this.ambientBed) ramp(this.ambientBed.gain, 0, PAUSE_FADE_OUT);
        this.pauseTimer = window.setTimeout(() => {
          this.pauseTimer = undefined;
          if (!this.paused || this.disposed) return;
          this.current?.media.pause();
          this.stopAmbientBeds();
        }, PAUSE_FADE_OUT * 1000);
      } else {
        this.current?.media.pause();
        this.stopAmbientBeds();
      }
    } else if (this.foreground()) {
      void this.resume();
    }
  }

  private suspend(): void {
    const { mixer } = this;
    if (!mixer || this.disposed || this.suspendTimer !== undefined) return;
    this.transition++;
    this.clearPauseTimer();
    this.cancelLoading();
    this.clearPendingEffects();
    ramp(mixer.focus, 0, FOCUS_FADE);
    this.suspendTimer = window.setTimeout(() => {
      this.suspendTimer = undefined;
      if (this.audible || this.disposed) return;
      // Device time can lag the wall timer by a render quantum.
      mixer.focus.gain.cancelScheduledValues(mixer.context.currentTime);
      mixer.focus.gain.setValueAtTime(0, mixer.context.currentTime);
      this.stopEffects();
      this.stopAmbientBeds();
      this.current?.media.pause();
      this.finishFade();
      if (mixer.context.state === 'running') {
        void mixer.context.suspend().catch(() => { this.diagnostic = '音频设备暂停失败。'; });
      }
    }, FOCUS_FADE * 1000);
  }

  private async resume(): Promise<void> {
    const { mixer } = this;
    if (!mixer || !this.audible || !this.foreground()) return;
    const token = ++this.transition;
    this.clearPauseTimer();
    if (this.suspendTimer !== undefined) {
      window.clearTimeout(this.suspendTimer);
      this.suspendTimer = undefined;
      this.stopEffects();
      if (this.paused) {
        this.current?.media.pause();
        this.stopAmbientBeds();
        this.finishFade();
      }
    }
    try {
      if (mixer.context.state !== 'running') {
        mixer.focus.gain.cancelScheduledValues(mixer.context.currentTime);
        mixer.focus.gain.setValueAtTime(0, mixer.context.currentTime);
        await mixer.context.resume();
      }
      if (token !== this.transition || !this.audible || !this.foreground()) return;
      ramp(mixer.focus, 1, FOCUS_FADE);
      if (!this.paused) {
        ramp(mixer.bgmPause, 1, PAUSE_FADE_IN);
        this.resumeMusic();
        this.syncAmbient();
      }
    } catch {
      this.diagnostic = '声音恢复失败，下次操作时重试。';
    }
  }

  private resumeMusic(): void {
    if (this.paused || !this.audible || !this.requested || this.loading) return;
    const track = this.current;
    if (track?.id !== this.requested) this.playBgm(this.requested);
    else if (track.media.paused) {
      void track.media.play().catch(() => {
        if (this.current === track && this.audible && !this.paused) this.diagnostic = '音乐恢复失败，下次操作时重试。';
      });
    }
  }

  setAmbientArena(zone: AmbientZone | null): void {
    if (this.disposed) return;
    this.ambientZone = zone;
    this.syncAmbient();
  }

  private stopAmbientBeds(): void {
    if (this.ambientTimer !== undefined) {
      window.clearTimeout(this.ambientTimer);
      this.ambientTimer = undefined;
    }
    this.ambientFading?.stop();
    this.ambientFading = undefined;
    this.ambientBed?.stop();
    this.ambientBed = undefined;
  }

  private finishAmbientFade(): void {
    if (this.ambientTimer !== undefined) {
      window.clearTimeout(this.ambientTimer);
      this.ambientTimer = undefined;
    }
    this.ambientFading?.stop();
    this.ambientFading = undefined;
  }

  private syncAmbient(): void {
    const { mixer } = this;
    if (!mixer || !this.audible || this.paused || mixer.context.state !== 'running') return;
    const zone = this.ambientZone;
    if (!zone) {
      if (this.ambientBed) {
        this.finishAmbientFade();
        this.ambientFading = this.ambientBed;
        this.ambientBed = undefined;
        ramp(this.ambientFading.gain, 0, CROSSFADE);
        this.ambientTimer = window.setTimeout(() => this.finishAmbientFade(), CROSSFADE * 1000);
      }
      return;
    }
    if (this.ambientBed?.zone === zone) {
      ramp(this.ambientBed.gain, 1, PAUSE_FADE_IN);
      return;
    }
    this.finishAmbientFade();
    if (!this.noiseBuffer) this.noiseBuffer = createPinkNoiseBuffer(mixer.context);
    const next = buildAmbientBed(mixer, this.noiseBuffer, zone);
    this.ambientFading = this.ambientBed;
    this.ambientBed = next;
    ramp(next.gain, 1, CROSSFADE);
    if (this.ambientFading) {
      ramp(this.ambientFading.gain, 0, CROSSFADE);
      this.ambientTimer = window.setTimeout(() => this.finishAmbientFade(), CROSSFADE * 1000);
    }
  }

  private recordFailure(id: string): void {
    this.failed.add(id);
    this.diagnostic = '声音格式不可用，下次操作时重试。';
  }

  private musicFailed(id: string): void {
    this.recordFailure(id);
    // Never play the previous scene's score after both replacement codecs fail.
    this.finishFade();
    if (this.current) this.disconnect(this.current);
    this.current = undefined;
  }

  // Only evict inactive buffers. A voice retains its decoded sample until it finishes.
  private async decode(mixer: Mixer, id: string, signal: AbortSignal): Promise<Pcm | undefined> {
    for (const format of this.formats) {
      try {
        const bytes = await this.assets.readAudio(id, format, signal);
        const buffer = await mixer.context.decodeAudioData(bytes);
        if (signal.aborted) return;
        const size = buffer.length * buffer.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
        if (size > PCM_LIMIT) return;
        for (const [key, item] of this.pcm) {
          if (this.pcmBytes + size <= PCM_LIMIT) break;
          if (item.active) continue;
          this.pcm.delete(key);
          this.pcmBytes -= item.bytes;
        }
        if (this.pcmBytes + size > PCM_LIMIT) return;
        const item = { buffer, bytes: size, active: 0 };
        this.pcm.set(id, item);
        this.pcmBytes += size;
        return item;
      } catch {
        if (signal.aborted) return;
      }
    }
    this.recordFailure(id);
  }

  private buffer(mixer: Mixer, id: string): Promise<Pcm | undefined> {
    const cached = this.pcm.get(id);
    if (cached) {
      this.pcm.delete(id);
      this.pcm.set(id, cached);
      return Promise.resolve(cached);
    }
    let request = this.pending.get(id);
    if (!request) {
      request = this.decode(mixer, id, this.subscriptions.signal).finally(() => {
        if (request === this.pending.get(id)) this.pending.delete(id);
      });
      this.pending.set(id, request);
    }
    return request;
  }

  playAmbient(id: string): void { this.playSfx(id, { bus: 'ambient' }); }
  playUi(id: string): void { this.playSfx(id, { bus: 'ui' }); }

  playCue(cue: AudioCue, opts: CueOptions = {}): void {
    const pan = opts.pan !== undefined ? clamp(opts.pan, -0.65, 0.65) : undefined;
    const intensity = clamp(opts.intensity ?? 0.5, 0, 1);
    switch (cue) {
      case 'xp_pickup': {
        const now = performance.now();
        if (now - (this.lastPlayed.get('xp_pickup') ?? -Infinity) < MIN_THROTTLE_MS) return;
        if (now - this.lastXpAt < 650) this.xpStreak = Math.min(10, this.xpStreak + 1);
        else if (now - this.lastXpAt >= 700) this.xpStreak = 0;
        this.lastXpAt = now;
        this.playSfx('sfx_gold_collect', {
          playbackRate: 1.28 + this.xpStreak * 0.06,
          jitter: 0,
          filterType: 'highpass',
          filterHz: 900,
          volume: 0.34,
          pan,
          throttleKey: 'xp_pickup',
          priority: 0,
        });
        return;
      }
      case 'gold_pickup':
        this.playSfx('sfx_gold_collect', { jitter: 0.08, volume: 0.62, pan, throttleKey: 'gold_pickup', priority: 0 });
        return;
      case 'shard_pickup':
        this.playSfx('sfx_equip_drop_rare', {
          reserved: undefined, playbackRate: 1.35, volume: 0.45, pan, throttleKey: 'shard_pickup', priority: 0,
        });
        return;
      case 'crystal_pickup':
        this.playSfx('sfx_equip_drop_rare', {
          reserved: 'rare', playbackRate: 1.12, volume: 0.75, pan, throttleKey: 'crystal_pickup', priority: 2,
        });
        return;
      case 'module_pickup':
        this.playSfx('sfx_summon_resident', {
          playbackRate: 1.32, filterType: 'highpass', filterHz: 600, volume: 0.48, pan, throttleKey: 'module_pickup', priority: 1,
        });
        return;
      case 'cast_fire':
        this.playSfx('sfx_mage_fire', { jitter: 0.07, volume: 0.60, pan, throttleKey: 'cast_fire', priority: 1 });
        return;
      case 'cast_ice':
        this.playSfx('sfx_mage_ice', { jitter: 0.07, volume: 0.58, pan, throttleKey: 'cast_ice', priority: 1 });
        return;
      case 'cast_water':
        this.playSfx('sfx_mage_ice', {
          playbackRate: 0.74, filterType: 'lowpass', filterHz: 1800, volume: 0.55, jitter: 0.07, pan, throttleKey: 'cast_water', priority: 1,
        });
        return;
      case 'cast_lightning':
        this.playSfx('sfx_hit_crit', {
          playbackRate: 1.38, filterType: 'highpass', filterHz: 1100, volume: 0.52, jitter: 0.09, pan, throttleKey: 'cast_lightning', priority: 1,
        });
        return;
      case 'cast_orbit':
        this.playSfx('sfx_dash_whoosh', {
          playbackRate: 1.28, volume: 0.48, jitter: 0.06, pan, throttleKey: 'cast_orbit', priority: 1,
        });
        return;
      case 'cast_gravity':
        this.playSfx('sfx_ult_scroll', {
          playbackRate: 0.68, filterType: 'lowpass', filterHz: 1200, volume: 0.58, pan, throttleKey: 'cast_gravity', priority: 1,
        });
        return;
      case 'cast_summon':
        this.playSfx('sfx_summon_resident', { jitter: 0.08, volume: 0.68, pan, throttleKey: 'cast_summon', priority: 1 });
        return;
      case 'reaction_vaporize':
        this.playSfx('sfx_mage_fire', {
          playbackRate: 1.28, filterType: 'highpass', filterHz: 700, volume: 0.65, jitter: 0.05, pan, throttleKey: 'reaction_vaporize', priority: 1,
        });
        return;
      case 'reaction_melt':
      case 'reaction_melt_shatter':
        this.playSfx('sfx_mage_fire', {
          playbackRate: 1.12, volume: 0.72, jitter: 0.05, pan, throttleKey: 'reaction_melt_a', priority: 2,
        });
        this.playSfx('sfx_hit_crit', {
          playbackRate: 1.15, volume: 0.45, jitter: 0.05, pan, throttleKey: 'reaction_melt_b', priority: 1,
        });
        return;
      case 'reaction_freeze':
        this.playSfx('sfx_mage_ice', {
          playbackRate: 1.18, volume: 0.62, jitter: 0.05, pan, throttleKey: 'reaction_freeze', priority: 1,
        });
        return;
      case 'reaction_shatter':
        this.playSfx('sfx_mage_ice', {
          playbackRate: 1.42, volume: 0.75, jitter: 0.05, pan, throttleKey: 'reaction_shatter_a', priority: 2,
        });
        this.playSfx('sfx_boss_break', {
          playbackRate: 1.35, volume: 0.42, pan, throttleKey: 'reaction_shatter_b', priority: 1,
        });
        return;
      case 'reaction_overload':
        this.playSfx('sfx_mage_fire', {
          playbackRate: 0.72, volume: 0.80, jitter: 0.05, pan, throttleKey: 'reaction_overload_a', priority: 2,
        });
        this.playSfx('sfx_boss_break', {
          playbackRate: 0.90, volume: 0.50, pan, throttleKey: 'reaction_overload_b', priority: 1,
        });
        return;
      case 'reaction_superconduct':
        this.playSfx('sfx_mage_ice', {
          playbackRate: 0.85, volume: 0.65, jitter: 0.05, pan, throttleKey: 'reaction_superconduct_a', priority: 1,
        });
        this.playSfx('sfx_hit_crit', {
          playbackRate: 1.45, volume: 0.40, pan, throttleKey: 'reaction_superconduct_b', priority: 1,
        });
        return;
      case 'reaction_electro':
      case 'reaction_electro_charged':
        this.playSfx('sfx_hit_crit', {
          playbackRate: 1.55, volume: 0.42, jitter: 0.06, pan, throttleKey: 'electro_pulse', throttleMs: 110, priority: 1,
        });
        return;
      case 'boss_spawn_boss_golem':
        this.playSfx('sfx_boss_roar_alert', {
          reserved: 'boss', playbackRate: 0.78, duckBgm: 0.42, duckDuration: 0.65, volume: 0.92, pan, throttleKey: 'boss_spawn',
        });
        return;
      case 'boss_spawn_boss_hydra':
        this.playSfx('sfx_boss_roar_alert', {
          reserved: 'boss', playbackRate: 1.04, duckBgm: 0.42, duckDuration: 0.65, volume: 0.92, pan, throttleKey: 'boss_spawn',
        });
        return;
      case 'boss_spawn_boss_omega':
        this.playSfx('sfx_boss_roar_alert', {
          reserved: 'boss', playbackRate: 1.24, duckBgm: 0.42, duckDuration: 0.65, volume: 0.92, pan, throttleKey: 'boss_spawn',
        });
        return;
      case 'boss_spawn_boss_dragon':
        this.playSfx('sfx_boss_roar_alert', {
          reserved: 'boss', playbackRate: 0.86, duckBgm: 0.42, duckDuration: 0.65, volume: 0.92, pan, throttleKey: 'boss_spawn',
        });
        return;
      case 'boss_defeat':
        this.playSfx('sfx_boss_break', {
          reserved: 'boss', playbackRate: 0.85, volume: 0.88, duckBgm: 0.40, duckDuration: 0.85, pan, throttleKey: 'boss_defeat_a',
        });
        this.playSfx('sfx_ult_scroll', {
          playbackRate: 1.08, volume: 0.68, pan, throttleKey: 'boss_defeat_b', priority: 2,
        });
        return;
      case 'multikill_burst':
        this.playSfx('sfx_hit_crit', {
          playbackRate: 0.78, volume: 0.72, pan, throttleKey: 'multikill_a', throttleMs: 500, priority: 2,
        });
        this.playSfx('sfx_mage_fire', {
          playbackRate: 0.68, filterType: 'lowpass', filterHz: 900, volume: 0.62, pan, throttleKey: 'multikill_b', throttleMs: 500, priority: 2,
        });
        return;
      case 'portal_open':
        this.playSfx('sfx_ult_scroll', {
          playbackRate: 0.92, volume: 0.82, duckBgm: 0.55, duckDuration: 0.50, pan, throttleKey: 'portal_open', priority: 2,
        });
        return;
      case 'portal_tick':
        this.playSfx('sfx_ui_tab', {
          bus: 'sfx', playbackRate: 0.95 + 0.55 * intensity, jitter: 0, volume: 0.35, pan, throttleKey: 'portal_tick', priority: 1,
        });
        return;
      case 'player_hurt':
        this.playSfx('sfx_melee_contact', {
          playbackRate: 0.64, filterType: 'lowpass', filterHz: 950, volume: 0.85, jitter: 0.06, pan, throttleKey: 'player_hurt', priority: 2,
        });
        return;
      case 'low_hp_pulse':
        this.playSfx('sfx_melee_contact', {
          playbackRate: 0.45, filterType: 'lowpass', filterHz: 240, volume: 0.36, throttleKey: 'low_hp_pulse', throttleMs: 650, priority: 1,
        });
        return;
      case 'blink_ready':
        this.playSfx('sfx_ui_tab', {
          bus: 'sfx', playbackRate: 1.45, volume: 0.30, throttleKey: 'blink_ready', priority: 1,
        });
        return;
      case 'blink_reject':
        this.playSfx('sfx_ui_error', {
          bus: 'ui', playbackRate: 0.88, volume: 0.45, throttleKey: 'blink_reject', priority: 1,
        });
        return;
      case 'drop_gold':
        this.playSfx('sfx_equip_drop_rare', {
          reserved: 'rare', playbackRate: 1.04, volume: 0.85, pan, throttleKey: 'drop_gold',
        });
        return;
      case 'drop_rainbow':
        this.playSfx('sfx_equip_drop_rare', {
          reserved: 'rare', playbackRate: 1.18, volume: 0.92, duckBgm: 0.60, duckDuration: 0.55, pan, throttleKey: 'drop_rainbow_a',
        });
        this.playSfx('sfx_ult_scroll', {
          playbackRate: 1.22, volume: 0.55, pan, throttleKey: 'drop_rainbow_b', priority: 2,
        });
        return;
      default:
        return;
    }
  }

  playSfx(id: string, options: SfxOptions = {}): void {
    const { mixer } = this;
    if (!mixer || this.failed.has(id) || !this.audible || this.settings?.muted) return;
    const reserved = 'reserved' in options
      ? options.reserved
      : (id === 'sfx_boss_roar_alert' ? 'boss' : id === 'sfx_equip_drop_rare' ? 'rare' : undefined);
    const bus = options.bus ?? (id.startsWith('sfx_ui_') ? 'ui' : id.startsWith('amb_') ? 'ambient' : 'sfx');
    if (this.paused && bus !== 'ui') return;
    const throttleKey = options.throttleKey ?? id;
    const throttleMs = Math.max(MIN_THROTTLE_MS, options.throttleMs ?? MIN_THROTTLE_MS);
    const priority = options.priority ?? defaultPriority(id);
    const started = performance.now();
    const eligible = () => performance.now() - (this.lastPlayed.get(throttleKey) ?? -Infinity) >= throttleMs;
    if (!eligible()) return;
    const generation = this.effectGeneration;
    void this.buffer(mixer, id).then(item => {
      if (!item || this.pcm.get(id) !== item || generation !== this.effectGeneration || !this.audible || this.settings?.muted ||
          mixer.context.state !== 'running' || !eligible() || (!reserved && performance.now() - started > 200)) return;
      let regular = 0;
      let victim: Voice | undefined;
      for (const voice of this.voices) {
        if (!voice.reserved) {
          regular++;
          if (!reserved && voice.priority < priority &&
              (!victim || voice.priority < victim.priority || (voice.priority === victim.priority && voice.startedAt < victim.startedAt))) {
            victim = voice;
          }
        } else if (voice.reserved === reserved) {
          voice.stop(false);
        }
      }
      if (!reserved && regular >= VOICES) {
        if (!victim) return;
        victim.stop(true);
      }
      const ctx = mixer.context;
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      const baseRate = options.playbackRate ?? 1;
      const jitter = options.jitter ?? (bus === 'sfx' && !reserved ? 0.05 : 0);
      const rate = clamp(baseRate * (1 + (jitter ? (Math.random() * 2 - 1) * jitter : 0)), 0.4, 2.5);
      source.buffer = item.buffer;
      source.playbackRate.value = rate;
      gain.gain.value = level(options.volume ?? 1);

      const chain: AudioNode[] = [source];
      let head: AudioNode = source;
      if (options.filterType && options.filterHz && options.filterHz > 0) {
        const filter = ctx.createBiquadFilter();
        filter.type = options.filterType;
        filter.frequency.value = options.filterHz;
        head.connect(filter);
        head = filter;
        chain.push(filter);
      }
      head.connect(gain);
      head = gain;
      chain.push(gain);
      if (options.pan !== undefined && typeof ctx.createStereoPanner === 'function') {
        const panner = ctx.createStereoPanner();
        panner.pan.value = clamp(options.pan, -0.65, 0.65);
        head.connect(panner);
        head = panner;
        chain.push(panner);
      }
      head.connect(mixer[bus]);

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        this.voices.delete(voice);
        item.active--;
        source.onended = null;
        for (const node of chain) {
          try { node.disconnect(); } catch { /* Already disconnected. */ }
        }
      };
      const voice: Voice = {
        reserved,
        priority,
        startedAt: performance.now(),
        stop: (fade = false) => {
          this.voices.delete(voice);
          if (fade && ctx.state === 'running') {
            try {
              ramp(gain, 0, 0.012);
              source.stop(ctx.currentTime + 0.015);
              return;
            } catch { /* Fall through to immediate stop. */ }
          }
          try { source.stop(); } catch { /* Already ended. */ }
          cleanup();
        },
      };
      item.active++;
      this.voices.add(voice);
      source.onended = cleanup;
      try {
        source.start();
        this.lastPlayed.set(throttleKey, performance.now());
        const duckTarget = options.duckBgm ?? (id === 'sfx_boss_roar_alert' ? 0.50 : id === 'sfx_ult_scroll' ? 0.55 : undefined);
        if (duckTarget !== undefined) this.duckBgm(duckTarget, options.duckDuration ?? 0.35);
      } catch (cause) {
        cleanup();
        throw cause;
      }
    }).catch(() => { if (generation === this.effectGeneration) this.recordFailure(id); });
  }

  private clearPendingEffects(): void {
    // Invalidate old triggers, not the shared in-flight downloads or decodes.
    this.effectGeneration++;
    this.lastPlayed.clear();
  }

  private stopEffects(): void {
    for (const voice of [...this.voices]) voice.stop(false);
  }

  // Cache only compressed, verified bytes. Media elements still stream/decode
  // from the Blob, so changing scenes cannot interrupt an HTTP range request.
  private musicBlob(id: string, format: AudioFormat): Promise<Blob> {
    const key = id + '.' + format;
    let request = this.music.get(key);
    if (request) this.music.delete(key);
    else {
      request = this.assets.readAudio(id, format, this.subscriptions.signal)
        .then(bytes => new Blob([bytes], { type: format === 'ogg' ? 'audio/ogg' : 'audio/mp4' }))
        .catch(error => {
          if (this.music.get(key) === request) this.music.delete(key);
          throw error;
        });
      if (this.music.size >= MUSIC_CACHE_SIZE) this.music.delete(this.music.keys().next().value!);
    }
    this.music.set(key, request);
    return request;
  }

  playBgm(id: string): void {
    if (this.disposed) return;
    this.requested = id;
    if (id === 'bgm_main_menu') this.setAmbientArena('sanctuary');
    else if (id === 'bgm_battle_wild' && (!this.ambientZone || this.ambientZone === 'sanctuary')) this.setAmbientArena('marsh');
    else if (id === 'bgm_battle_dungeon' && (!this.ambientZone || this.ambientZone === 'sanctuary')) this.setAmbientArena('crypt');
    if (this.loading?.id === id) return;
    this.cancelLoading();
    if (!this.audible || this.paused || !this.mixer || this.mixer.context.state !== 'running' ||
        this.current?.id === id || this.failed.has(id)) return;
    this.finishFade();
    void this.startTrack(id, this.formats.slice());
  }

  private async startTrack(id: string, formats: AudioFormat[]): Promise<void> {
    const { mixer } = this;
    if (!mixer) return;
    const request = { id };
    this.loading = request;
    while (formats.length) {
      const format = formats.shift()!;
      let track: Track | undefined;
      try {
        const blob = await this.musicBlob(id, format);
        // A superseded media element stays silent until play() settles. Opening
        // one at a time avoids revoking a Blob while the browser is reading it.
        if (this.opening) await this.opening;
        if (this.loading !== request) return;
        const media = new Audio();
        const gain = mixer.context.createGain();
        const source = mixer.context.createMediaElementSource(media);
        track = { id, media, source, gain, formats, url: URL.createObjectURL(blob) };
        gain.gain.value = 0;
        source.connect(gain);
        gain.connect(mixer.bgm);
        media.loop = true;
        media.src = track.url;
        const started = media.play();
        this.opening = started.catch(() => {});
        try { await started; } finally { this.opening = undefined; }
        if (this.loading !== request) {
          this.disconnect(track);
          return;
        }
        this.loading = undefined;
        this.fading = this.current;
        this.current = track;
        media.onerror = () => this.onStreamError(track!);
        ramp(gain, 1, CROSSFADE);
        if (this.fading) {
          ramp(this.fading.gain, 0, CROSSFADE);
          this.releaseTimer = window.setTimeout(() => this.finishFade(), CROSSFADE * 1000);
        }
        return;
      } catch {
        if (track) this.disconnect(track);
        if (this.loading !== request) return;
      }
    }
    this.loading = undefined;
    this.musicFailed(id);
  }

  private onStreamError(track: Track): void {
    if (track !== this.current) return;
    this.disconnect(track);
    this.current = undefined;
    if (track.id !== this.requested || !this.audible || this.paused) return;
    if (track.formats.length) {
      this.finishFade();
      void this.startTrack(track.id, track.formats);
    } else this.musicFailed(track.id);
  }

  private disconnect(track: Track): void {
    track.media.onerror = null;
    track.media.pause();
    URL.revokeObjectURL(track.url);
    track.source.disconnect();
    track.gain.disconnect();
  }

  private cancelLoading(): void {
    this.loading = undefined;
  }

  private finishFade(): void {
    if (this.releaseTimer !== undefined) window.clearTimeout(this.releaseTimer);
    this.releaseTimer = undefined;
    if (this.fading) this.disconnect(this.fading);
    this.fading = undefined;
  }

  stopBgm(): void {
    this.requested = undefined;
    this.cancelLoading();
    this.finishFade();
    if (this.current) this.disconnect(this.current);
    this.current = undefined;
  }

  resetEffects(): void {
    this.clearPendingEffects();
    this.stopEffects();
  }

  reset(): void {
    this.resetEffects();
    this.stopBgm();
    this.stopAmbientBeds();
    this.ambientZone = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.transition++;
    this.subscriptions.abort();
    this.clearPauseTimer();
    if (this.suspendTimer !== undefined) window.clearTimeout(this.suspendTimer);
    this.reset();
    this.noiseBuffer = undefined;
    this.music.clear();
    this.pending.clear();
    this.pcm.clear();
    this.pcmBytes = 0;
    this.failed.clear();
    const { mixer } = this;
    this.mixer = undefined;
    if (!mixer) return;
    for (const bus of [mixer.bgm, mixer.bgmDuck, mixer.bgmPause, mixer.ambient, mixer.sfx, mixer.ui, mixer.master, mixer.focus]) {
      bus.disconnect();
    }
    closeContext(mixer.context);
  }
}
