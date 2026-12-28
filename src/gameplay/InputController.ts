import type { SessionPhase, Vec2 } from '../types/game';

export interface InputOptions {
  canvas: HTMLCanvasElement;
  blinkButton: HTMLElement;
  phase: () => SessionPhase;
  rect: () => { x: number; y: number; width: number; height: number };
  move: (direction: Vec2) => void;
  blink: () => void;
  pause: () => void;
  cancel: () => void;
  joystick?: HTMLElement | null;
}

const keys = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const radius = 48, deadzone = 8;

export class InputController {
  private readonly abort = new AbortController();
  private readonly held = new Set<string>();
  private stick?: { id: number; x: number; y: number };
  private finger?: number;
  private current: Vec2 = { x: 0, z: 0 };

  constructor(private readonly options: InputOptions) {
    const opts = { signal: this.abort.signal };
    const capture = { ...opts, capture: true };
    const { canvas, blinkButton } = options;
    canvas.addEventListener('pointerdown', this.down, opts);
    canvas.addEventListener('pointermove', this.drag, opts);
    // The HUD also supports standalone use. Own physical presses before its fallback handler.
    blinkButton.addEventListener('pointerdown', this.pressBlink, capture);
    window.addEventListener('pointerup', this.up, capture);
    window.addEventListener('pointercancel', this.clear, capture);
    window.addEventListener('lostpointercapture', e => {
      if (this.stick?.id === e.pointerId || this.finger === e.pointerId) this.clear();
    }, capture);
    window.addEventListener('keydown', this.keyDown, opts);
    window.addEventListener('keyup', e => { if (this.held.delete(e.code)) this.keyboard(); }, opts);
    for (const event of ['blur', 'orientationchange', 'resize', 'pagehide']) window.addEventListener(event, this.clear, opts);
    window.visualViewport?.addEventListener('resize', this.clear, opts);
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.clear(); }, opts);
  }

  private get live() { return this.options.phase() === 'combat' && !document.hidden; }

  private readonly keyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing || e.altKey || e.metaKey || e.ctrlKey ||
      (e.target instanceof Element && e.target.closest('input,select,textarea,[contenteditable=true]'))) return;
    if (e.code === 'Escape' || e.code === 'KeyP') {
      if (this.live || this.options.phase() === 'paused') {
        e.preventDefault();
        if (!e.repeat && !document.querySelector('[role=alertdialog]')) this.options.pause();
      }
      return;
    }
    if (!this.live) return;
    if (e.code === 'Space') {
      const host = e.target instanceof Element ? e.target.closest('button') : null;
      // Real UI buttons such as tutorial skip keep Space. HUD buttons never swallow blink.
      if (host && !host.closest('.ds-hud')) return;
      e.preventDefault();
      if (host instanceof HTMLElement) host.blur();
      if (!e.repeat) this.options.blink();
    } else if (keys.has(e.code)) {
      e.preventDefault();
      if (!e.repeat) { this.held.add(e.code); this.keyboard(); }
    }
  };

  private keyboard() {
    if (this.stick || !this.live) return;
    const has = (a: string, b: string) => Number(this.held.has(a) || this.held.has(b));
    this.motion(has('KeyD', 'ArrowRight') - has('KeyA', 'ArrowLeft'),
      has('KeyS', 'ArrowDown') - has('KeyW', 'ArrowUp'));
  }

  private motion(x: number, z: number) {
    const length = Math.max(1, Math.hypot(x, z));
    const next = { x: x / length, z: z / length };
    if (next.x === this.current.x && next.z === this.current.z) return;
    this.current = next;
    this.options.move({ ...next });
  }

  private readonly down = (e: PointerEvent) => {
    if (!this.live || e.button !== 0 || this.stick || this.finger === e.pointerId) return;
    const { x, y, width, height } = this.options.rect();
    if (e.clientX < x || e.clientX > x + width / 2 || e.clientY < y || e.clientY > y + height) return;
    e.preventDefault();
    this.options.canvas.setPointerCapture(e.pointerId);
    this.stick = { id: e.pointerId, x: e.clientX, y: e.clientY };
    const stick = this.options.joystick;
    if (stick) {
      stick.hidden = false;
      stick.style.transform = 'translate(' + (e.clientX - x - radius) + 'px,' + (e.clientY - y - radius) + 'px)';
      const tutorial = document.querySelector('.ds-tutorial-combat');
      if (tutorial) {
        const a = tutorial.getBoundingClientRect(), b = stick.getBoundingClientRect();
        if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)
          tutorial.classList.add('ds-clear-stick');
      }
    }
    this.drag(e);
  };

  private readonly drag = (e: PointerEvent) => {
    if (!this.live || this.stick?.id !== e.pointerId) return;
    const dx = e.clientX - this.stick.x, dy = e.clientY - this.stick.y;
    const length = Math.hypot(dx, dy);
    const thumb = this.options.joystick?.querySelector<HTMLElement>('.ds-stick-thumb');
    const scale = Math.min(1, radius / (length || 1));
    if (thumb) thumb.style.transform = 'translate(' + dx * scale + 'px,' + dy * scale + 'px)';
    const gain = length <= deadzone ? 0 : Math.min(1, (length - deadzone) / (radius - deadzone)) / length;
    this.motion(dx * gain, dy * gain);
  };

  private readonly pressBlink = (e: PointerEvent) => {
    e.stopImmediatePropagation();
    if (!this.live || e.button !== 0 || this.finger !== undefined || this.stick?.id === e.pointerId) return;
    e.preventDefault();
    this.options.blinkButton.setPointerCapture(e.pointerId);
    this.finger = e.pointerId;
    this.options.blink();
  };

  private release(node: HTMLElement, id?: number) {
    if (id !== undefined && node.hasPointerCapture(id)) node.releasePointerCapture(id);
  }

  private hideStick() {
    if (this.options.joystick) this.options.joystick.hidden = true;
    document.querySelector('.ds-tutorial-combat')?.classList.remove('ds-clear-stick');
  }

  private readonly up = (e: PointerEvent) => {
    if (this.finger === e.pointerId) {
      this.finger = undefined;
      this.release(this.options.blinkButton, e.pointerId);
    }
    if (this.stick?.id === e.pointerId) {
      this.stick = undefined;
      this.release(this.options.canvas, e.pointerId);
      this.hideStick();
      this.keyboard();
    }
  };

  readonly clear = () => {
    const stick = this.stick?.id, blink = this.finger;
    this.stick = this.finger = undefined;
    this.held.clear();
    this.release(this.options.canvas, stick);
    this.release(this.options.blinkButton, blink);
    this.hideStick();
    this.current = { x: 0, z: 0 };
    this.options.cancel();
  };

  dispose() { this.abort.abort(); this.clear(); }
}
