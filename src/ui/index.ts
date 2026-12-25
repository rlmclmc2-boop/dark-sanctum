import { UIManager, type UIManagerOptions } from './UIManager';

export { UIManager, type UIManagerOptions, type UIProjection } from './UIManager';
export { SanctuaryUI } from './SanctuaryUI';
export { CombatModals } from './CombatModals';
export { HudOverlay } from './HudOverlay';
export { FloatingTextManager } from './FloatingTextManager';
export { SpellEditor } from './SpellEditor';
export type { UIContext, Confirmation } from './shared';

export function createUI(options: UIManagerOptions) {
  const ui = new UIManager(options);
  ui.mount();
  return ui;
}

