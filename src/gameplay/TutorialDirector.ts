import type { TutorialState } from '../types/game';
import { advanceTutorial } from '../systems';

export type TutorialVisit = 'links' | 'forge' | 'stars';
type Milestone = TutorialVisit | 'depart' | 'move' | 'blink' | 'kill' | 'reaction' | 'extract';
const required: Record<TutorialState['step'], readonly Milestone[]> = {
  1: ['depart'], 2: ['move', 'blink', 'kill'], 3: ['reaction', 'links'], 4: ['extract'], 5: ['forge', 'stars'],
};
/** Read-only view of the milestones each step needs, for prompt coverage checks. */
export const TUTORIAL_REQUIRED: Readonly<Record<TutorialState['step'], readonly Milestone[]>> = required;

/** Only confirmed milestones advance a page. No rewards or random draws live here. */
export class TutorialDirector {
  private readonly seen = new Set<Milestone>();

  record(event: Milestone) { this.seen.add(event); }

  command(state: TutorialState, action: 'skip' | 'replay') {
    return advanceTutorial(state, action);
  }

  reset() { this.seen.clear(); }

  next(state: TutorialState): TutorialState {
    if (!state.active || state.completed || state.skipped) return state;
    let next = state;
    while (next.active && required[next.step].every(event => this.seen.has(event))) {
      next = advanceTutorial(next, next.step);
    }
    return next;
  }
}
