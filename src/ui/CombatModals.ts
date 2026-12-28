import {
  AFFIX_POOL, ARENAS, BOSS_DEFS, BOSS_ORDER, DUO_BOONS, EQUIP_SLOTS, LEGENDARIES, MODULE_BY_ID, PET_DEFS, isSpecial, slotFor,
} from '../data';
import { compileLinks, duoEligible, rootCooldownTicks, triggerTicks, type BoundSegment, type Compilation } from '../systems/RuleCompiler';
import { itemBonuses } from '../systems/StatCalculator';
import type {
  DeepReadonly, DuoId, Element, EquipmentItem, EquipSlot, GameSettings, HudSnapshot, ModuleId, PetId,
  ModuleInstance, RaidRecap, RuleOverrides, SaveDataV2, StatKey, UpgradeChoice, VolatileRaid,
} from '../types/game';
import { elementOfModule, reactionHintsForElement } from './SpellEditor';
import { pickupHistory } from './HudOverlay';
import {
  button, el, formatStat, icon, itemFlags, itemName, moduleIcon, rarityName, segments, slotName, statName,
  type UIContext,
} from './shared';

type Item = DeepReadonly<EquipmentItem>;
type Tab = 'links' | 'bag' | 'pet';
type Choice = DeepReadonly<UpgradeChoice>;
type Saved = DeepReadonly<SaveDataV2>;
const tabs: Tab[] = ['links', 'bag', 'pet'];
const torment = ['', 'I', 'II', 'III', 'IV', 'V', 'VI'];
const tierName = (n: number) => '折磨 ' + torment[n];
const label = (item: Item) => (item.legendaryId ? rarityName(item.rarity) + ' ' + slotName(item.slot) + ' ' : '')
  + itemName(item) + ' +' + item.rank;
const clock = (seconds: number) => [Math.floor(seconds / 60), Math.floor(seconds % 60)]
  .map(n => String(n).padStart(2, '0')).join(':');
const heading = (text: string) => el('h3', 'ds-dialog-heading', text);
const note = (text: string) => el('p', 'ds-muted', text);
const equipSlot = (hud: HudSnapshot, item: Item) => EQUIP_SLOTS.find(s => hud.equipped[s] === item.uid);
const shortLandscape = '(orientation: landscape) and (max-height: 500px)';
const portrait = () => matchMedia('(max-width: 899px)').matches && !matchMedia(shortLandscape).matches;

function key<T extends HTMLElement>(node: T, id: string): T {
  node.dataset.key = id;
  return node;
}

/** UIManager focuses this node when the dialog first opens. */
function autofocus<T extends HTMLElement>(node: T): T {
  node.dataset.autofocus = 'true';
  return node;
}

function column(id: string) {
  const node = el('section', 'ds-dialog-column');
  node.dataset.scroll = id;
  return node;
}

function dialog(name: string, type: string, ...children: HTMLElement[]) {
  const panel = el('section', 'ds-dialog-panel ds-dialog-' + type, ...children);
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', name);
  panel.tabIndex = -1;
  return el('div', 'ds-dialog-layer', panel);
}

function smallDialog(title: string, message: string, ...actions: (HTMLElement | null)[]) {
  const body = column('notice');
  body.append(el('h2', '', title), note(message));
  return dialog(title, 'notice', body, el('footer', 'ds-dialog-actions', ...actions));
}

function recovery(ctx: UIContext) {
  const { phase, recoveryState: state } = ctx.hud;
  const reload = (name: string) => button(name, () => window.location.reload(), 'ds-primary');
  if (state?.mode === 'future') return smallDialog('存档版本高于当前客户端',
    '已进入只读保护。请更新游戏后重新检测，原始存档不会被覆盖。', reload('重新检测'));
  if (state?.mode === 'inaccessible') {
    const preview = el('input');
    preview.type = 'range';
    preview.min = '0';
    preview.max = '100';
    preview.value = String(Math.round((ctx.save?.settings.masterVolume ?? 0.8) * 100));
    preview.onchange = () => ctx.send('previewVolume', { volume: preview.valueAsNumber / 100 });
    return smallDialog('无法访问本地存储',
      '尚未确认写入。请释放设备空间或开启站点存储权限后重试。',
      el('label', 'ds-volume-preview', '仅预览总音量', preview), reload('重试读取'));
  }
  if (phase === 'readonly') {
    const banner = el('h2', 'ds-readonly', icon('lock'), '存档处于只读模式');
    banner.setAttribute('role', 'status');
    return dialog('存档处于只读模式', 'notice',
      el('div', 'ds-dialog-column', banner,
        note('未取得存档写入权限。请关闭占用存档的其他标签页后重试。'),
        note('本页不会自动结算、恢复或覆盖进度。')),
      el('footer', 'ds-dialog-actions', reload('重新检测写入锁')));
  }
  if (!state) return phase === 'boot'
    ? smallDialog('正在校验本地存档', '正在读取已保存的进度。')
    : smallDialog('未能读取存档', '尚未确认写入，原始数据没有被覆盖。', reload('重试读取'));
  const missing = state.mode === 'missing';
  // A first run has no progress to lose, so it needs no confirmation. Overwriting keeps the full warning.
  const create = button('新建存档', () => missing ? ctx.send('newSave', { confirmed: true }) : ctx.send('newSave', { confirmed: true }, {
    title: '新建存档', confirm: '确认新建', lines: ['将放弃原有进度，从初始圣所重新开始。此操作无法撤销。'],
  }), !missing && state.canRecover ? 'ds-secondary' : 'ds-primary', state.canCreate ? undefined : '当前无法新建存档');
  if (missing) return smallDialog('尚无存档', '新建存档后即可进入圣所。', autofocus(create));
  const title = state.mode === 'recovery' ? '主存档缺失' : '存档校验失败';
  const message = '已保留原始数据，尚未覆盖。' + (state.canRecover ? '可恢复最近一次校验通过的备份。' : '未找到可用备份。');
  const summary = button('导出故障摘要', () => {
    const link = el('a');
    link.href = URL.createObjectURL(new Blob([title + '\n' + message], { type: 'text/plain;charset=utf-8' }));
    link.download = '暗黑圣所存档故障.txt';
    link.click();
    requestAnimationFrame(() => URL.revokeObjectURL(link.href));
  }, 'ds-quiet');
  const restore = button('恢复备份', () => ctx.send('recover', { confirmed: true }, {
    title: '恢复备份', lines: ['将用最近一次校验通过的备份恢复进度。之后未保存的变更无法找回。'], confirm: '确认恢复',
  }), state.canRecover ? 'ds-primary' : 'ds-secondary', state.canRecover ? undefined : '没有校验通过的备份');
  // The destructive new save never takes default focus.
  autofocus(state.canRecover ? restore : summary);
  return smallDialog(title, message, summary, create, restore);
}

const duoEffects: Record<DuoId, string> = {
  duo_thermal: '融化时发射三向冰弹',
  duo_stormlegion: '感电跳跃使全军攻速提高 15%，最多 5 层',
  duo_resonance: '法师暴击使仆从剩余攻击时间缩短 35%',
  duo_shrapnel: '自爆灵引爆后射出六向弹幕',
  duo_aftershock: '超载 0.4 秒后追加 60% 伤害的余震',
  duo_permafrost: '击杀冻结目标后留下减速水潭',
};
const requirements = {
  fire: '火元素段', water: '水元素段', ice: '冰元素段', lightning: '雷元素段', summon: '召唤段',
  trigger: '已绑定触发器', sum_imp: '影蚀自爆灵', projectileOrMultishot: '实体弹核心或已绑定多重',
};

function equippedRules(ctx: UIContext) {
  const { hud, save, run } = ctx;
  const raid = save?.activeRaid;
  const rules: RuleOverrides = {};
  for (const item of [...(run?.items ?? []), ...[...(raid?.bringIn ?? []), ...(raid?.protected ?? [])].map(e => e.item)]) {
    if (item.legendaryId && equipSlot(hud, item)) rules[item.legendaryId] = true;
  }
  return rules;
}

