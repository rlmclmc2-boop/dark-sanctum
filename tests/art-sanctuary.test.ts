import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isValidItem } from '../src/data/items';
import { createFreshSave } from '../src/systems/Defaults';
import { rollItem } from '../src/systems/LootSystem';
import { compileLinks, FIXED_STARTER } from '../src/systems/RuleCompiler';
import { sanctuaryAction } from '../src/systems/Sanctuary';
import { computeStats, itemBonuses } from '../src/systems/StatCalculator';
import type { ModuleId, ModuleInstance, SpellLink } from '../src/types/game';
import { autoArrangeLinks, describeSpellChanges, effectiveSpellElements, projectSpellReactions, SpellEditor } from '../src/ui/SpellEditor';
import { formatStat, formatStatDelta, type UIContext } from '../src/ui/shared';
import { componentColors, gearColor, primitiveColors, semanticColors } from '../src/ui/visualTokens';

type Role = keyof typeof semanticColors;

function luminance(role: Role) {
  const hex = primitiveColors[semanticColors[role]];
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe('圣所三层配色', () => {
  it('首屏样式和调色表逐层一致，神话装备使用渲染端的紫色', () => {
    const css = readFileSync('src/styles/dark-sanctum.css', 'utf8');
    const root = css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? '';
    const values = new Map(Array.from(root.matchAll(/--ds-([\w-]+):\s*([^;]+);/g), m => [m[1], m[2].trim()] as const));
    for (const [key, hex] of Object.entries(primitiveColors)) expect(values.get(key), key).toBe(hex);
    for (const layer of [semanticColors, componentColors]) {
      for (const [key, alias] of Object.entries(layer)) expect(values.get(key), key).toBe(`var(--ds-${alias})`);
    }
    expect(gearColor('rainbow')).toBe('var(--ds-gear-rainbow, #c96dff)');
  });

  it('正文、辅助和状态文字及主提交的渐变各端点都达到 AA 对比度', () => {
    function check(foreground: Role, background: Role) {
      const a = luminance(foreground);
      const b = luminance(background);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      expect(ratio, `${foreground} / ${background}`).toBeGreaterThanOrEqual(4.5);
    }
    const text: Role[] = ['text-primary', 'text-secondary', 'text-disabled', 'positive', 'crimson-text',
      'warning', 'rarity-white', 'rarity-green', 'rarity-blue', 'rarity-gold', 'rarity-rainbow'];
    for (const role of text) {
      check(role, 'surface-panel');
      check(role, 'surface-raised');
    }
    for (const stop of ['button-primary-bg', 'button-primary-light', 'button-primary-pressed'] as const) {
      check(componentColors['button-primary-fg'], componentColors[stop]);
    }
  });
});

describe('圣所装备读数', () => {
  it('区分绿鞋词条原值、品质加成后的实际移速和传奇鞋的一级携入值', () => {
    const shoes = rollItem({ slot: 'shoes', rarity: 'green', uid: 'boots', iLvl: 1 }, () => 0);
    shoes.affixes = [{ stat: 'moveSpeed', value: 0.2 }];
    expect(isValidItem(shoes)).toBe(true);
    const raw = shoes.affixes[0].value;
    const bonus = itemBonuses(shoes, 1, false).moveSpeed!;
    expect(formatStat('moveSpeed', raw)).toBe('0.20 米/秒');
    expect(formatStat('moveSpeed', bonus)).toBe('0.23 米/秒');
    expect(formatStatDelta('moveSpeed', raw, bonus)).toBe('+0.03 米/秒');
    const gold = rollItem({ slot: 'shoes', rarity: 'gold', uid: 'frost', iLvl: 1 }, () => 0.99);
    expect(gold.affixes.some(affix => affix.stat === 'moveSpeed')).toBe(false);
    const carried = itemBonuses(gold, 1, true).moveSpeed!;
    expect(formatStat('moveSpeed', carried)).toBe('0.20 米/秒');
  });

  it('普通八级护符从 +1 强化到 +2，精通显示 23 到 24，差额为 +1', () => {
    const save = createFreshSave();
    const amulet = rollItem({ slot: 'amulet', rarity: 'white', uid: 'amulet', iLvl: 8 }, () => 0);
    save.permanent.stash.push(amulet);
    Object.assign(save.permanent.currency, { gold: 200, shards: 10 });
    const action = { kind: 'enhance', uid: amulet.uid } as const;
    const once = sanctuaryAction(save, action);
    const twice = sanctuaryAction(once, action);
    const stat = 'elementalMastery';
    const before = itemBonuses(once.permanent.stash[0], 1, false)[stat]!;
    const after = itemBonuses(twice.permanent.stash[0], 1, false)[stat]!;
    expect([formatStat(stat, before), formatStat(stat, after)]).toEqual(['23', '24']);
    expect(formatStatDelta(stat, before, after)).toBe('+1');
    expect(formatStatDelta(stat, after, before)).toBe('-1');
    expect(twice.permanent.currency).toMatchObject({ gold: 0, shards: 0 });
  });

  it('差额按两端的显示精度计算，微量非零变化与完全相同分开显示', () => {
    expect(formatStatDelta('critChance', 0.01549, 0.01651)).toBe('+0.2%');
    expect(formatStatDelta('moveSpeed', 0.2, 0.204)).toBe('增加不足 0.01 米/秒');
    expect(formatStatDelta('moveSpeed', 0.2, 0.2)).toBe('0.00 米/秒');
  });
});

function matrix(...rows: ModuleId[][]): SpellLink[] {
  return Array.from({ length: Math.max(4, rows.length) }, (_, chain) => ({
    capacity: 5,
    slots: (rows[chain] ?? []).map((id, slot) => ({
      id, uid: chain === 0 && slot === 0 ? 'starter' : `${chain}-${slot}`,
    })),
  }));
}

describe('首格与非破坏性整理', () => {
  it('界面校验拒绝另一枚同名火球、其他核心、召唤和触发器占据免费首格', () => {
    const save = createFreshSave();
    const spells = new SpellEditor();
    const ctx: UIContext = {
      save, spells, run: null,
      hud: { sessionId: 'art-test', phase: 'sanctuary', stats: computeStats().combat } as UIContext['hud'],
      send() { throw new Error('只读预览不得发命令'); }, refresh() {}, resume() {}, settings() {},
    };
    expect(spells.resumeBlock(ctx)).toBeUndefined();
    for (const id of ['core_ember', 'core_rain', 'sum_turret', 'trig_hit', 'trig_cwdt'] as const) {
      save.permanent.starter[0].slots[0] = { id, uid: id === 'core_ember' ? 'copy' : 'starter' };
      expect(spells.resumeBlock(ctx), id).toContain('余烬火球');
    }
  });

  it('先遇到同名火球也只锁定免费实例，无右段的触发器仍可作为自选留在池中', () => {
    const copy: ModuleInstance = { uid: 'duplicate', id: 'core_ember' };
    const trigger: ModuleInstance = { uid: 'proc', id: 'trig_hit' };
    const save = createFreshSave();
    save.permanent.highestTorment = 3;
    save.permanent.meta.starter = 1;
    const capacities = save.permanent.starter.map(link => link.capacity);
    const arranged = autoArrangeLinks([copy, FIXED_STARTER], capacities);
    expect(arranged[0].slots[0]).toEqual({ uid: 'starter', id: 'core_ember' });
    expect(arranged.flatMap(link => link.slots)).toContainEqual(copy);
    const links = autoArrangeLinks([trigger, FIXED_STARTER], capacities);
    expect(links).toEqual(save.permanent.starter);
    const saved = sanctuaryAction(save, { kind: 'editLinks', links, pool: [trigger] });
    expect(saved.permanent.starterPool).toEqual([trigger]);
    for (const replacement of [copy, trigger]) {
      const illegal = structuredClone(links);
      illegal[0].slots[0] = replacement;
      expect(() => sanctuaryAction(save, { kind: 'editLinks', links: illegal, pool: [] })).toThrow(/余烬火球/);
    }
  });

  it('保留满阵所有段与召唤，不为新核心腾挪主链或改写原快照', () => {
    const links = matrix(['core_ember'], ['sum_turret'], ['core_rain'], ['sum_skelmage'], ['core_icelance']);
    for (const [index, link] of links.entries()) {
      while (link.slots.length < link.capacity) {
        link.slots.push({ uid: `focus-${index}-${link.slots.length}`, id: 'mod_focus' });
      }
    }
    const before = structuredClone(links);
    const modules: ModuleInstance[] = [{ uid: 'drop', id: 'core_meteor' }, ...links.flatMap(l => l.slots)];
    const arranged = autoArrangeLinks(modules, links.map(l => l.capacity), {}, {}, links);
    expect(compileLinks(arranged, {}, { lockedRootUid: 'starter', owned: modules }).ok).toBe(true);
    expect(arranged).toEqual(before);
    expect(links).toEqual(before);
  });

  it('每个可放位置都会失去蒸发时，自动整理保留原阵并把寒冰转化留在池中', () => {
    const before = matrix(['core_ember'], ['core_rain']);
    const modules: ModuleInstance[] = [...before.flatMap(l => l.slots), { uid: 'ice', id: 'mod_cryo' }];
    const after = autoArrangeLinks(modules, before.map(l => l.capacity), {}, {}, before);
    expect(projectSpellReactions(after)).toEqual(['蒸发']);
    expect(after).toEqual(before);
    const used = new Set(after.flatMap(l => l.slots.map(m => m.uid)));
    expect(modules.filter(m => !used.has(m.uid))).toEqual([{ uid: 'ice', id: 'mod_cryo' }]);
  });

  it('整理摘要逐项交代撤下的召唤、换入的法术、主链和反应得失', () => {
    const before = matrix(['core_ember'], ['sum_turret'], ['core_icelance']);
    const after = structuredClone(before);
    after[1].slots = [{ uid: 'new-water', id: 'core_tidebolt' }];
    const summary = describeSpellChanges(before, after).join('\n');
    expect(summary).toMatch(/换出.*第 2 链第 1 格.*召唤.*魔导炮台/);
    expect(summary).toMatch(/换入.*第 2 链第 1 格.*潮汐水弹/);
    expect(summary).toMatch(/第 2 链主技.*魔导炮台.*潮汐水弹/);
    expect(summary).toMatch(/失去反应.*超载.*超导/);
    expect(summary).toMatch(/新增反应.*蒸发.*冻结/);
    expect(summary).not.toContain('融化');
    after[3].slots = [{ uid: 'new-meteor', id: 'core_meteor' }];
    const additions = describeSpellChanges(before, after).filter(line => line.startsWith('换入'));
    expect(additions).toHaveLength(2);
    expect(additions[0]).toContain('第 2 链');
    expect(additions[1]).toContain('第 4 链');
  });
});

describe('有效段反应预览', () => {
  it('同一段最终只取最右转化，火球转水再转冰不会自行冻结或融化', () => {
    const links = matrix(['core_ember', 'mod_hydro', 'mod_cryo']);
    expect(effectiveSpellElements(links)).toEqual(new Set(['ice']));
    expect(projectSpellReactions(links)).toEqual([]);
  });

  it('唯一水源转冰后剔除冻结和蒸发，另加水段才恢复冻结', () => {
    const links = matrix(['core_ember'], ['core_rain', 'mod_cryo']);
    expect(projectSpellReactions(links)).toEqual(['融化']);
    links[2].slots.push({ uid: 'water', id: 'core_tidebolt' });
    expect(new Set(projectSpellReactions(links))).toEqual(new Set(['蒸发', '融化', '冻结']));
  });

  it('计入触发器右段和召唤最终输入，排除零附着与已覆盖的原元素', () => {
    const links = matrix(['core_ember', 'mod_hydro', 'trig_hit', 'sum_turret', 'mod_cryo']);
    expect(compileLinks(links).ok).toBe(true);
    expect(effectiveSpellElements(links)).toEqual(new Set(['water', 'ice']));
    expect(projectSpellReactions(links)).toEqual(['冻结']);
    links[1].slots.push({ uid: 'heavy', id: 'core_gravity' });
    expect(effectiveSpellElements(links)).toEqual(new Set(['water', 'ice']));
    expect(new Set(projectSpellReactions(links))).toEqual(new Set(['冻结', '碎冰']));
  });

  it('反应触发器的右段不能为自己提供首个反应，独立水源可激活它', () => {
    const links = matrix(['core_ember', 'trig_reaction', 'core_icelance']);
    expect(compileLinks(links).ok).toBe(true);
    expect(projectSpellReactions(links)).toEqual([]);
    links[1].slots.push({ uid: 'rain', id: 'core_rain' });
    expect(new Set(projectSpellReactions(links))).toEqual(new Set(['蒸发', '融化', '冻结']));
    expect(projectSpellReactions(links, { leg_triune: true })).toContain('极热冰爆');
  });
});
