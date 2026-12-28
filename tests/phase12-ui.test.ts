import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACHIEVEMENTS, MAGE_BASE_STATS } from '../src/data';
import type { EquipmentItem, ModuleInstance, RaidRecap, SpellLink } from '../src/types/game';
import { previewUpgradeModule, recapAchievementLines, resultItemSummary } from '../src/ui/CombatModals';
import { auraSlot, formatExtraction } from '../src/ui/HudOverlay';
import { intersects } from '../src/ui/FloatingTextManager';
import { blockCombatActivation, salvageWarning } from '../src/ui/UIManager';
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
  const preview = { links, stats: MAGE_BASE_STATS, minionCount: 1, minionCap: 6 };

  it('isolates blink from all level-up selections and guards both sides of the result transition', () => {
    expect(blockCombatActivation('levelUp', ' ', 2500)).toBe(true);
    expect(blockCombatActivation('levelUp', 'Enter', 2500)).toBe(false);
    for (const phase of ['result', 'sanctuary'] as const) {
      for (const key of ['Enter', ' ']) {
        expect(blockCombatActivation(phase, key, 599.99)).toBe(true);
        expect(blockCombatActivation(phase, key, 600)).toBe(false);
      }
      expect(blockCombatActivation(phase, 'Tab', 10)).toBe(false);
    }
    expect(blockCombatActivation('combat', ' ', 100)).toBe(false);
  });

  it('uses only effective elements after a candidate conversion and never mutates the original links', () => {
    const water = structuredClone(links);
    water[0].slots.push({ uid: 'water', id: 'mod_hydro' });
    const basis = { ...preview, links: water };
    expect(previewUpgradeModule('core_icelance', basis).reactions).toEqual(['冻结']);
    const replacement = previewUpgradeModule('mod_cryo', basis);
    expect(replacement.reactions).toEqual([]);
    expect(replacement.detail).toContain('还需搭配其他元素的法术才能引发反应');
    expect(water[0].slots).toHaveLength(2);
    water[1].slots.push({ uid: 'summon', id: 'sum_turret' });
    expect(previewUpgradeModule('mod_cryo', basis).reactions).toEqual(['超导']);
    water[0].slots.push({ uid: 'ice', id: 'mod_cryo' });
    expect(previewUpgradeModule('core_tidebolt', basis).reactions).toEqual(['冻结', '感电']);
    const locked = structuredClone(links);
    locked[0].slots.push({ uid: 'r', id: 'trig_reaction' }, { uid: 'ice', id: 'core_icelance' });
    expect(previewUpgradeModule('core_ember', { ...preview, links: locked }).reactions).toEqual([]);
    expect(previewUpgradeModule('trig_reaction', preview, {}, [{ uid: 'ice', id: 'core_icelance' }]).detail)
      .toContain('需先附上另一种元素，再由左侧法术引发反应');
  });

  it('previews hit batches, real missing links, cooldown, spell geometry and a single summon cost', () => {
    const hit = previewUpgradeModule('trig_hit', preview);
    expect(hit.effect).toContain('35%');
    expect(hit.detail).toContain('还缺 1 门');
    expect(previewUpgradeModule('trig_hit', preview, { leg_mobius: true }).detail).toContain('重施本链首个法术');
    expect(previewUpgradeModule('trig_hit', preview, {}, [{ id: 'core_rain', uid: 'rain' }]).detail).toContain('暴雨倾盆');
    expect(previewUpgradeModule('trig_hit', { ...preview, stats: { ...preview.stats, triggerChance: 1 } }).effect)
      .toContain('必发 1 次，另有 35%');
    const meteor = previewUpgradeModule('core_meteor', preview);
    expect(meteor.effect).toContain('每击约 86');
    expect(meteor.effect).toContain('半径 3.6 米');
    expect(meteor.detail).toContain('4.5 秒');
    const golem = previewUpgradeModule('sum_golem', preview);
    expect((golem.effect + golem.detail).match(/军团名额/g)).toHaveLength(1);
    expect(golem.detail).toContain('还能召 2 只');
    expect(previewUpgradeModule('mod_pierce_chain', preview).effect).toContain('穿透 +2，连锁 +2');
  });

  it('distinguishes same-name gear and warns only for requested upgraded items', () => {
    const item: EquipmentItem = { uid: 'a', slot: 'shoes', rarity: 'green', iLvl: 4, rank: 0,
      locked: false, foundry: false, unextracted: false, baseStats: { armor: 6 }, affixes: [{ stat: 'moveSpeed', value: 0.2 }] };
    const items = [item, { ...item, uid: 'b', rank: 2 }];
    expect(resultItemSummary(item)).toContain('移动速度 +0.23 米/秒');
    expect(resultItemSummary(items[1])).not.toEqual(resultItemSummary(item));
    expect(salvageWarning(['a'], items)).toBe('');
    expect(salvageWarning(['a', 'b'], items)).toContain('1 件已强化装备，最高 +2');
  });

  it('keeps the actual two-rune bounds apart when face centers are only 30px apart', () => {
    const face = { x: 100, y: 100, width: 30, height: 40 };
    const face2 = { ...face, x: 130 };
    const size = { width: 42, height: 20 };
    const field = { x: 0, y: 0, width: 360, height: 400 };
    const a = auraSlot(face, size, field, [face])!;
    expect(a).not.toBeNull();
    const b = auraSlot(face2, size, field, [face, a, face2])!;
    expect(b).not.toBeNull();
    expect(intersects(a, b)).toBe(false);
    expect(auraSlot(face2, size, field, [field])).toBeNull();
  });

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