function duoDetails(ctx: UIContext, id: DuoId) {
  const { hud, save } = ctx;
  const compiled = compileLinks(hud.links.map(link => ({ ...link, slots: [...link.slots] })), equippedRules(ctx));
  const def = DUO_BOONS.find(d => d.id === id)!;
  const studied = save ? !!save.permanent.meta.duo : true;
  const active = duoEligible(id, compiled, studied);
  const segments = compiled.chains.flatMap(c => c.segments);
  const conditions = def.requires.map((requirement, i) => {
    let present: boolean;
    switch (requirement) {
      case 'trigger': present = compiled.chains.some(c => c.bindings.length); break;
      case 'summon': present = segments.some(s => s.spell.kind === 'summon'); break;
      case 'sum_imp': present = segments.some(s => s.spell.id === requirement); break;
      case 'projectileOrMultishot': present = segments.some(s =>
        (s.spell.kind === 'core' && !!s.spell.projectileSpeed) || s.modifiers.some(m => m.id === 'mod_multishot')); break;
      default: present = segments.some(s => s.element === requirement);
    }
    return (i ? '前置 B ' : '前置 A ') + requirements[requirement] + (present ? ' 已绑定' : ' 缺失');
  });
  return el('div', 'ds-duo-detail',
    el('strong', active ? 'ds-boon-ready' : 'ds-danger', def.name, active ? '　前置生效中' : '　已休眠'),
    el('p', '', conditions.join('　')), !studied && note('尚未解锁双重机制研习。'),
    note('前置失效时取消后续触发与增益，重新绑定后恢复，不会重置冷却。'));
}

const elemNames: Record<Element, string> = { fire: '火', water: '水', ice: '冰', lightning: '雷' };
const compactNumber = (n: number) => Number(n.toFixed(2));
type UpgradeHud = Pick<HudSnapshot, 'links' | 'stats' | 'minionCount' | 'minionCap'>;
type UpgradePreview = { effect: string; detail: string; reactions: string[] };

/** A spell behind a reaction trigger cannot provide the element needed to start that trigger. */
function reachableElements(compiled: Compilation) {
  const reachable = new Map<string, Element | null>();
  if (!compiled.ok) return reachable;
  let size;
  do {
    size = reachable.size;
    for (const chain of compiled.chains) for (const segment of chain.segments) {
      if (reachable.has(segment.uid)) continue;
      const binding = chain.bindings.find(b => !b.loop && b.right === segment.uid);
      if (binding?.left) {
        if (!reachable.has(binding.left)) continue;
        if (binding.def.id === 'trig_reaction') {
          const left = reachable.get(binding.left);
          if (!left || ![...reachable.values()].some(e => e && e !== left)) continue;
        }
      }
      reachable.set(segment.uid, segment.units > 0 ? segment.element : null);
    }
  } while (size !== reachable.size);
  return reachable;
}

function modifierGain(before: BoundSegment, after: BoundSegment) {
  const gains: string[] = [];
  const count = after.spell.kind === 'summon' ? '召唤数' : after.spell.projectileSpeed ? '弹数'
    : after.spell.shape === 'orbit' ? '光刃' : after.spell.shape === 'arc' ? '起弧' : '落点';
  for (const [field, name, ratio] of [
    ['count', count], ['pierces', '穿透'], ['chains', '连锁'], ['extraPulses', '追加脉冲'],
    ['damageBonus', '伤害加成', true], ['radiusBonus', '半径加成', true], ['mastery', '精通'],
    ['critBonus', '暴击率', true], ['castSpeed', '施速', true], ['minionSpeed', '仆从攻速', true],
    ['chargeSpeed', '冲锋速度', true], ['minionHp', '仆从生命', true],
  ] as const) {
    const delta = after[field] - before[field];
    if (delta) gains.push(name + (delta > 0 ? ' +' : '') + (ratio ? compactNumber(delta * 100) + '%' : delta));
  }
  if (after.damageFactor !== before.damageFactor) gains.push('单击伤害 ×' + compactNumber(after.damageFactor / before.damageFactor));
  if (after.durationTicks !== before.durationTicks) gains.push('持续 ' + compactNumber(after.durationTicks / 60) + ' 秒');
  return gains.join('，');
}

/** Try a legal insertion without changing the committed layout or consuming an instance. */
export function previewUpgradeModule(id: ModuleId, hud: UpgradeHud, rules: RuleOverrides = {},
  pool: readonly ModuleInstance[] = []): UpgradePreview {
  const def = MODULE_BY_ID[id];
  const links = hud.links.map(link => ({ ...link, slots: [...link.slots] }));
  const stats = hud.stats;
  const previous = compileLinks(links, rules);
  const compiled = compileLinks(links, rules, { stats, previous });
  const trial = { uid: 'upgrade-preview', id };
  const insert = (chain: number, slot: number, ...entries: ModuleInstance[]) => {
    const candidate = links.map(link => ({ ...link, slots: [...link.slots] }));
    candidate[chain].slots.splice(slot, 0, ...entries);
    return compileLinks(candidate, rules, { stats, previous: compiled });
  };
  const hints = (result: Compilation, uid: string) => {
    const reachable = reachableElements(result);
    const element = reachable.get(uid);
    reachable.delete(uid);
    return element ? reactionHintsForElement(element, [...reachable.values()].filter((e): e is Element => !!e))
      .map(r => r.name) : [];
  };
  const inPool = pool.filter(m => ['core', 'summon'].includes(MODULE_BY_ID[m.id].kind));
  if (def.kind === 'trigger') {
    const chance = Math.round((def.chance + (id === 'trig_hit' ? stats.triggerChance : 0)) * 1e9) / 1e9;
    const whole = Math.floor(chance);
    const probability = chance <= 1 ? '触发率 ' + compactNumber(chance * 100) + '%'
      : '必发 ' + whole + ' 次' + (chance > whole ? '，另有 ' + compactNumber((chance - whole) * 100) + '% 再发一次' : '');
    const effect = probability + '　右段 ×' + def.multiplier;
    const condition = id === 'trig_cwdt' ? '实损累计达生命上限 15%' : id === 'trig_minion' ? '仆从每第 3 击或暴击'
      : id === 'trig_reaction' ? '创建反应' : def.name;
    const bound = compiled.chains.flatMap(c => c.segments);
    let placement = id === 'trig_minion' && !bound.some(s => s.spell.kind === 'summon')
      ? '需左侧召唤与右侧法术' : !inPool.length && bound.length < 2 ? '暂不能直接接上，还缺 1 门可用法术'
        : '需腾出相邻格或重新编排已有法术';
    for (const [i, link] of links.entries()) {
      if (link.slots.length >= link.capacity) continue;
      const slot = id === 'trig_cwdt' ? 0 : link.slots.length;
      if (insert(i, slot, trial).ok) {
        placement = '可放第 ' + (i + 1) + ' 链' + (id === 'trig_cwdt' ? '首格' : '末尾，回指首段');
        break;
      }
      const right = inPool[0];
      const pair = right && insert(i, slot, trial, right);
      if (pair?.ok) {
        placement = '第 ' + (i + 1) + ' 链可接池中的' + MODULE_BY_ID[right.id].name
          + (id === 'trig_reaction' && !reachableElements(pair).has(right.uid) ? '，还需另一段不同元素先触发反应' : '');
        break;
      }
    }
    return { effect, detail: condition + '时触发，间隔 ' + compactNumber(triggerTicks(def.id, stats.triggerCdr) / 60)
      + ' 秒。' + placement + '。', reactions: [] };
  }
  if (def.kind === 'modifier') {
    for (const [i, chain] of compiled.chains.entries()) {
      const link = links[i];
      if (link.slots.length >= link.capacity) continue;
      for (const before of chain.segments) {
        const slot = link.slots.findIndex(m => m.uid === before.uid) + 1 + before.modifiers.length;
        const projected = insert(i, slot, trial);
        if (!projected.ok) continue;
        const after = projected.chains[i]?.segments.find(s => s.uid === before.uid);
        if (!after) continue;
        const reactions = def.convert ? hints(projected, after.uid) : [];
        const gains = modifierGain(before, after);
        const conversion = def.convert ? '转为' + elemNames[def.convert] + '元素' : '';
        const missing = def.convert && !reactions.length ? '还需另一段不同元素的法术才能反应。' : '';
        const target = '第 ' + (i + 1) + ' 链的' + before.spell.name;
        return { effect: conversion || gains.split('，').slice(0, 2).join('，'),
          detail: '装入' + target + '后，' + [conversion, gains].filter(Boolean).join('，') + '。' + missing, reactions };
      }
    }
    const effect = def.convert ? '转为' + elemNames[def.convert] + '元素' : ({
      mod_multishot: '增加弹数、落点或召唤数', mod_pierce_chain: '追加穿透、脉冲或连锁',
      mod_expand: '扩大作用范围', mod_focus: '提高伤害与精通',
    } as Partial<Record<ModuleId, string>>)[id]!;
    return { effect, detail: '暂无合适位置，需在兼容且未达上限的法术后腾出一格。', reactions: [] };
  }
  const damage = Math.round((def.flatDamage + stats.spellPower * def.spellRatio)
    * (def.kind === 'summon' ? 1 + stats.minionDamage : 1));
  const measure = def.id === 'core_chainlightning' ? '跳距' : def.id === 'core_orbitblades' ? '刃半径'
    : def.radius ? '半径' : '射程';
  const distance = def.radius || def.kind === 'summon'
    ? (def.radius ?? def.range) * Math.sqrt(1 + stats.areaBonus) : def.range;
  const effect = (def.id === 'core_rain' ? '每跳' : '每击') + '约 ' + damage + '　' + measure + ' ' + compactNumber(distance) + ' 米';
  const description = ({
    core_ember: '接触时爆炸', core_meteor: '延迟 0.5 秒重击密集敌群', core_tidebolt: '天生穿透 1 次',
    core_rain: '每 0.5 秒降雨一次，共 7 次并减速', core_icelance: '暴击率提高 15 个百分点',
    core_frostnova: '减速 50%，持续 3 秒', core_chainlightning: '天生再跳 3 次，优先潮湿目标',
    core_thunderpillar: '延迟 0.3 秒范围重击', core_orbitblades: '双刃环绕 4 秒', core_gravity: '牵引 1.8 秒后重击并扩散元素',
    sum_skelmage: '远程雷击', sum_golem: '嘲讽并砸地', sum_turret: '固定炮台持续 22 秒', sum_imp: '贴身自爆',
  })[def.id];
  const cd = compactNumber(rootCooldownTicks(def.cooldown, stats.cooldownReduction, stats.castSpeed) / 60);
  const cost = def.kind === 'summon' ? '每只占 ' + def.cost + ' 编制，当前还能召 '
    + Math.max(0, Math.floor((hud.minionCap - hud.minionCount) / def.cost)) + ' 只。' : '';
  const empty = links.findIndex(link => !link.slots.length);
  const projected = empty >= 0 ? insert(empty, 0, trial) : undefined;
  const placement = projected?.ok ? '可放第 ' + (empty + 1) + ' 链首格。' : '需腾出一条链或接在触发器后。';
  const reactions = projected?.ok ? hints(projected, trial.uid) : [];
  return { effect, detail: description + '，主动冷却 ' + cd + ' 秒。' + cost + placement + '按当前属性估算，未计暴击和敌人减伤。', reactions };
}

