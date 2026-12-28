import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACHIEVEMENTS } from '../src/data';
import type { ModuleInstance, RaidRecap, SpellLink } from '../src/types/game';
import { recapAchievementLines } from '../src/ui/CombatModals';
import { formatExtraction } from '../src/ui/HudOverlay';
import { autoArrangeLinks, defaultSpellSlot, poolCounts, reactionHintsForElement } from '../src/ui/SpellEditor';
import { compileLinks } from '../src/systems/RuleCompiler';
import { formatStat } from '../src/ui/shared';

describe('Phase 1 and 2 UI', () => {
  const pool: ModuleInstance[] = [
    { uid: 'a', id: 'core_ember' },
    { uid: 'b', id: 'sum_imp' },
    { uid: 'c', id: 'trig_kill' },
    { uid: 'd', id: 'trig_cwdt' },
    { uid: 'e', id: 'mod_cryo' },
  ];
  const links: SpellLink[] = [
    { capacity: 3, slots: [{ uid: 'starter', id: 'core_ember' }] },
    ...Array.from({ length: 3 }, () => ({ capacity: 3, slots: [] })),
  ];

  it('counts unslotted modules by category and selects an editable slot without locking slot 0', () => {
    expect(poolCounts(pool)).toEqual({ core: 1, summon: 1, trigger: 2, modifier: 1 });
    expect(defaultSpellSlot(links, true)).toEqual({ chain: 1, slot: 0 });
    expect(defaultSpellSlot(links, false)).toEqual({ chain: 0, slot: 1 });
    expect(defaultSpellSlot(links, true, ({ chain }) => chain >= 2)).toEqual({ chain: 2, slot: 0 });
    expect(defaultSpellSlot([{ capacity: 3, slots: [] }, ...links.slice(1)], false))
      .toEqual({ chain: 0, slot: 0 });
  });

  it('auto-arranges mixed modules into a legal high-synergy matrix and computes reaction hints', () => {
    const arranged = autoArrangeLinks([
      { uid: 'm1', id: 'core_ember' },
      { uid: 'm2', id: 'core_icelance' },
      { uid: 'm3', id: 'trig_hit' },
      { uid: 'm4', id: 'mod_focus' },
      { uid: 'm5', id: 'core_tidebolt' },
    ], [3, 3, 3, 3]);
    expect(compileLinks(arranged).ok).toBe(true);
    expect(reactionHintsForElement('ice', ['fire']).map(r => r.name)).toContain('融化');
    expect(reactionHintsForElement('water', ['fire', 'ice']).map(r => r.name)).toEqual(['蒸发', '冻结']);
  });

  it('shows 3.9 through ticks 237–239 and 4.0 at completion', () => {
    for (const tick of [237, 238, 239]) expect(formatExtraction(tick / 240)).toBe('3.9 / 4.0');
    expect(formatExtraction(1)).toBe('4.0 / 4.0');
    expect(formatExtraction(0)).toBe('0.0 / 4.0');
  });

  it('rounds displayed percent and flat stats independently', () => {
    expect(formatStat('critChance', 0.02789)).toBe('2.8%');
    expect(formatStat('critChance', 0.0112)).toBe('1.1%');
    expect(formatStat('maxHp', 30.7)).toBe('31');
    expect(formatStat('armor', 13.49)).toBe('13');
  });

  it('renders the newly earned 100-ember legendary achievement in the death recap', () => {
    const achievement = ACHIEVEMENTS.find(entry => entry.id === 12)!;
    const recap: RaidRecap = {
      durationSeconds: 70, kills: 24, causeOfDeath: '石卫', secondsToFirstWindow: 110,
      unslottedModules: 2,
      newlyEarnedAchievements: [{ id: achievement.id, name: achievement.name, embers: achievement.reward.embers }],
    };
    expect(recapAchievementLines(recap)).toEqual(['首次获得传奇　+100 余烬']);
  });

  it('contains zero middle dots in the edited UI and CSS sources', () => {
    const files = [
      ...['SpellEditor.ts', 'CombatModals.ts', 'SanctuaryUI.ts', 'HudOverlay.ts', 'FloatingTextManager.ts',
        'UIManager.ts', 'shared.ts', 'hud.css', 'sanctuary.css', 'modals.css'].map(name => 'src/ui/' + name),
      'src/styles/dark-sanctum.css',
    ];
    for (const file of files) expect(readFileSync(file, 'utf8'), file).not.toContain(String.fromCharCode(183));
  });
});
