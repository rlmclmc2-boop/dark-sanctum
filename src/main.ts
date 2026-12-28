import './styles/dark-sanctum.css';
import { V2Renderer } from './engine';
import { ARENAS } from './data/enemies';
import { BootSession, GameController } from './gameplay';
import { assertV2Catalogs, createArenaLayout } from './systems';
import { UIManager } from './ui';

function statusPanel<T extends 'section' | 'dialog'>(tag: T, message: string) {
  const panel = document.createElement(tag);
  panel.style.cssText = 'position:fixed;inset:0;display:grid;place-content:center;justify-items:start;gap:16px;' +
    'width:100%;height:100dvh;max-width:none;max-height:none;margin:0;border:0;' +
    'background:var(--ds-bg-void);color:var(--ds-text-primary);font:14px/21px var(--ds-font-sans);' +
    'padding:calc(20px + var(--ds-sat)) calc(20px + var(--ds-sar)) calc(20px + var(--ds-sab)) calc(20px + var(--ds-sal));' +
    'pointer-events:auto;overflow:auto;z-index:1000';
  const title = document.createElement('h1');
  title.style.cssText = 'font-size:16px;line-height:24px;margin:0';
  title.textContent = message;
  panel.append(title);
  return { panel, title };
}

function statusButton(text: string) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.style.cssText = 'min-height:44px;padding:0 24px;background:var(--ds-accent-bronze);' +
    'color:var(--ds-accent-bronze-ink);border:0;border-radius:4px;cursor:pointer;font:inherit;font-weight:600';
  return button;
}

function status(root: HTMLElement, failed: boolean, inRaid = false) {
  const { panel } = statusPanel('section', failed ? '暗黑圣所未能继续运行' : '正在准备圣所');
  panel.setAttribute('role', failed ? 'alert' : 'status');
  if (failed) {
    const detail = document.createElement('p');
    detail.style.cssText = 'max-width:40ch;margin:0;color:var(--ds-text-secondary)';
    detail.textContent = '请检查网络连接和浏览器硬件加速设置，再重新加载。' +
      (inRaid ? '重新加载将中断本局，仅保留携入和已受保护的装备。' : '');
    const retry = statusButton('重新加载');
    retry.addEventListener('click', () => location.reload(), { once: true });
    panel.append(detail, retry);
  }
  root.replaceChildren(panel);
  panel.querySelector('button')?.focus();
}