function choiceContent(choice: Choice, moduleEffect?: string) {
  switch (choice.kind) {
    case 'module': return { glyph: moduleIcon(choice.id), name: choice.id === 'trig_kill' ? '击杀触发' : MODULE_BY_ID[choice.id].name, effect: moduleEffect };
    case 'duo': return { glyph: icon('duo'), name: DUO_BOONS.find(d => d.id === choice.id)!.name, effect: duoEffects[choice.id] };
    case 'expand': return { glyph: icon('soul'), name: '铭刻扩展', effect: '第 ' + (choice.chain + 1) + ' 链增加一格' };
    case 'stat': return { glyph: icon(({ maxHp: 'clothes', armor: 'shoes', spellPower: 'weapon', elementalMastery: 'amulet' })[choice.stat]),
      name: statName(choice.stat) + ' +' + choice.value, effect: '本局有效' };
  }
}

function tutorialSkip(ctx: UIContext) {
  const { active, skipped, completed } = ctx.hud.tutorial;
  if (!active || skipped || completed) return null;
  return key(button('跳过引导', () => ctx.send('tutorial', { action: 'skip' }), 'ds-quiet ds-skip-tutorial'), 'skip-tutorial');
}

function levelUp(ctx: UIContext, index: number, select: (index: number) => void, acquired: () => void) {
  const offer = ctx.hud.levelUpOffer;
  const skip = tutorialSkip(ctx);
  if (!offer?.choices.length) return smallDialog('正在读取升级选择', '本局已暂停。',
    skip, button('重新读取', () => ctx.send('inspect'), 'ds-secondary'));
  const { offerId, generation, choices, rerollsLeft, bansLeft } = offer;
  const current = choices[index];
  const payload = { offerId, generation };
  const choose = () => {
    if (current) ctx.send('choose', { ...payload, index }, undefined, current.kind === 'module' ? acquired : undefined);
  };
  const cards = el('div', 'ds-upgrade-grid');
  cards.dataset.count = String(choices.length);
  cards.dataset.scroll = 'upgrade-list';
  cards.setAttribute('role', 'group');
  cards.setAttribute('aria-label', '选择本局强化');
  const rules = equippedRules(ctx);
  const descriptions = choices.map(choice => {
    const preview = choice.kind === 'module' ? previewUpgradeModule(choice.id, ctx.hud, rules, ctx.run?.pool) : undefined;
    return { ...choiceContent(choice, preview?.effect), preview };
  });
  choices.forEach((choice, i) => {
    const { name, effect, glyph, preview } = descriptions[i];
    const picked = i === index;
    const card = key(button('', () => { if (!picked) select(i); }, 'ds-upgrade-option'), 'offer-' + i);
    card.setAttribute('aria-pressed', String(picked));
    card.setAttribute('aria-keyshortcuts', String(i + 1));
    const elem = choice.kind === 'module' ? elementOfModule(choice.id) : null;
    const badge = elem ? el('span', 'ds-el-badge', elemNames[elem]) : null;
    if (badge && elem) badge.dataset.element = elem;
    card.append(el('span', 'ds-upgrade-symbol', glyph, choice.kind === 'duo' && '双重机制'),
      el('strong', '', badge, badge ? ' ' : '', name), el('span', 'ds-upgrade-effect', effect));
    if (preview?.reactions.length) card.append(el('span', 'ds-upgrade-rx', '编入后可触发 ' + preview.reactions.join('、')));
    cards.append(card);
  });
  const detail = column('upgrade-detail');
  detail.dataset.scroll = 'upgrade-detail-' + offerId + '-' + generation + '-' + index;
  detail.setAttribute('aria-live', 'polite');
  detail.tabIndex = 0;
  if (!current) detail.append(note('点选卡片或按数字键 1 至 ' + choices.length + ' 查看详情，再用下方按钮确认。'));
  else if (current.kind === 'duo') detail.append(duoDetails(ctx, current.id));
  else if (current.kind === 'expand') {
    const capacity = ctx.hud.links[current.chain]?.capacity;
    detail.append(note('第 ' + (current.chain + 1) + ' 链容量 ' + capacity + ' → ' + (capacity + 1) + ' 格，仅本局有效。'));
  } else if (current.kind === 'stat') {
    const value = ctx.hud.stats[current.stat];
    const purpose = { maxHp: '提高可承受的伤害', armor: '降低受到的直接伤害',
      spellPower: '增强法术与仆从攻击', elementalMastery: '提高增幅与剧变反应伤害' };
    detail.append(note(statName(current.stat) + '　' + compactNumber(value) + ' → ' + compactNumber(value + current.value)
      + '。' + purpose[current.stat] + '。'));
  } else {
    const { preview, name } = descriptions[index];
    detail.append(el('p', '', preview!.detail), note(name + '先进入本局组件池，暂停编入后才生效。'));
  }
  const meta = ctx.save?.permanent.meta;
  const canReroll = (meta?.reroll ?? 0) > 0 || ctx.hud.utility.rerolls > 0 || rerollsLeft > 0;
  const canBan = (meta?.ban ?? 0) > 0 || ctx.hud.utility.bans > 0 || bansLeft > 0;
  const starter = current?.kind === 'module' && current.id === 'core_ember';
  const banReason = starter ? '余烬火球不可禁用' : !bansLeft ? '本局禁用次数已用尽' : current?.kind !== 'module'
    ? '只能禁用普通模块' : '';
  const rerollReason = rerollsLeft ? '' : '本局重随次数已用尽';
  const confirm = !current ? '请先选择' : current.kind === 'expand' ? '扩展第 ' + (current.chain + 1) + ' 链'
    : (current.kind === 'module' ? '获得' : '选择 ') + descriptions[index].name;
  const reroll = canReroll ? button('重随 ' + rerollsLeft, () => ctx.send('reroll', payload), 'ds-secondary', rerollReason) : null;
  if (reroll && !rerollReason) reroll.setAttribute('aria-description', '重随保留双重机制。');
  const ban = canBan ? button('禁用 ' + bansLeft, () => ctx.send('ban', { ...payload, index }), 'ds-secondary', banReason) : null;
  if (ban && !banReason) ban.setAttribute('aria-description', '禁用后立即替换，本局不再抽到此模块。');
  if (starter || (canBan && current && banReason)) detail.prepend(el('p', 'ds-warning', banReason));
  const locked = [!canReroll && '重随', !canBan && '禁用'].filter(Boolean);
  const submit = key(button(confirm, choose, 'ds-primary', current ? '' : '先选中一张卡片'), 'choose');
  submit.disabled = !current;
  return dialog('升级选择', 'upgrade',
    el('header', 'ds-dialog-head', el('h2', '', '升级选择'), el('span', 'ds-muted', '等级 ', offer.level,
      '　待选 ', offer.remainingLevelUps, ' 次'), skip), cards, detail,
    el('footer', 'ds-dialog-actions',
      locked.length ? el('span', 'ds-muted', '在星图解锁' + locked.join('与')) : null, reroll, ban, submit));
}

