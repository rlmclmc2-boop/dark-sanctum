import type { DeepReadonly, GameSettings } from '../types/game';
import type { AssetLoader, AudioFormat } from './AssetLoader';

const PCM_LIMIT = 24 * 1024 * 1024;
const MUSIC_CACHE_SIZE = 4;
const VOICES = 16;
const CROSSFADE = 0.6;
const FOCUS_FADE = 0.15;
const codecs: Record<AudioFormat, string> = {
  ogg: 'audio/ogg; codecs="vorbis"',
  m4a: 'audio/mp4; codecs="mp4a.40.2"',
};

type Bus = 'bgm' | 'ambient' | 'sfx' | 'ui';
type Reserved = 'boss' | 'rare';
type SfxOptions = { bus?: Exclude<Bus, 'bgm'>; volume?: number; reserved?: Reserved };
type Pcm = { buffer: AudioBuffer; bytes: number; active: number };
type Mixer = Record<Bus | 'master' | 'focus', GainNode> & { context: AudioContext };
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
  stop(): void;
}

function level(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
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
    focus.gain.value = 0;
    focus.connect(context.destination);
    master.connect(focus);
    const bus = () => {
      const gain = context.createGain();
      gain.connect(master);
      return gain;
    };
    return { context, focus, master, bgm: bus(), ambient: bus(), sfx: bus(), ui: bus() };
  } catch (error) {
    closeContext(context);
    throw error;
  }
}

export class AudioManager {
  private mixer?: Mixer;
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
      } else if (this.mixer.context.state !== 'running' || this.suspendTimer !== undefined) {
        await this.resume();
      } else this.resumeMusic();
    } catch {
      this.diagnostic = '声音暂不可用，下次操作时重试。';
    }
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

  private readonly blur = () => {
    this.background = true;
    this.suspend();
  };

  private readonly visibilityChanged = () => {
    this.background = !this.foreground();
    if (!this.audible) this.suspend();
    else void this.resume();
  };

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!this.audible) return;
    // Level choices and settlement still need the UI bus. Only blur/hidden
    // suspend the whole mixer, including UI, after the focus fade.
    if (paused) {
      this.cancelLoading();
      this.resetEffects();
      this.current?.media.pause();
      this.finishFade();
    } else if (this.foreground()) void this.resume();
  }

  private suspend(): void {
    const { mixer } = this;
    if (!mixer || this.disposed || this.suspendTimer !== undefined) return;
    this.transition++;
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
    if (this.suspendTimer !== undefined) {
      window.clearTimeout(this.suspendTimer);
      this.suspendTimer = undefined;
      this.stopEffects();
      if (this.paused) {
        this.current?.media.pause();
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
      this.resumeMusic();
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

  playSfx(id: string, options: SfxOptions = {}): void {
    const { mixer } = this;
    if (!mixer || this.failed.has(id) || !this.audible || this.settings?.muted) return;
    const reserved = options.reserved ?? (id === 'sfx_boss_roar_alert' ? 'boss' :
      id === 'sfx_equip_drop_rare' ? 'rare' : undefined);
    const bus = options.bus ?? (id.startsWith('sfx_ui_') ? 'ui' : id.startsWith('amb_') ? 'ambient' : 'sfx');
    if (this.paused && bus !== 'ui') return;
    const started = performance.now();
    const eligible = () => performance.now() - (this.lastPlayed.get(id) ?? -Infinity) >= 80;
    if (!eligible()) return;
    const generation = this.effectGeneration;
    void this.buffer(mixer, id).then(item => {
      if (!item || this.pcm.get(id) !== item || generation !== this.effectGeneration || !this.audible || this.settings?.muted ||
          mixer.context.state !== 'running' || !eligible() || (!reserved && performance.now() - started > 200)) return;
      let regular = 0;
      for (const voice of this.voices) {
        if (!voice.reserved) regular++;
        else if (voice.reserved === reserved) voice.stop();
      }
      if (!reserved && regular >= VOICES) return;
      const source = mixer.context.createBufferSource();
      const gain = mixer.context.createGain();
      source.buffer = item.buffer;
      gain.gain.value = level(options.volume ?? 1);
      source.connect(gain);
      gain.connect(mixer[bus]);
      const release = () => {
        if (!this.voices.delete(voice)) return;
        item.active--;
        source.onended = null;
        source.disconnect();
        gain.disconnect();
      };
      const voice: Voice = { reserved, stop: () => {
        try { source.stop(); } catch { /* Already ended. */ }
        release();
      } };
      item.active++;
      this.voices.add(voice);
      source.onended = release;
      try {
        source.start();
        this.lastPlayed.set(id, performance.now());
      } catch (cause) {
        release();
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
    for (const voice of this.voices) voice.stop();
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
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.transition++;
    this.subscriptions.abort();
    if (this.suspendTimer !== undefined) window.clearTimeout(this.suspendTimer);
    this.reset();
    this.music.clear();
    this.pending.clear();
    this.pcm.clear();
    this.pcmBytes = 0;
    this.failed.clear();
    const { mixer } = this;
    this.mixer = undefined;
    if (!mixer) return;
    for (const bus of [mixer.bgm, mixer.ambient, mixer.sfx, mixer.ui, mixer.master, mixer.focus]) bus.disconnect();
    closeContext(mixer.context);
  }
}