async function bootstrap() {
  const canvas = document.querySelector<HTMLCanvasElement>('#game-canvas');
  const root = document.getElementById('ui-root') ?? document.body;
  let session: BootSession | undefined;
  let game: GameController | undefined;
  let engine: V2Renderer | undefined;
  let ui: UIManager | undefined;
  let size: ResizeObserver | undefined;
  let visit: MutationObserver | undefined;
  let frameId = 0;
  let disposed = false;
  const events = new AbortController();
  const { panel: recovery, title } = statusPanel('dialog', '');
  recovery.style.justifyItems = 'center';
  let recoveryVersion = 0;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(frameId);
    events.abort();
    recovery.remove();
    size?.disconnect();
    visit?.disconnect();
    ui?.destroy();
    if (game) void game.dispose();
    else { engine?.dispose(); void session?.dispose(); }
  };

  const fail = (error: unknown) => {
    if (disposed) return;
    const inRaid = !!session?.store.snapshot?.activeRaid;
    console.error('暗黑圣所运行失败', error);
    try { dispose(); } finally { status(root, true, inRaid); }
  };

  try {
    if (!canvas) throw new Error('无法找到战场画布');
    const showcase = new URLSearchParams(location.search).get('vfxShowcase');
    if (showcase !== null) {
      const { runVfxShowcase } = await import('./vfxShowcase');
      await runVfxShowcase(canvas, root, showcase, fail);
      return;
    }
    status(root, false);
    assertV2Catalogs();
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    session = await BootSession.boot(undefined, undefined, navigation?.type === 'back_forward');
    const save = session.store.snapshot;
    const renderer = engine = new V2Renderer(canvas, {
      layout: createArenaLayout, settings: save?.settings, acidRain: ARENAS.marsh.event,
      onError: error => { if (!recovery.open) fail(error); },
      onFloatingText: event => ui?.emitFloatingText(event),
    });
    title.setAttribute('role', 'status');
    recovery.setAttribute('aria-label', '画面恢复');
    recovery.addEventListener('cancel', event => event.preventDefault());
    window.addEventListener('keydown', event => {
      if (!recovery.open) return;
      event.stopImmediatePropagation();
      if (event.repeat || event.key === 'Escape') event.preventDefault();
    }, { capture: true, signal: events.signal });
    const showProgress = (message: string) => {
      title.textContent = message;
      recovery.replaceChildren(title);
    };
    canvas.addEventListener('webglcontextlost', event => {
      event.preventDefault();
      recoveryVersion++;
      showProgress('画面暂时中断，正在等待恢复…');
      if (!recovery.open) {
        document.body.append(recovery);
        recovery.showModal();
      }
      game?.pauseForGraphics();
    }, { signal: events.signal });
    const restore = async () => {
      if (!recovery.open) return;
      const attempt = ++recoveryVersion;
      showProgress('正在恢复画面…');
      try {
        // Three restores the context first. Re-prepare the retained scene without starting a new session.
        await renderer.retry();
      } catch {
        if (disposed || attempt !== recoveryVersion) return;
        showProgress('画面恢复失败，请重试');
        const retry = statusButton('重试');
        retry.addEventListener('click', restore, { once: true });
        recovery.append(retry);
        retry.focus();
        return;
      }
      if (disposed || attempt !== recoveryVersion) return;
      showProgress('画面已恢复');
      const resume = statusButton('继续');
      resume.addEventListener('click', () => {
        if (game?.continueAfterGraphics()) {
          recovery.close();
          recovery.remove();
        } else {
          showProgress('正在重新确认存档，请稍候再点击继续');
          recovery.append(resume);
          resume.focus();
        }
      });
      recovery.append(resume);
      resume.focus();
    };
    canvas.addEventListener('webglcontextrestored', restore, { signal: events.signal });
    await renderer.prepare(['hero-4', save?.permanent.selectedPetId ?? 'pet-4']);
    if (disposed) return;
    const syncRect = () => {
      const rect = ui?.getBattlefieldRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const old = renderer.getPlayfieldRect();
      if (rect.x !== old.x || rect.y !== old.y || rect.width !== old.width || rect.height !== old.height)
        renderer.setPlayfieldRect(rect);
    };
    let phase: string | undefined;
    const controller = game = new GameController(session, {
      engine: renderer, onError: fail,
      onHud: (hud, view, world) => {
        ui?.update(hud, view, undefined, world);
        if (phase !== hud.phase && hud.phase === 'combat') syncRect();
        phase = hud.phase;
      },
      onWorld: world => ui?.renderWorld(world),
    });
    if (recovery.open) controller.pauseForGraphics();
    root.replaceChildren();
    ui = new UIManager({ root, commands: controller, readView: () => controller.readView(), externalMovement: true,
      visit: page => controller.visit(page),
      project: (x, y, z) => renderer.projectWorldToCss(x, y, z) });
    ui.mount();
    const hud = ui.hud!;
    controller.attachInput({ canvas, blinkButton: hud.blinkButton, joystick: root.querySelector<HTMLElement>('.ds-joystick'),
      rect: () => hud.getBattlefieldRect() });
    size = new ResizeObserver(syncRect);
    size.observe(root.querySelector('.ds-battlefield')!);
    // Inspect actual visible pages so the tutorial never requires a purchase or an edit.
    visit = new MutationObserver(() => {
      if (controller.phase === 'paused' && root.querySelector('.ds-paused-links')) controller.visit('links');
      if (controller.phase === 'sanctuary') {
        const tab = root.querySelector<HTMLElement>('nav [aria-current=page]')?.dataset.key;
        if (tab === 'tab-2') controller.visit('forge');
        if (tab === 'tab-1') controller.visit('stars');
      }
    });
    visit.observe(root.querySelector('.ds-views')!, { childList: true });
    controller.publish();
    const arenaIds = new Set(Object.keys(ARENAS));
    let lastNow = performance.now();
    const draw = (now: number) => {
      if (disposed) return;
      try {
        const dt = Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
        lastNow = now;
        controller.frame(now);
        if (controller.phase === 'sanctuary' && !document.hidden) {
          const shell = root.querySelector<HTMLElement>('.ds-shell');
          const hasModal = recovery.open || !!root.querySelector('.ds-dialog-panel, .ds-dialog-layer, [role=dialog], [role=alertdialog]');
          const stageVisible = !hasModal && window.innerWidth >= 900 && window.innerHeight >= 501
            && !!ui?.isSanctuaryStageVisible() && !!shell?.querySelector('[data-stage-window=true]')
            && !shell.querySelector('.ds-gear-drawer:not([aria-hidden=true])');
          const rawArena = shell?.dataset.previewArena ?? 'crypt';
          const arena = (arenaIds.has(rawArena) ? rawArena : 'crypt') as import('./types/game').ArenaId;
          renderer.renderSanctuaryPreview({
            arena,
            starterElement: shell?.dataset.previewElement || null,
            petAssetId: shell?.dataset.previewPetAsset || 'pet-4',
            dt,
            visible: stageVisible,
          });
        }
        if (!disposed) frameId = requestAnimationFrame(draw);
      } catch (error) { fail(error); }
    };
    frameId = requestAnimationFrame(draw);
    if (import.meta.hot) import.meta.hot.dispose(dispose);
  } catch (error) { fail(error); }
}

void bootstrap();