function stats(item: Item, level: number, carried: boolean) {
  return itemBonuses({ ...item, affixes: [...item.affixes] }, level, carried);
}

function gearValue(field: StatKey, value: number) {
  return field === 'moveSpeed' ? value.toFixed(2) + ' 米/秒' : formatStat(field, value);
}

function gearDelta(field: StatKey, before: number, after: number) {
  const scale = field === 'moveSpeed' ? 100 : AFFIX_POOL.some(a => a.stat === field && a.kind === 'ratio') ? 1000 : 1;
  const displayed = (n: number) => Math.round((n + n * Number.EPSILON) * scale);
  const delta = (displayed(after) - displayed(before)) / scale;
  if (!delta && before !== after) return (after > before ? '增加不足 ' : '减少不足 ') + gearValue(field, 1 / scale);
  return (delta > 0 ? '+' : '') + gearValue(field, delta);
}

function amounts(item: Item, level: number, carried: boolean, equipped?: Item, equippedCarried = false) {
  const full = stats(item, level, false);
  const projected = stats(item, level, carried);
  const current = equipped ? stats(equipped, level, equippedCarried) : undefined;
  const list = el('div', 'ds-gear-stats');
  list.append(el('div', '', '属性', el('span', '', '原值'), el('span', '', '本局'), current && el('span', '', '换装差')));
  const fields = new Set([...Object.keys(full), ...Object.keys(current ?? {})] as StatKey[]);
  for (const field of fields) {
    const format = (n: number) => gearValue(field, n);
    const delta = (projected[field] ?? 0) - (current?.[field] ?? 0);
    list.append(el('div', '', statName(field), el('span', '', format(full[field] ?? 0)),
      el('span', '', format(projected[field] ?? 0)), current && el('span', delta < 0 ? 'ds-danger' : 'ds-boon-ready',
        gearDelta(field, current[field] ?? 0, projected[field] ?? 0))));
  }
  return list;
}

function changeGear(ctx: UIContext, target: EquipSlot, item: Item, current?: Item) {
  const equip = item.uid !== current?.uid;
  const action = equip ? '穿戴' : '卸下';
  const payload = equip ? { uid: item.uid, slot: target } : { slot: target };
  const removal = current?.legendaryId;
  const consequence = removal === 'leg_foundry' ? '会立即取消融合引导并解散在场星界巨像，召唤材料不会返还。'
    : removal === 'leg_mobius' ? '未执行的回放将取消，末端回指触发器会退回组件池。'
    : removal === 'leg_triune' ? '将清除三相天灾的元素记录。'
    : removal === 'leg_froststep' ? '在场冰影会立即消散。' : '';
  const confirm = consequence && current ? { title: '卸下' + itemName(current), confirm: '确认' + action,
    lines: [slotName(target) + '　' + action + label(item), consequence] } : undefined;
  ctx.send(equip ? 'equip' : 'unequip', confirm ? { ...payload, confirmed: true } : payload, confirm);
}

const petBonus: Record<PetId, string> = {
  'pet-4': '拾取半径增加 1.5 米，经验加成提高 10%。',
  'pet-0': '搜索半径 16 米，移速每秒 10.5 米，另可拾取白绿蓝装备。满包时不替换。',
  'pet-1': '装备寻获率提高 15%。',
  'pet-3': '行囊增加 8 格，上限 38 格。',
  'pet-2': '可存入一件未穿戴的白绿蓝装备。存入后腾出一格，阵亡仍然保留。',
  'pet-5': '每局可护送一次，选择 1 至 3 件未穿戴的白绿蓝装备。护送途中阵亡会失去这些装备。',
};

function petView(ctx: UIContext, picked: Set<string>) {
  const left = column('pet');
  const right = column('pet-detail');
  const raid = ctx.save?.activeRaid;
  const run = ctx.run;
  if (!raid || !run) {
    left.append(note('正在读取本局宠物。'));
    return { left, right };
  }
  const pet = PET_DEFS[raid.petId];
  left.append(heading(pet.name), el('p', '', petBonus[pet.id]), note('出征期间无法更换宠物。'));
  const pouch = raid.protected.find(e => e.reason === 'bag');
  const escorted = raid.protected.filter(e => e.reason === 'escort');
  if (pet.secureSlots && pouch) {
    const reason = ctx.hud.bagCount >= ctx.hud.bagCapacity ? '行囊已满，取回还需 1 格。' : '';
    right.append(heading('安全袋'), el('p', '', label(pouch.item)), itemFlags(pouch.item),
      reason ? note(reason) : note('取回行囊后将失去保护。'),
      button('取回装备', () => ctx.send('bagTake', { uid: pouch.item.uid }, {
        title: '取回安全袋装备', confirm: '确认取回', lines: [label(pouch.item), '移回行囊将撤销保护，若本局阵亡会失去这件装备。'],
      }), 'ds-secondary', reason));
  } else if (pet.escortSlots && (run.escort || escorted.length)) {
    right.append(heading(run.escort ? '护送中' : '护送已完成'));
    if (run.escort) {
      for (const item of run.items.filter(i => run.escort!.uids.includes(i.uid))) right.append(el('p', '', label(item)));
      right.append(note('还需继续战斗 ' + (Math.max(0, run.escort.dueTick - run.tick) / 60).toFixed(1) + ' 秒，暂停期间不计时。'));
    } else {
      for (const entry of escorted) right.append(el('p', '', label(entry.item)));
      right.append(note('装备已经受到保护，本局护送次数已用完。'));
    }
  } else if (pet.escortSlots || pet.secureSlots) {
    const choices = run.items.filter(i => !isSpecial(i.rarity) && !equipSlot(ctx.hud, i) && !run.escort?.uids.includes(i.uid));
    const selected = choices.filter(i => picked.has(i.uid));
    const limit = pet.escortSlots || pet.secureSlots;
    left.append(heading('可选装备'));
    if (!choices.length) left.append(note('暂无未穿戴的白绿蓝装备。'));
    for (const item of choices) {
      const active = picked.has(item.uid);
      const row = key(button(label(item), () => {
        if (limit === 1) picked.clear();
        if (active) picked.delete(item.uid);
        else picked.add(item.uid);
        ctx.refresh();
      }, 'ds-pack-row', !active && limit > 1 && selected.length >= limit ? '已选满 3 件' : undefined), 'pet-' + item.uid);
      row.setAttribute('aria-pressed', String(active));
      row.prepend(icon(item.slot));
      left.append(row);
    }
    right.append(heading(pet.secureSlots ? '安全袋' : '护送装备'), note('已选 ' + selected.length + '/' + limit + ' 件'));
    selected.forEach(item => right.append(el('p', '', label(item))));
    if (pet.secureSlots) {
      right.append(button('存入安全袋', () => ctx.send('bagStore', { uid: selected[0].uid }, undefined, () => picked.clear()),
        'ds-secondary', selected.length ? '' : '请选择一件装备'));
    } else {
      right.append(note('原格将锁定，继续战斗满 10 秒后才腾格并获得保护。'),
        button('开始护送', () => ctx.send('escort', { uids: selected.map(i => i.uid) }, {
          title: '灵森小鹿护送', confirm: '确认护送',
          lines: ['共 ' + selected.length + ' 件', ...selected.map(label),
            '每局仅限一次。原格将锁定，继续战斗满 10 秒后才能获得保护并腾格。途中阵亡会失去这些装备。'],
        }, () => picked.clear()), 'ds-secondary', selected.length ? '' : '请选择 1 至 3 件装备'));
    }
  } else {
    right.append(heading('本局加成'), el('p', '', '拾取半径 ', ctx.hud.utility.pickupRadius, ' 米'),
      el('p', '', '经验加成 ', Math.round(ctx.hud.utility.xpGain * 100), '%'),
      el('p', '', '装备寻获率 ', Math.round(ctx.hud.utility.magicFind * 100), '%'),
      el('p', '', '行囊 ', ctx.hud.bagCount, '/', ctx.hud.bagCapacity, ' 格'));
  }
  return { left, right };
}

interface BagSelection {
  uid?: string;
  ring?: EquipSlot;
  candidateRing?: 'ring1' | 'ring2';
  open: boolean;
}

function bagView(ctx: UIContext, state: BagSelection) {
  const { hud, save, run } = ctx;
  const raid = save?.activeRaid;
  const left = column('bag');
  const right = column('bag-detail');
  const footer = el('footer', 'ds-dialog-actions');
  const full = hud.phase === 'fullBag';
  const offer = full ? hud.fullBagOffer : null;
  const carried = raid?.bringIn.map(b => b.item) ?? [];
  const soul = raid?.protected.filter(b => b.reason === 'soul').map(b => b.item) ?? [];
  const items = [...carried, ...soul, ...(run?.items ?? [])];
  const isCarried = (item: Item) => carried.some(c => c.uid === item.uid);
  const escorted = (item: Item) => !!run?.escort?.uids.includes(item.uid);
  const replaceable = (item: Item) => !!offer?.replaceableUids.includes(item.uid) && !isSpecial(item.rarity)
    && !equipSlot(hud, item) && !item.locked && !escorted(item) && !isCarried(item);
  const selected = items.find(i => state.uid === i.uid) ?? (full ? undefined : items[0]);
  function itemRow(item: Item, slot?: EquipSlot) {
    const row = key(button('', () => {
      state.uid = item.uid;
      state.ring = undefined;
      state.open = true;
      ctx.refresh();
    }, 'ds-pack-row'), (slot ?? 'bag') + '-' + item.uid);
    row.setAttribute('aria-pressed', String(selected?.uid === item.uid));
    const status = replaceable(item) ? '可换出' : escorted(item) ? '护送中' : equipSlot(hud, item) ? '已穿戴' : '';
    row.append(icon(item.slot), el('span', '', slot && el('span', 'ds-muted', slotName(slot), ' '),
      itemName(item), ' +', item.rank, itemFlags(item)), el('span', 'ds-muted', status));
    return row;
  }
  const wallet = run?.currency ?? hud.currency;
  const available = items.filter(replaceable);
  if (offer) {
    left.append(heading('待拾取　' + label(offer.candidate)), note('交换只改变行囊内容，不会穿戴新装备。'),
      heading('放下哪件'), note('放下的装备会回到地面。'));
    if (!available.length) left.append(note('当前无可替换白绿蓝装备，请先脱下装备或解除锁定，或放弃本次拾取。'));
    available.forEach(item => left.append(itemRow(item)));
  }
  const used = hud.bagUsed ?? hud.bagCount;
  const pouch = raid?.protected.filter(entry => entry.reason === 'bag').length ?? 0;
  const delivered = raid?.protected.filter(entry => entry.reason === 'escort').length ?? 0;
  left.append(heading('行囊 ' + used + '/' + hud.bagCapacity + (used >= hud.bagCapacity
    ? '　已满，拾取需交换' : '　剩 ' + (hud.bagCapacity - used) + ' 格')),
    note(`占格　易失装备 ${hud.volatileCount} 件，魂绑 ${soul.length} 件。穿戴不腾格。`),
    note(`不占格　携入 ${carried.length} 件，安全袋 ${pouch} 件，已护送 ${delivered} 件。`),
    heading('阵亡失去的货币'), note(
      `金币 ${wallet.gold}　碎片 ${wallet.shards}　余烬 ${wallet.embers}　结晶 ${wallet.crystals}`),
    pickupHistory(hud));
  left.append(heading('已穿戴'));
  const slots = el('div', 'ds-pack-slots');
  for (const slot of EQUIP_SLOTS) {
    const item = items.find(i => i.uid === hud.equipped[slot]);
    slots.append(item ? itemRow(item, slot) : el('span', 'ds-muted', icon(slot), slotName(slot), ' 空'));
  }
  left.append(slots, heading('携入保留位'));
  if (!carried.length) left.append(note('本局未携入装备。'));
  carried.forEach(item => left.append(itemRow(item)));
  left.append(heading('战利品装备'));
  if (!used) left.append(note('行囊空置，击败敌人或开启宝箱可自动拾取战利品。'));
  else if (!run) left.append(note('正在读取行囊物品。'));
  [...soul, ...(run?.items ?? [])].filter(i => !replaceable(i)).forEach(item => left.append(itemRow(item)));
  const world = ctx.world;
  if (!full && world && world.arena === hud.arena) {
    const nearby = world.lootDrops.filter(drop => drop.kind === 'equipment'
      && Math.hypot(drop.x - world.player.x, drop.z - world.player.z) <= hud.utility.pickupRadius);
    if (nearby.length) left.append(heading('附近未拾取的装备'));
    for (const drop of nearby) {
      const quality = drop.rarity ? rarityName(drop.rarity) : '';
      const distance = Math.hypot(drop.x - world.player.x, drop.z - world.player.z).toFixed(1);
      left.append(key(button('重新拾取 ' + quality + '装备　' + distance + ' 米',
        () => ctx.send('retryPickup', { uid: drop.uid }), 'ds-pack-row'), 'retry-' + drop.uid));
    }
  }
  if (offer) {
    const candidate = offer.candidate;
    right.append(heading('待拾取　' + itemName(candidate)), note(isSpecial(candidate.rarity)
      ? '拾取后永久魂绑，成功撤离前回收仅得一成。' : '拾取后占用一格，阵亡时失去。'));
    if (selected && replaceable(selected)) right.append(el('p', 'ds-warning', '放下' + label(selected) + '，原件回到地面。'));
    const replacing = !!selected && replaceable(selected);
    const decline = button('放弃拾取', () => ctx.send('decline', { uid: candidate.uid }), 'ds-quiet');
    const swap = button('交换装备', () => {
      if (!selected || !replaceable(selected)) return;
      const payload = { uid: candidate.uid, replaceUid: selected.uid };
      // An ordinary swap is reversible: the consequence is shown inline and the item can be picked up again.
      if (!isSpecial(candidate.rarity)) { ctx.send('swap', payload); return; }
      ctx.send('swap', payload, {
        title: '交换装备', confirm: '确认交换',
        lines: ['拾取 ' + label(candidate), '换出 ' + label(selected), '换出的装备会回到地面，阵亡后不会带回。',
          '拾取后永久魂绑，未撤出时回收仅得一成。'],
      });
    }, 'ds-primary', replacing ? '' : '请选择一件可换出的装备');
    footer.append(decline, swap);
    const target = candidate.slot === 'ring' ? state.candidateRing ?? (hud.equipped.ring1 ? 'ring2' : 'ring1') : candidate.slot;
    const worn = items.find(i => hud.equipped[target] === i.uid);
    right.append(heading('穿戴预览　' + slotName(target)),
      note(worn ? '与已穿戴的' + label(worn) + '比较，仅在穿戴后生效。' : '此槽空置，拾取后需另行穿戴。'));
    if (candidate.slot === 'ring') right.append(segments(['戒一', '戒二'], target === 'ring1' ? 0 : 1, i => {
      state.candidateRing = i ? 'ring2' : 'ring1';
      ctx.refresh();
    }));
    right.append(amounts(candidate, hud.level, false, worn, !!worn && isCarried(worn)));
  }
  if (selected) {
    const slot = equipSlot(hud, selected);
    const target = slot ?? (selected.slot === 'ring' ? state.ring ?? (hud.equipped.ring1 ? 'ring2' : 'ring1') : selected.slot);
    const current = items.find(i => hud.equipped[target] === i.uid);
    const special = LEGENDARIES.find(l => l.id === selected.legendaryId);
    right.append(heading((offer && replaceable(selected) ? '准备放下　' : '') + label(selected)), itemFlags(selected), note('物品等级 ' + selected.iLvl +
      (isCarried(selected) ? '　携入保留' : isSpecial(selected.rarity) ? '　阵亡保留' : '　阵亡失去')));
    if (special) right.append(el('p', '', special.id === 'leg_triune'
      ? '3 秒内用三种不同元素依次附着同一目标，如水、冰、火。第三种引发三元天灾，清除旧附着和记录，不再触发二元反应。环境酸雨不计。'
      : special.id === 'leg_froststep' ? '闪现起点和终点各留一道冰影，4 秒内各复刻 3 次第一链的余烬火球，伤害为 65%。最多保留 4 道。'
        : special.description));
    if (!isCarried(selected) && !isSpecial(selected.rarity)) right.append(note('锁定可防回收和换出，阵亡仍会失去。'));
    if (!slot && slotFor(target) === 'ring') right.append(segments(['戒一', '戒二'], target === 'ring1' ? 0 : 1,
      i => { state.ring = i ? 'ring2' : 'ring1'; ctx.refresh(); }));
    if (current && !slot && !offer) right.append(note('与已穿戴的' + itemName(current) + '比较'));
    right.append(amounts(selected, hud.level, isCarried(selected), !slot && !offer ? current : undefined, !!current && isCarried(current)));
    if (escorted(selected)) right.append(note('护送期间原格已锁定。'));
    else {
      const controls = el('div', 'ds-gear-actions');
      if (run?.items.some(item => item.uid === selected.uid)) {
        controls.append(key(button(selected.locked ? '解除锁定' : '锁定装备', () =>
          ctx.send('lock', { uid: selected.uid, locked: !selected.locked }, selected.locked ? {
            title: '解除装备锁定', confirm: '确认解锁', lines: [label(selected), '解除锁定后，未穿戴的装备可在行囊满时换出。'],
          } : undefined), 'ds-quiet'), 'toggle-lock'));
      }
      controls.append(key(button(slot ? '卸下装备' : '穿戴装备', () =>
        changeGear(ctx, target, selected, current), 'ds-secondary'), 'change-gear'));
      right.append(controls);
    }
  } else if (!full) {
    right.append(heading('装备详情'), note('选择一件装备，查看属性与保护状态。'));
  }
  if (full && !offer) right.append(note('正在读取待拾取装备。'));
  return { left, right, footer };
}


interface RecentRaid {
  id: string;
  tick: number;
  save: Saved | null;
  run: DeepReadonly<VolatileRaid> | null;
  elapsed: number;
  kills: number;
}

export function recapAchievementLines(recap?: RaidRecap) {
  return recap?.newlyEarnedAchievements.map(({ name, embers }) => `${name}　+${embers} 余烬`) ?? [];
}

// Session-only fields are deliberately absent from old receipts and interrupted raids.
type LiveRecap = RaidRecap & Partial<{
  reactions: number; peakReaction: number; allBossesDefeated: readonly number[];
  recentDamage: readonly { source: string; amount: number }[]; damageWindowSeconds: number;
}>;

export function resultItemSummary(item: Item) {
  const values = stats(item, 1, false);
  const keys = item.affixes.length ? item.affixes.map(a => a.stat) : Object.keys(item.baseStats) as StatKey[];
  return ['物品等级 ' + item.iLvl, ...keys.slice(0, 2).map(field =>
    statName(field) + ' +' + gearValue(field, values[field] ?? 0))].join('　');
}

function settlement(ctx: UIContext, recent?: RecentRaid) {
  const { save, hud } = ctx;
  const receipt = save?.lastSettlement;
  if (!save || save.revision !== hud.revision || !receipt || save.activeRaid
    || (hud.raidId && receipt.raidId !== hud.raidId) || (recent && recent.id !== receipt.raidId)) {
    return smallDialog('正在核对结算回执', '尚未确认本局结果。', button('重新读取', () => ctx.send('inspect'), 'ds-secondary'));
  }
  const success = receipt.outcome === 'extracted';
  const title = { extracted: '撤离成功', interrupted: '上局中断', death: '阵亡', abandoned: '已放弃本局' }[receipt.outcome];
  const previous = recent;
  const raid = previous?.save?.activeRaid;
  const run = previous?.run;
  const recap = receipt.recap ?? hud.lastRecap;
  const live: LiveRecap | undefined = hud.lastRecap;
  const header = el('header', 'ds-dialog-head', el('h2', '', title), el('span', 'ds-muted',
    ARENAS[receipt.arena].name, '　', tierName(receipt.torment),
    (recap || previous) && '　' + clock(recap?.durationSeconds ?? previous!.elapsed) + '　击杀 ' + (recap?.kills ?? previous!.kills)));
  const left = column('settlement-summary');
  const right = column('settlement-gear');
  const earned = recapAchievementLines(recap);
  const journalReady = save.permanent.achievements.earned.some(id => !save.permanent.achievements.claimed.includes(id));
  const returned = new Set(receipt.returned);
  const lost = new Set(receipt.lost);
  const pending = new Set(save.permanent.pending.filter(i => returned.has(i.uid)).map(i => i.uid));
  const all = new Map([...save.permanent.stash, ...save.permanent.pending].map(item => [item.uid, item]));
  const original = new Map(raid?.bringIn.map(e => [e.item.uid, e.item]));
  const protectedBy = new Map(raid?.protected.map(e => [e.item.uid, e.reason]));
  const returnedItems = [...returned].map(uid => all.get(uid)).filter((item): item is Item => !!item);
  const restored = (item: Item) => success && (original.get(item.uid)?.unextracted || protectedBy.get(item.uid) === 'soul');
  returnedItems.sort((a, b) => Number(!!restored(b)) - Number(!!restored(a)));
  const wallet = success ? receipt.currency : run && run.tick === previous?.tick ? run.currency : null;
  left.append(heading(success ? '带回货币' : '易失损失'));
  if (wallet) {
    const currency = el('dl', 'ds-result-wallet');
    for (const [key, name] of [['gold', '金币'], ['shards', '碎片'], ['embers', '余烬'], ['crystals', '结晶']] as const) {
      currency.append(el('dt', '', icon(key === 'gold' ? 'coin' : key), name), el('dd', '', wallet[key]));
    }
    left.append(currency);
  } else left.append(note('本局易失货币与未兑现战果已失去。'));
  if (success) {
    left.append(heading('折磨进度'), note('已开放至' + tierName(receipt.unlocked)));
    if (!recap && previous?.save) {
      const earned = save.permanent.achievements.earned.filter(n => !previous.save!.permanent.achievements.earned.includes(n));
      if (earned.length) left.append(note('新达成 ' + earned.length + ' 项纪事，可在圣所领取奖励。'));
    }
  } else {
    if (lost.size || receipt.outcome !== 'interrupted') left.append(note('失去装备 ' + lost.size + ' 件。'));
    for (const item of run?.items ?? []) if (lost.has(item.uid)) {
      left.append(el('p', '', label(item), run?.escort?.uids.includes(item.uid) && '　护送未完成',
        el('span', 'ds-result-affix ds-muted', resultItemSummary(item))));
    }
    left.append(note('未完成的护送与战果不保留，圣所原有资产不受影响。'));
  }
  if (live?.reactions !== undefined && live.allBossesDefeated) {
    const names = live.allBossesDefeated.map(n => BOSS_DEFS[BOSS_ORDER[n - 1]]?.name).filter(Boolean);
    left.append(heading('本局战果'), el('p', '', '元素反应 ', live.reactions, ' 次',
      live.peakReaction ? '　最高反应伤害 ' + Math.round(live.peakReaction) : ''),
      el('p', '', '击败首领　', names.join('、') || '无'));
  }
  if (receipt.outcome === 'death' && recap) {
    const toWindow = Math.max(0, Math.ceil(recap.secondsToFirstWindow));
    left.append(heading('阵亡回顾'));
    if (toWindow > 0) left.append(note('距首次撤离窗 ' + toWindow + ' 秒'));
    left.append(note('致死来源　' + (recap.causeOfDeath ?? '未知')));
    if (live?.recentDamage?.length && live.damageWindowSeconds) {
      left.append(heading('阵亡前 ' + live.damageWindowSeconds + ' 秒主要伤害来源'));
      for (const hit of live.recentDamage) left.append(el('p', 'ds-recap-damage', hit.source,
        el('strong', '', '损失 ', Math.round(hit.amount), ' 生命')));
    }
    if (recap.unslottedModules > 0) {
      left.append(note('未编入组件 ' + recap.unslottedModules + ' 个。升级获得的组件可在暂停后编入法阵'));
    }
  }
  if (earned.length) left.append(el('section', 'ds-recap-earned', heading('新达成纪事'),
    ...earned.map(line => el('p', '', line))));
  if (journalReady) left.append(note('圣所纪事有可领取奖励'));
  right.append(heading((success ? '带回装备' : '永久保留') + '　' + returned.size + ' 件'));
  if (!returned.size) right.append(note('本局没有带回装备。'));
  for (const item of returnedItems) {
    const reason = protectedBy.get(item.uid);
    const source = original.has(item.uid) ? '携入返还' : reason === 'bag' ? '安全袋保留'
      : reason === 'escort' ? '护送完成' : reason === 'soul' ? '魂绑保留' : '';
    right.append(el('div', 'ds-returned-gear',
      el('strong', '', label(item)), el('span', isSpecial(item.rarity) ? 'ds-boon-ready' : 'ds-muted',
        isSpecial(item.rarity) ? '可携入' : '仅留仓'), source && el('span', 'ds-muted', source),
      el('span', 'ds-result-affix ds-muted', resultItemSummary(item)),
      itemFlags(item), restored(item) && el('span', 'ds-boon-ready', '已恢复全额价值'),
      pending.has(item.uid) && el('span', 'ds-warning', '待领')));
  }
  if (returnedItems.some(item => item.unextracted)) right.append(note('携带本件成功撤离后可全额回收'));
  if (pending.size) right.append(el('p', 'ds-warning', '仓库已满，待领 ', pending.size, ' 件。请先在熔炉整理。'));
  const footer = el('footer', 'ds-dialog-actions', key(button('返回圣所', () => ctx.send('return'), 'ds-primary'), 'return'));
  const body = el('div', 'ds-dialog-body' + (success ? '' : ' ds-retained-first'), left, right, footer);
  body.dataset.scroll = 'settlement';
  return dialog(title, 'result', header, body);
}

function settingsView(ctx: UIContext, draft: GameSettings, close: () => void, track: (restore?: () => void) => void) {
  const audio = column('settings-audio');
  const visual = column('settings-graphics');
  audio.append(heading('声音'));
  visual.append(heading('显示'));
  const volumes = {
    masterVolume: '总音量', bgmVolume: '音乐', ambientVolume: '环境', sfxVolume: '战斗音效', uiVolume: '界面音',
  } as const;
  const saved = ctx.save?.settings.masterVolume;
  let lastPreview = 0;
  // Let the player hear the master volume while dragging. The draft still needs 应用设置 to persist.
  const preview = (volume: number, force: boolean) => {
    const now = performance.now();
    if (!force && now - lastPreview < 150) return;
    lastPreview = now;
    if (saved !== undefined) track(() => ctx.send('previewVolume', { volume: saved }));
    ctx.send('previewVolume', { volume });
  };
  for (const id of Object.keys(volumes) as (keyof typeof volumes)[]) {
    const slider = key(el('input'), id);
    slider.type = 'range';
    slider.min = '0';
    slider.max = '100';
    slider.value = String(Math.round(draft[id] * 100));
    slider.setAttribute('aria-label', volumes[id]);
    const value = el('output', '', slider.value + '%');
    slider.oninput = () => {
      draft[id] = slider.valueAsNumber / 100;
      value.value = slider.value + '%';
      if (id === 'masterVolume') preview(draft[id], false);
    };
    if (id === 'masterVolume') slider.onchange = () => preview(slider.valueAsNumber / 100, true);
    audio.append(el('label', 'ds-setting-volume', volumes[id], slider, value));
  }
  const switches = {
    muted: '静音', cameraShake: '屏幕震动', damageNumbers: '伤害数字', showFps: '显示帧率', reducedMotion: '减弱动效',
  } as const;
  for (const id of Object.keys(switches) as (keyof typeof switches)[]) {
    const input = key(el('input'), id);
    input.type = 'checkbox';
    input.checked = draft[id];
    input.onchange = () => { draft[id] = input.checked; };
    (id === 'muted' ? audio : visual).append(el('label', 'ds-setting-switch', switches[id], input));
  }
  const quality = key(el('select'), 'quality');
  (['low', 'medium', 'high'] as const).forEach((value, i) => {
    quality.add(new Option(['低', '中', '高'][i], value, false, value === draft.graphicsQuality));
  });
  quality.onchange = () => { draft.graphicsQuality = quality.value as GameSettings['graphicsQuality']; };
  visual.append(el('label', 'ds-setting-switch', '画质', quality));
  const inSanctuary = ctx.hud.phase === 'sanctuary';
  visual.append(button('重播引导', () => ctx.send('tutorial', { action: 'replay' }, undefined, close),
    'ds-quiet', inSanctuary ? '' : '返回圣所后可重播引导'));
  if (!inSanctuary) visual.append(note('返回圣所后可重播引导。'));
  const body = el('div', 'ds-dialog-body', audio, visual);
  body.dataset.scroll = 'settings';
  // The destructive exit lives here, two levels away from resume, with its full consequence text.
  const inRaid = ctx.hud.phase === 'paused' || ctx.hud.phase === 'fullBag';
  const abandon = inRaid && key(button('放弃本局', () => ctx.send('abandon', { confirmed: true }, {
    title: '放弃本局', confirm: '确认放弃',
    lines: ['立即按阵亡结算。携入装备、已魂绑装备、安全袋与已完成护送会保留。',
      '易失货币、白绿蓝装备、未完成护送与未兑现的战果都会失去。'],
  }), 'ds-quiet ds-danger'), 'abandon');
  return dialog('设置', 'preferences', el('header', 'ds-dialog-head', el('h2', '', '设置')), body,
    el('footer', 'ds-dialog-actions', abandon, button('取消', close, 'ds-quiet'),
      button('应用设置', () => ctx.send('settings', { settings: { ...draft } }, undefined, () => { track(); close(); }), 'ds-primary')));
}

export class CombatModals {
  private tab: Tab = 'links';
  private continueDraft = false;
  private acquiredInRaid?: string;
  /** Raids that already showed the arrangement prompt. Later modules rely on the HUD badge. */
  private readonly promptedRaids = new Set<string>();
  private restorePreview?: () => void;

  get activeTab(): Tab { return this.tab; }

  requestResume(ctx: UIContext) {
    if (!ctx.spells.hasDraft(ctx)) return ctx.send('resume');
    this.continueDraft = true;
    ctx.refresh();
  }

  arrangementPrompt(ctx: UIContext) {
    if (ctx.hud.phase !== 'combat' || !ctx.hud.raidId || this.acquiredInRaid !== ctx.hud.raidId) return null;
    return el('aside', 'ds-tutorial ds-tutorial-combat ds-arrange-prompt' +
      (ctx.hud.bossHud ? ' ds-tutorial-boss' : ''),
      button('暂停并编排法阵', () => {
        this.setTab('links');
        ctx.send('pause', {}, undefined, () => { this.acquiredInRaid = undefined; });
      }, 'ds-secondary'), button('稍后', () => {
        this.acquiredInRaid = undefined;
        ctx.refresh();
      }, 'ds-quiet'), tutorialSkip(ctx));
  }
  private settingsOpen = false;
  private draft?: GameSettings;
  private gear: BagSelection = { open: false };
  private readonly picked = new Set<string>();
  private selected = -1;
  private offerKey = '';
  private session = '';
  private previousPhase?: HudSnapshot['phase'];
  private candidate?: string;
  private recent?: RecentRaid;

  openSettings() {
    this.settingsOpen = true;
    this.draft = undefined;
  }

  setTab(tab: Tab) {
    this.tab = tab;
    this.gear.open = false;
  }

  back() {
    if (this.continueDraft) {
      this.continueDraft = false;
      return true;
    }
    if (this.settingsOpen) {
      this.settingsOpen = false;
      this.draft = undefined;
      // Closing without applying returns the engine to the saved master volume.
      const restore = this.restorePreview;
      this.restorePreview = undefined;
      restore?.();
      return true;
    }
    if (this.gear.open && portrait()) {
      this.gear.open = false;
      return true;
    }
    return false;
  }

  tutorial(ctx: UIContext, sanctuaryTab: number) {
    const { phase, tutorial, bossHud, portal } = ctx.hud;
    if (this.settingsOpen || (phase !== 'sanctuary' && phase !== 'combat')) return null;
    const skip = tutorialSkip(ctx);
    if (!skip) return null;
    let prompt: string;
    if (phase === 'sanctuary') {
      prompt = tutorial.step === 1 ? sanctuaryTab === 0 ? '首局可空装出征，余烬火球自动攻击' : '切换到出征页，点击出征'
        : tutorial.step === 5 ? '打开熔炉与星图，了解带回资源的用途' : '再次出征，继续完成引导';
    } else if (tutorial.step <= 2) {
      prompt = matchMedia('(pointer: coarse)').matches ? '左半屏拖动移动，点闪现，自动施法击敌'
        : 'WASD 移动，空格闪现，自动施法击敌';
    } else if (tutorial.step >= 4) {
      prompt = portal?.active ? portal.canFinish === false ? '本窗时间不足，准备下一窗'
        : '进入光圈并留在圈内完成撤离' : '撤离窗开启前，先清理敌人';
    } else if ((ctx.run?.progress.reactions ?? 0) > 0) prompt = '暂停并打开法阵页，查看本局连携';
    else {
      const links = ctx.hud.links.map(link => ({ ...link, slots: [...link.slots] }));
      const present = new Set(reachableElements(compileLinks(links, equippedRules(ctx))).values());
      present.delete(null);
      const inPool = links.some(link => !link.slots.length) && ctx.run?.pool.some(module => {
        const def = MODULE_BY_ID[module.id];
        const element = elementOfModule(module.id);
        return (def.kind === 'core' || def.kind === 'summon') && element && !present.has(element);
      });
      prompt = present.size > 1 ? '让不同元素命中同一敌人'
        : inPool ? '暂停战斗，将新法术编入空链' : '用不同元素的法术搭配反应，可升级或拾取';
    }
    const bar = el('aside', 'ds-tutorial ds-tutorial-' + phase,
      el('span', '', prompt), skip);
    bar.classList.toggle('ds-tutorial-boss', !!bossHud);
    bar.setAttribute('aria-label', '新手引导，第 ' + tutorial.step + ' 步');
    return bar;
  }

  /** Keep only the last matching projection for details omitted from the settlement receipt. */
  observe(hud: HudSnapshot, save: Saved | null, run?: DeepReadonly<VolatileRaid> | null) {
    const { phase, raidId } = hud;
    if (this.session !== hud.sessionId) {
      this.session = hud.sessionId;
      this.recent = undefined;
      this.previousPhase = undefined;
      this.continueDraft = false;
      this.acquiredInRaid = undefined;
      this.promptedRaids.clear();
      this.restorePreview = undefined;
      this.gear = { open: false };
      this.picked.clear();
      this.settingsOpen = false;
      this.draft = undefined;
    }
    if (raidId && (phase === 'combat' || phase === 'paused' || phase === 'fullBag' || phase === 'levelUp')) {
      if (raidId !== this.recent?.id) {
        this.picked.clear();
        this.gear = { open: false };
      }
      this.recent = { id: raidId, tick: hud.tick, save: save?.activeRaid?.raidId === raidId ? save : null,
        run: run?.raidId === raidId ? run : null, elapsed: hud.elapsedSeconds, kills: hud.kills };
    }
  }

  render(ctx: UIContext): HTMLElement | null {
    const { hud, save, run } = ctx;
    const { phase, raidId } = hud;
    this.observe(hud, save, run);
    const changed = phase !== this.previousPhase;
    this.previousPhase = phase;
    if (phase === 'paused' && this.tab === 'links') this.acquiredInRaid = undefined;
    if (phase === 'fullBag' && (changed || this.candidate !== hud.fullBagOffer?.candidate.uid)) {
      this.gear = { open: true };
      this.tab = 'bag';
    }
    this.candidate = hud.fullBagOffer?.candidate.uid;
    const paused = phase === 'paused' || phase === 'fullBag';
    if (paused && this.continueDraft) {
      const blocked = ctx.spells.resumeBlock(ctx);
      return smallDialog('法阵尚未生效', blocked ?? '保存法阵后继续，或放弃本次修改。',
        key(button('返回法阵确认', () => { this.continueDraft = false; this.setTab('links'); ctx.refresh(); }, 'ds-quiet'), 'keep-draft'),
        button('放弃修改并继续', () => {
          ctx.send('resume', {}, undefined, () => { ctx.spells.discard(ctx); this.continueDraft = false; });
        }, 'ds-secondary'),
        button('保存并继续', () => ctx.spells.submit(ctx, () => {
          this.continueDraft = false;
          ctx.send('resume');
        }), 'ds-primary', blocked));
    }
    if (!paused) this.continueDraft = false;
    if (!paused && phase !== 'sanctuary') {
      this.settingsOpen = false;
      this.draft = undefined;
      this.restorePreview = undefined;
    }
    if (this.settingsOpen) {
      const close = () => { this.back(); ctx.refresh(); };
      if (!save) return smallDialog('正在读取设置', '等待存档校验。', button('取消', close, 'ds-secondary'));
      return settingsView(ctx, this.draft ??= { ...save.settings }, close, restore => { this.restorePreview = restore; });
    }
    if (phase === 'readonly' || phase === 'fault' || phase === 'boot') return recovery(ctx);
    if (phase === 'committing') return smallDialog('正在核对存档写入',
      '本局已暂停。核对完成前请勿关闭页面。', button('重试保存', () => ctx.send('retry'), 'ds-primary'));
    if (phase === 'result') return settlement(ctx, this.recent);
    if (phase === 'levelUp') {
      const offer = hud.levelUpOffer;
      const identity = JSON.stringify([hud.sessionId, raidId, offer?.offerId, offer?.generation, offer?.level]);
      if (this.offerKey !== identity || !offer?.choices[this.selected]) this.selected = -1;
      this.offerKey = identity;
      return levelUp(ctx, this.selected, i => { this.selected = i; ctx.refresh(); },
        () => {
          // Prompt only for the first module of a raid. Later ones rely on the HUD badge.
          if (!raidId || this.promptedRaids.has(raidId)) return;
          this.promptedRaids.add(raidId);
          this.acquiredInRaid = raidId;
        });
    }
    return paused ? this.pause(ctx) : null;
  }

  private pause(ctx: UIContext) {
    const { hud } = ctx;
    const full = hud.phase === 'fullBag';
    const title = full ? '行囊已满' : '战斗暂停';
    const bar = segments(['法阵', '行囊', '宠物'], tabs.indexOf(this.tab), i => {
      this.setTab(tabs[i]);
      if (full && this.tab === 'bag') this.gear.open = true;
      ctx.refresh();
    });
    const settings = key(button('', ctx.settings, 'ds-quiet'), 'pause-settings');
    settings.setAttribute('aria-label', '设置');
    settings.append(icon('settings'));
    // Header keeps navigation only. Resume sits bottom-right; abandon lives in settings.
    const head = el('header', 'ds-dialog-head ds-pause-head',
      el('h2', '', title), bar, tutorialSkip(ctx), settings);
    const view = this.tab === 'links' ? ctx.spells.render(ctx)
      : this.tab === 'bag' ? bagView(ctx, this.gear) : petView(ctx, this.picked);
    const { left, right } = view;
    if (this.tab === 'links' && ctx.run?.duos.length) {
      left.append(heading('双重机制'));
      ctx.run.duos.forEach(id => left.append(duoDetails(ctx, id)));
    }
    const footer = 'footer' in view && view.footer instanceof HTMLElement ? view.footer : el('footer', 'ds-dialog-actions');
    if (!footer.childElementCount) {
      const summary = el('span', 'ds-muted', tierName(hud.torment), '　击杀 ', hud.kills, '　生存 ', clock(hud.elapsedSeconds));
      if (full) footer.append(summary, button('查看待拾取', () => {
        this.tab = 'bag'; this.gear.open = true; ctx.refresh();
      }, 'ds-secondary'));
      else if (ctx.spells.hasDraft(ctx)) footer.append(
        button('放弃修改', () => { ctx.spells.discard(ctx); ctx.refresh(); }, 'ds-quiet'),
        key(button('返回法阵确认', () => { this.setTab('links'); ctx.refresh(); }, 'ds-primary'), 'review-links'));
      else footer.append(summary, autofocus(key(button('继续', ctx.resume, 'ds-primary'), 'resume')));
    }
    const body = el('div', 'ds-dialog-body ds-paused-' + this.tab, left, right, footer);
    body.dataset.scroll = 'paused-' + this.tab;
    if (this.tab === 'bag') {
      body.classList.toggle('ds-pack-expanded', this.gear.open);
      if (this.gear.open) {
        right.prepend(button('收起详情', () => { this.gear.open = false; ctx.refresh(); }, 'ds-close-pack ds-quiet'));
      }
    }
    return dialog(title, 'pause', head, body);
  }
}

