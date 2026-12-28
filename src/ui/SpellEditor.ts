import { MAGE_MODULES, MODULE_BY_ID } from '../data';
import { compileLinks, rootCooldownTicks, triggerTicks, type BoundSegment } from '../systems/RuleCompiler';
import type { Element, ModuleId, ModuleInstance, RuleOverrides, SpellLink, StatBonuses } from '../types/game';
import { button, el, icon, moduleIcon, segments, type UIContext } from './shared';

const groups = ['core', 'summon', 'trigger', 'modifier'] as const;
const elements: Record<Element, string> = { fire: '火', water: '水', ice: '冰', lightning: '雷' };
const selectable = MAGE_MODULES.filter(m => m.kind !== 'modifier');
const key = <T extends HTMLElement>(node: T, id: string): T => { node.dataset.key = id; return node; };
const keyOf = (links: SpellLink[], pool: ModuleInstance[]) =>
  JSON.stringify([links, pool.map(m => [m.uid, m.id]).sort()]);

export const BINARY_REACTION_GUIDE: readonly {
  a: Element; b: Element; name: string; effect: string; short: string; plain: string;
}[] = [
  { a: 'fire', b: 'water', name: '蒸发', effect: '水→火 1.5× / 火→水 2.0×', short: '蒸发 1.5~2.0×', plain: '水打火 1.5 倍，火打水 2 倍' },
  { a: 'fire', b: 'ice', name: '融化', effect: '冰→火 2.0× / 火→冰 1.5×', short: '融化 1.5~2.0×', plain: '冰打火 2 倍，火打冰 1.5 倍' },
  { a: 'water', b: 'ice', name: '冻结', effect: '定身敌人；重击或火可碎冰/融化', short: '冻结', plain: '定身敌人，重击可碎冰，火可融化' },
  { a: 'water', b: 'lightning', name: '感电', effect: '水雷共存，持续跳跃连锁雷伤', short: '感电连锁', plain: '水雷并存时持续连锁雷伤' },
  { a: 'fire', b: 'lightning', name: '超载', effect: '范围火爆并击退普通与精英', short: '超载爆退', plain: '范围火爆，击退普通与精英敌人' },
  { a: 'ice', b: 'lightning', name: '超导', effect: '范围冰伤并降低护甲与全抗 35%', short: '超导破甲', plain: '范围冰伤，护甲与全抗降低 35%' },
];

const TRIUNE_REACTION_GUIDE: readonly { elements: readonly Element[]; name: string; effect: string }[] = [
  { elements: ['water', 'ice', 'fire'], name: '极热冰爆', effect: '原击 2.5 倍，并引爆大范围火伤' },
  { elements: ['water', 'lightning', 'fire'], name: '等离子风暴', effect: '范围雷爆，并劈落 3 道追踪雷' },
  { elements: ['water', 'lightning', 'ice'], name: '绝对零域', effect: '深冻，并削减 50% 护甲与全抗' },
  { elements: ['fire', 'lightning', 'ice'], name: '棱镜湮灭', effect: '奥术巨爆，对首领部件 2 倍伤害' },
];

export function elementOfModule(id: ModuleId): Element | null {
  const def = MODULE_BY_ID[id];
  if (def.kind === 'modifier') return def.convert ?? null;
  if (def.kind === 'trigger') return null;
  return def.units > 0 && (def.damageType === 'fire' || def.damageType === 'water'
    || def.damageType === 'ice' || def.damageType === 'lightning') ? def.damageType : null;
}

export function activeReactionsForElements(present: Iterable<Element>) {
  const set = new Set(present);
  return BINARY_REACTION_GUIDE.filter(r => set.has(r.a) && set.has(r.b));
}

export function reactionHintsForElement(target: Element, existing: Iterable<Element>) {
  const set = new Set(existing);
  return BINARY_REACTION_GUIDE.filter(r => (r.a === target && set.has(r.b)) || (r.b === target && set.has(r.a)));
}

export function poolCounts(pool: readonly ModuleInstance[]) {
  const counts = { core: 0, summon: 0, trigger: 0, modifier: 0 };
  for (const module of pool) counts[MODULE_BY_ID[module.id].kind]++;
  return counts;
}

type Slot = { chain: number; slot: number };

export function defaultSpellSlot(links: readonly SpellLink[], preferRoot: boolean,
  accepts: (target: Slot) => boolean = () => true): Slot | undefined {
  const positions = links.flatMap((link, chain) => link.slots.length < link.capacity
    ? [{ chain, slot: link.slots.length }] : []);
  const roots = positions.filter(p => p.slot === 0);
  return (preferRoot ? [...roots, ...positions.filter(p => !roots.includes(p))] : positions).find(accepts);
}

/**
 * Automatically arrange a flat list of module instances into a guaranteed-legal SpellLink matrix.
 * Prioritizes element diversity on active roots, pairs triggers between spells, and binds compatible modifiers.
 */
export function autoArrangeLinks(
  modules: readonly ModuleInstance[],
  capacities: readonly number[],
  rules: RuleOverrides = {},
  stats: StatBonuses = {},
): SpellLink[] {
  const chains: SpellLink[] = capacities.map(capacity => ({ capacity, slots: [] }));
  const spells: ModuleInstance[] = [];
  const triggers: ModuleInstance[] = [];
  const modifiers: ModuleInstance[] = [];
  const cwdt: ModuleInstance[] = [];
  for (const m of modules) {
    const def = MODULE_BY_ID[m.id];
    if (def.kind === 'core' || def.kind === 'summon') spells.push({ ...m });
    else if (def.kind === 'trigger') {
      if (def.id === 'trig_cwdt') cwdt.push({ ...m });
      else triggers.push({ ...m });
    } else modifiers.push({ ...m });
  }

  // Order spells so different elements alternate and core/summon fill roots cleanly.
  spells.sort((a, b) => {
    const ea = elementOfModule(a.id) ?? 'z';
    const eb = elementOfModule(b.id) ?? 'z';
    if (ea !== eb) return ea < eb ? -1 : 1;
    const ka = MODULE_BY_ID[a.id].kind === 'core' ? 0 : 1;
    const kb = MODULE_BY_ID[b.id].kind === 'core' ? 0 : 1;
    return ka - kb || a.id.localeCompare(b.id);
  });

  // Spread roots with distinct elements across available chains first.
  const usedElements = new Set<string>();
  const deferredSpells: ModuleInstance[] = [];
  const distinctRoots: ModuleInstance[] = [];
  for (const sp of spells) {
    const elKey = elementOfModule(sp.id) ?? 'none';
    if (!usedElements.has(elKey) && distinctRoots.length < chains.length) {
      usedElements.add(elKey);
      distinctRoots.push(sp);
    } else deferredSpells.push(sp);
  }
  const rootQueue = [...distinctRoots, ...deferredSpells];
  for (const chain of chains) {
    if (!rootQueue.length) break;
    if (chain.capacity >= 1) chain.slots.push(rootQueue.shift()!);
  }

  const fits = () => compileLinks(chains, rules, { stats }).ok;

  // Try passive CWDT chain on an empty chain if one exists and we have a spare spell.
  for (const trig of cwdt) {
    const empty = chains.find(c => c.slots.length === 0 && c.capacity >= 2);
    if (!empty || !rootQueue.length) break;
    const spell = rootQueue[0];
    empty.slots.push(trig, spell);
    if (fits()) rootQueue.shift();
    else empty.slots.length = 0;
  }

  // Attach triggers with a right-hand spell wherever capacity allows.
  for (const trig of [...triggers]) {
    if (!rootQueue.length) break;
    let placed = false;
    for (const chain of chains) {
      if (!chain.slots.length || chain.slots.length + 2 > chain.capacity) continue;
      const last = chain.slots.at(-1)!;
      if (trig.id === 'trig_minion' && MODULE_BY_ID[last.id].kind !== 'summon') continue;
      const nextSpell = rootQueue[0];
      chain.slots.push(trig, nextSpell);
      if (fits()) {
        rootQueue.shift();
        placed = true;
        break;
      }
      chain.slots.splice(chain.slots.length - 2, 2);
    }
    if (placed) triggers.splice(triggers.indexOf(trig), 1);
  }

  // Attach modifiers to any compatible spell slot (prefer roots so boosts apply often).
  for (const mod of modifiers) {
    for (const chain of chains) {
      if (!chain.slots.length || chain.slots.length >= chain.capacity) continue;
      let inserted = false;
      for (let pos = chain.slots.length; pos >= 1; pos--) {
        const left = chain.slots[pos - 1];
        if (!left || MODULE_BY_ID[left.id].kind === 'trigger') continue;
        chain.slots.splice(pos, 0, mod);
        if (fits()) { inserted = true; break; }
        chain.slots.splice(pos, 1);
      }
      if (inserted) break;
    }
  }

  return chains;
}

function rules(ctx: UIContext) {
  const p = ctx.save?.permanent;
  const active = ctx.save?.activeRaid;
  const gear = active ? [...active.bringIn, ...active.protected].map(g => g.item).concat(ctx.run?.items ?? []) : p?.stash;
  const equipped = new Set(Object.values(active ? ctx.run?.equipped ?? ctx.hud.equipped : p?.loadout ?? {}));
  const result: RuleOverrides = {};
  for (const item of gear ?? []) if (item.legendaryId && equipped.has(item.uid)) result[item.legendaryId] = true;
  return result;
}

function description(id: ModuleId, ctx: UIContext) {
  const def = MODULE_BY_ID[id];
  if (def.kind === 'modifier') {
    return ({
      mod_pyro: '转为火，伤害提高 15%', mod_hydro: '转为水，半径提高 15%',
      mod_cryo: '转为冰，暴击率提高 8%', mod_electro: '转为雷，施速或仆从速度提高 15%',
      mod_multishot: '增加发射数、落点或召唤数', mod_pierce_chain: '增加穿透、连锁或重复打击',
      mod_expand: '扩大范围，部分法术延长持续时间', mod_focus: '伤害提高 45%，精通提高 40，核心半径降低 20%',
    })[def.id];
  }
  if (def.kind === 'trigger') {
    const chance = def.chance + (id === 'trig_hit' ? ctx.hud.stats.triggerChance : 0);
    return `触发率 ${Math.round(chance * 100)}%　间隔 ${(triggerTicks(def.id, ctx.hud.stats.triggerCdr) / 60).toFixed(2)}\u00a0秒　右段倍率 ${def.multiplier}`;
  }
  return `基础冷却 ${def.cooldown} 秒　${def.kind === 'summon' ? '占用编制 ' + def.cost : def.range ? '射程 ' + def.range + ' 米' : '自身范围'}`;
}

function elementBadge(element: Element | null) {
  if (!element) return null;
  const badge = el('span', 'ds-el-badge', elements[element]);
  badge.dataset.element = element;
  return badge;
}

function preview(segment: BoundSegment, ctx: UIContext, isRoot: boolean) {
  const { spell, element } = segment;
  const stats = ctx.hud.stats;
  const type = element ? elements[element] : spell.damageType === 'arcane' ? '奥术' : '物理';
  const lines = [type + '属性', '数量 ' + segment.count];
  if (isRoot) {
    const ticks = rootCooldownTicks(spell.cooldown, stats.cooldownReduction, stats.castSpeed, segment.castSpeed);
    lines.push('冷却 ' + (ticks / 60).toFixed(2) + '\u00a0秒');
    if (spell.kind === 'core') {
      const crit = Math.min(1, stats.critChance + segment.critBonus);
      const hit = (spell.flatDamage + spell.spellRatio * stats.spellPower) * (1 + segment.damageBonus) * segment.damageFactor;
      const avg = hit * (1 + crit * (stats.critDamage - 1)) * 60 / ticks;
      lines.push('单次命中折算每秒伤害 ' + avg.toFixed(1));
    }
  } else lines.push('由左侧触发');
  if (segment.pierces) lines.push('穿透 ' + segment.pierces);
  if (segment.chains) lines.push('连锁 ' + segment.chains);
  return el('p', 'ds-muted', elementBadge(element), ' ', spell.name + '　' + lines.join('　'));
}

function reactionSummaryBar(presentElements: Set<Element>) {
  const bar = el('section', 'ds-reaction-synergy');
  const active = activeReactionsForElements(presentElements);
  // One element away: exactly one side of a reaction is present. Guide order, at most three.
  const near = BINARY_REACTION_GUIDE.filter(r => presentElements.has(r.a) !== presentElements.has(r.b)).slice(0, 3);
  const head = el('div', 'ds-reaction-synergy-head', el('strong', '', '当前法阵可触发反应'));
  if (!presentElements.size) {
    head.append(el('span', 'ds-muted', '装入两种不同元素的法术即可触发反应'));
    bar.append(head);
    return bar;
  }
  if (!active.length) head.append(el('span', 'ds-muted', '暂无'));
  const list = el('div', 'ds-reaction-tags');
  for (const rx of active) {
    list.append(el('div', 'ds-reaction-tag',
      elementBadge(rx.a), ' + ', elementBadge(rx.b), '　', el('strong', '', rx.name), '　', rx.plain));
  }
  for (const rx of near) {
    const missing = presentElements.has(rx.a) ? rx.b : rx.a;
    list.append(el('div', 'ds-reaction-tag ds-muted', '再加 ', elementBadge(missing), ' 可触发 ', el('strong', '', rx.name)));
  }
  bar.append(head, list);
  return bar;
}

export function renderReactionGuide() {
  const details = document.createElement('details');
  details.className = 'ds-reaction-guide';
  const summary = el('summary', '', '元素反应速查');
  const grid = el('div', 'ds-reaction-guide-grid');
  for (const rx of BINARY_REACTION_GUIDE) {
    grid.append(el('div', 'ds-reaction-guide-row',
      el('span', 'ds-reaction-formula', elementBadge(rx.a), ' + ', elementBadge(rx.b)),
      el('strong', '', rx.name),
      el('span', 'ds-muted', rx.plain)));
  }
  const frozen = el('span', 'ds-el-badge', '冻');
  frozen.dataset.element = 'frozen';
  grid.append(el('div', 'ds-reaction-guide-row',
    el('span', 'ds-reaction-formula', frozen, ' + 重击'),
    el('strong', '', '碎冰'),
    el('span', 'ds-muted', '解除冻结并造成范围物理爆发')));
  const triHead = el('p', 'ds-muted ds-triune-head', '装备传奇「三相共鸣」后，三种元素可触发天灾');
  const triGrid = el('div', 'ds-reaction-guide-grid');
  for (const t of TRIUNE_REACTION_GUIDE) {
    triGrid.append(el('div', 'ds-reaction-guide-row',
      el('span', 'ds-reaction-formula', ...t.elements.flatMap((e, i) => i ? [' + ', elementBadge(e)] : [elementBadge(e)])),
      el('strong', '', t.name),
      el('span', 'ds-muted', t.effect)));
  }
  details.append(summary, grid, triHead, triGrid);
  details.ontoggle = () => {
    if (details.open && typeof details.scrollIntoView === 'function') {
      details.scrollIntoView({ block: 'nearest' });
    }
  };
  return details;
}

export class SpellEditor {
  private original = '';
  private source = '';
  private links: SpellLink[] = [];
  private pool: ModuleInstance[] = [];
  private base: SpellLink[] = [];
  private chain = 0;
  private slot = 0;
  private group = 0;
  private picks: (ModuleInstance | null)[] = [];
  private sequence = 0;
  private lastHint = '';
  /** Draft before the last auto-arrange, so one tap can undo it. */
  private beforeArrange?: { links: SpellLink[]; pool: ModuleInstance[] };

  private sync(ctx: UIContext) {
    const starting = ctx.hud.phase === 'sanctuary';
    const p = ctx.save?.permanent;
    const current = starting ? p?.starter : ctx.run?.links ?? ctx.hud.links;
    const pool = starting ? p?.starterPool : ctx.run?.pool;
    const source = JSON.stringify([ctx.hud.sessionId, ctx.hud.raidId, current, pool, p?.meta.starter]);
    if (this.source === source) return;
    this.source = source;
    this.links = (current ?? []).map(l => ({ capacity: l.capacity, slots: l.slots.map(m => ({ ...m })) }));
    this.pool = (pool ?? []).map(m => ({ ...m }));
    this.base = structuredClone(this.links);
    this.original = keyOf(this.links, this.pool);
    const all = this.all();
    const primary = this.primaryModule();
    const extras = all.filter(m => m.uid !== primary?.uid);
    this.picks = Array.from({ length: p?.meta.starter ?? 0 }, (_, i) => extras[i] ?? null);
    const counts = poolCounts(this.pool);
    this.group = Math.max(0, groups.findIndex(group => counts[group] > 0));
    this.lastHint = '';
    this.beforeArrange = undefined;
    this.selectDefault(ctx);
  }

  private all() { return [...this.links.flatMap(l => l.slots), ...this.pool]; }
  private primaryModule(): ModuleInstance | undefined {
    const first = this.links.flatMap(l => l.slots).find(m => m.uid === 'starter');
    return first ?? this.all().find(m => m.uid === 'starter') ?? this.links.flatMap(l => l.slots)[0] ?? this.pool[0];
  }
  get dirty() { return this.original !== keyOf(this.links, this.pool); }

  private selectDefault(ctx: UIContext) {
    const counts = poolCounts(this.pool);
    const preferRoot = counts.core + counts.summon > 0;
    const target = defaultSpellSlot(this.links, preferRoot, pos =>
      this.pool.some(module => this.canPlace(ctx, module, pos)))
      ?? defaultSpellSlot(this.links, preferRoot);
    this.chain = target?.chain ?? 0;
    this.slot = target?.slot ?? 0;
  }

  private canPlace(ctx: UIContext, module: ModuleInstance, { chain, slot }: Slot) {
    const link = this.links[chain];
    if (!link || slot < 0 || slot >= link.capacity || slot > link.slots.length) return false;
    const slots = [...link.slots];
    slots.splice(slot, 1, module);
    const candidate = this.links.map((entry, i) => i === chain ? { ...entry, slots } : entry);
    const overrides = rules(ctx);
    const valid = (links: SpellLink[]) => compileLinks(links, overrides, {
      stats: ctx.hud.stats, previous: compileLinks(this.base, overrides),
    }).errors.every(error => error.chain !== chain);
    if (valid(candidate)) return true;
    const last = slots.at(-1);
    if (slots.length >= link.capacity || !last || MODULE_BY_ID[last.id].kind !== 'trigger') return false;
    // A trigger can be staged before its right-hand spell. Saving still requires a complete chain.
    slots.push({ uid: 'preview-right', id: 'core_ember' });
    return valid(candidate);
  }

  private smartTarget(ctx: UIContext, module: ModuleInstance): Slot | undefined {
    const def = MODULE_BY_ID[module.id];
    const selected = this.links[this.chain];
    const accepts = (pos: Slot) => this.canPlace(ctx, module, pos);
    if (def.kind === 'modifier' && selected) {
      const rightOfSelected = { chain: this.chain, slot: Math.min(selected.slots.length, this.slot + 1) };
      if (accepts(rightOfSelected)) return rightOfSelected;
    }
    if (def.kind === 'trigger' && selected) {
      const append = { chain: this.chain, slot: selected.slots.length };
      if (accepts(append)) return append;
    }
    if ((def.kind === 'core' || def.kind === 'summon') && selected) {
      const tail = selected.slots.at(-1);
      if (tail && MODULE_BY_ID[tail.id].kind === 'trigger' && accepts({ chain: this.chain, slot: selected.slots.length })) {
        return { chain: this.chain, slot: selected.slots.length };
      }
      if (selected.slots.length === 0 && accepts({ chain: this.chain, slot: 0 })) {
        return { chain: this.chain, slot: 0 };
      }
    }
    const direct = { chain: this.chain, slot: this.slot };
    if (accepts(direct)) return direct;
    if (selected && accepts({ chain: this.chain, slot: selected.slots.length })) {
      return { chain: this.chain, slot: selected.slots.length };
    }
    return defaultSpellSlot(this.links, def.kind === 'core' || def.kind === 'summon', accepts);
  }

  hasDraft(ctx: UIContext) {
    this.sync(ctx);
    return this.dirty;
  }

  discard(ctx: UIContext) {
    this.source = '';
    this.sync(ctx);
  }

  resumeBlock(ctx: UIContext) {
    return this.compile(ctx).errors[0]?.reason;
  }

  private cancel(ctx: UIContext) {
    this.discard(ctx);
    ctx.refresh();
  }

  private compile(ctx: UIContext) {
    const equipped = rules(ctx);
    const previous = compileLinks(this.base, equipped);
    return compileLinks(this.links, equipped, {
      capacities: this.base.map(l => l.capacity), stats: ctx.hud.stats,
      previous, owned: this.all(),
    });
  }

  private autoArrange(ctx: UIContext) {
    const all = this.all();
    const capacities = this.base.map(l => l.capacity);
    const overrides = rules(ctx);
    const arranged = autoArrangeLinks(all, capacities, overrides, ctx.hud.stats);
    const used = new Set(arranged.flatMap(l => l.slots.map(m => m.uid)));
    const pool = all.filter(m => !used.has(m.uid));
    if (keyOf(arranged, pool) === keyOf(this.links, this.pool)) {
      this.beforeArrange = undefined;
      this.lastHint = '当前法阵已是自动整理结果';
      ctx.refresh();
      return;
    }
    this.beforeArrange = { links: structuredClone(this.links), pool: structuredClone(this.pool) };
    this.links = arranged;
    this.pool = pool;
    const compiled = compileLinks(arranged, overrides, { stats: ctx.hud.stats });
    const present = new Set<Element>();
    if (compiled.ok) compiled.chains.forEach(c => c.segments.forEach(s => { if (s.element) present.add(s.element); }));
    else arranged.forEach(l => l.slots.forEach(m => { const e = elementOfModule(m.id); if (e) present.add(e); }));
    const names = activeReactionsForElements(present).map(r => r.name);
    this.lastHint = `已自动编入 ${used.size} 个组件，组件池剩 ${pool.length} 个。`
      + (names.length ? `可触发：${names.join('　')}。` : '') + '保存后生效。';
    ctx.refresh();
  }

  private undoArrange(ctx: UIContext) {
    const before = this.beforeArrange;
    if (!before) return;
    this.beforeArrange = undefined;
    this.links = before.links;
    this.pool = before.pool;
    this.lastHint = '已撤销自动整理';
    ctx.refresh();
  }

  /** The real reason a pool module cannot be placed, using the compiler's own wording. */
  private placementReason(ctx: UIContext, module: ModuleInstance): string {
    const def = MODULE_BY_ID[module.id];
    const pos = defaultSpellSlot(this.links, def.kind === 'core' || def.kind === 'summon');
    if (!pos) return '所有链已满，先移回一个组件';
    const slots = [...this.links[pos.chain].slots];
    slots.splice(pos.slot, 1, module);
    const candidate = this.links.map((entry, i) => i === pos.chain ? { ...entry, slots } : entry);
    const overrides = rules(ctx);
    const reason = compileLinks(candidate, overrides, {
      stats: ctx.hud.stats, previous: compileLinks(this.base, overrides),
    }).errors.find(e => e.chain === pos.chain)?.reason;
    if (reason) return reason;
    if (def.kind === 'modifier') return '需要左侧法术';
    if (def.kind === 'trigger') return '需要放在两个法术之间';
    if (def.kind === 'summon') return '军团编制不足';
    return '暂无可放入此组件的格位';
  }

  submit(ctx: UIContext, accepted?: () => void) {
    if (!this.dirty || !this.compile(ctx).ok) return;
    const links = structuredClone(this.links);
    ctx.send('editLinks', ctx.hud.phase === 'sanctuary' ? { links, pool: structuredClone(this.pool) } : { links }, undefined, () => {
      this.beforeArrange = undefined;
      accepted?.();
    });
  }

  private replaceModuleInstance(old: ModuleInstance | null | undefined, replacement: ModuleInstance | null) {
    if (old) {
      const inChain = this.links.find(l => l.slots.some(m => m.uid === old.uid));
      if (inChain) {
        const at = inChain.slots.findIndex(m => m.uid === old.uid);
        inChain.slots.splice(at, 1, ...(replacement ? [replacement] : []));
        return;
      }
      this.pool = this.pool.filter(m => m.uid !== old.uid);
    }
    if (replacement) {
      const empty = this.links.find(l => l.slots.length === 0);
      if (!old && empty) empty.slots.push(replacement);
      else this.pool.push(replacement);
    }
  }

  starters(ctx: UIContext) {
    this.sync(ctx);
    const area = el('section', 'ds-starters', el('h3', '', '开局模块'));
    const primary = this.primaryModule();
    const mainSelect = el('select');
    mainSelect.dataset.key = 'starter-main';
    for (const def of selectable) {
      mainSelect.add(new Option(def.name + (elementOfModule(def.id) ? ' (' + elements[elementOfModule(def.id)!] + ')' : ''),
        def.id, false, def.id === primary?.id));
    }
    mainSelect.onchange = () => {
      const def = selectable.find(m => m.id === mainSelect.value);
      if (!def) return;
      const replacement: ModuleInstance = { id: def.id, uid: primary?.uid ?? 'starter' };
      this.replaceModuleInstance(primary, replacement);
      ctx.refresh();
    };
    area.append(el('label', 'ds-row', '首发主技', mainSelect));
    if (!this.picks.length) {
      area.append(el('p', 'ds-muted', '在星图解锁开局自选模块，可额外携入两枚。'));
    } else {
      this.picks.forEach((pick, index) => {
        const select = el('select');
        select.dataset.key = 'starter-' + index;
        select.add(new Option('暂不携入', ''));
        for (const def of selectable) {
          select.add(new Option(def.name + (elementOfModule(def.id) ? ' (' + elements[elementOfModule(def.id)!] + ')' : ''),
            def.id, false, def.id === pick?.id));
        }
        select.onchange = () => {
          const def = selectable.find(m => m.id === select.value);
          const replacement = def ? { id: def.id, uid: this.freshUid() } : null;
          this.replaceModuleInstance(pick, replacement);
          this.picks[index] = replacement;
          ctx.refresh();
        };
        area.append(el('label', 'ds-row', '自选 ' + (index + 1), select));
      });
    }
    if (this.dirty) {
      const error = this.compile(ctx).errors[0]?.reason;
      area.append(el('p', error ? 'ds-danger' : 'ds-muted',
        error ? error + '，请在法阵调整' : '未保存的模块不会随队出征。可在法阵编排。'),
        el('div', 'ds-row', button('取消修改', () => this.cancel(ctx), 'ds-quiet'),
          button('保存开局模块', () => this.submit(ctx), 'ds-secondary', error)));
    }
    return area;
  }

  private freshUid() {
    let uid: string;
    do { uid = 'starter-pick-' + ++this.sequence; } while (this.all().some(m => m.uid === uid));
    return uid;
  }

  render(ctx: UIContext) {
    this.sync(ctx);
    const starting = ctx.hud.phase === 'sanctuary';
    const selected = this.links[this.chain];
    const current = selected?.slots[this.slot];
    const result = this.compile(ctx);
    const counts = poolCounts(this.pool);
    const options = this.pool.filter(m => MODULE_BY_ID[m.id].kind === groups[this.group]);
    const targets: { cell: HTMLButtonElement; pos: Slot }[] = [];
    const highlight = (module = options[0]) => {
      for (const { cell, pos } of targets) cell.classList.toggle('ds-slot-target', !!module && this.canPlace(ctx, module, pos));
    };

    const presentElements = new Set<Element>();
    for (const chain of result.ok ? result.chains : []) {
      for (const seg of chain.segments) if (seg.element) presentElements.add(seg.element);
    }
    if (!result.ok) {
      for (const link of this.links) {
        for (const m of link.slots) {
          const elem = elementOfModule(m.id);
          if (elem) presentElements.add(elem);
        }
      }
    }

    const left = el('section', 'ds-column ds-chains',
      el('div', 'ds-chains-head',
        el('h2', '', starting ? '开局法阵' : '本局法阵'),
        el('div', 'ds-chains-actions',
          this.beforeArrange && this.dirty && key(button('撤销整理', () => this.undoArrange(ctx), 'ds-quiet'), 'undo-arrange'),
          key(button('自动整理法阵', () => this.autoArrange(ctx), 'ds-secondary ds-auto-arrange'), 'auto-arrange'))));
    left.dataset.scroll = 'chains';
    left.append(reactionSummaryBar(presentElements));

    const right = el('section', 'ds-column ds-modules');
    right.dataset.scroll = 'modules';
    for (const [i, link] of this.links.entries()) {
      const cells = el('div', 'ds-link-row', el('strong', '', '链 ' + (i + 1)));
      const errors = result.errors.filter(e => e.chain === i);
      const warnings = result.warnings.filter(e => e.chain === i);
      for (let j = 0; j < link.capacity; ++j) {
        const m = link.slots[j];
        const gap = j > link.slots.length;
        const cell = button('', () => {
          // A gap cannot be filled yet. Jump to the first fillable cell of this chain instead.
          this.chain = i;
          this.slot = gap ? link.slots.length : j;
          if (gap) this.lastHint = `已跳到链 ${i + 1} 第 ${link.slots.length + 1} 格`;
          ctx.refresh();
        }, 'ds-spell-cell');
        cell.classList.toggle('ds-slot-gap', gap);
        if (gap) cell.setAttribute('aria-description', '需要先填左侧空位，点击跳到可填格');
        cell.append(m ? moduleIcon(m.id) : icon(gap ? 'lock' : 'plus'));
        targets.push({ cell, pos: { chain: i, slot: j } });
        if (m) {
          const elem = elementOfModule(m.id);
          if (elem) cell.dataset.element = elem;
          cell.append(el('span', 'ds-spell-name', (m.id === 'trig_kill' ? '击杀触发' : MODULE_BY_ID[m.id].name)));
        }
        cell.dataset.key = `spell-${i}-${j}`;
        const error = errors.find(e => e.slot === j)?.reason;
        cell.setAttribute('aria-label', `链 ${i + 1} 第 ${j + 1} 格 ${m ? MODULE_BY_ID[m.id].name : '空位'} ${gap ? '需要先填左侧空位' : error ?? ''}`);
        cell.setAttribute('aria-pressed', String(i === this.chain && j === this.slot));
        if (error) cell.setAttribute('aria-invalid', 'true');
        cells.append(cell);
      }
      const baseCapacity = ctx.save?.permanent.starter[i]?.capacity;
      left.append(cells);
      if (!starting && baseCapacity && link.capacity > baseCapacity) left.append(el('small', 'ds-muted', '临时扩展 ' + (link.capacity - baseCapacity) + ' 格'));
      for (const e of [...errors, ...warnings]) {
        left.append(el('p', errors.includes(e) ? 'ds-danger' : 'ds-warning', `第 ${e.slot + 1} 格　${e.reason}`));
      }
    }
    const name = current ? current.id === 'trig_kill' ? '击杀触发' : MODULE_BY_ID[current.id].name : '空位';
    left.append(el('h3', '', `链 ${this.chain + 1}　第 ${this.slot + 1} 格　${name}`));
    if (this.lastHint) left.append(el('p', 'ds-boon-ready', this.lastHint));
    if (current) left.append(el('p', 'ds-muted', description(current.id, ctx)));
    if (current) left.append(button('移回组件池', () => {
      this.pool.push(...selected.slots.splice(this.slot, 1));
      this.lastHint = '已移回组件池。全法阵至少保留 1 个主动核心或召唤技能即可保存。';
      ctx.refresh();
    }, 'ds-secondary'));
    const compiled = result.chains[this.chain];
    if (compiled?.segments.length) {
      left.append(el('h3', '', '连携预览'));
      compiled.segments.forEach((seg, i) => left.append(preview(seg, ctx, !i && !compiled.passive)));
      for (const binding of compiled.bindings) {
        left.append(el('p', 'ds-muted', binding.def.id === 'trig_kill' ? '击杀触发' : binding.def.name, binding.loop ? '　回指首段' : '　触发右段', '　倍率 ', binding.def.multiplier));
      }
    }
    left.append(renderReactionGuide());

    right.append(el('h2', '', starting ? '开局组件池' : '本局组件池'),
      segments(['核心', '召唤', '触发', '修饰'].map((label, i) => label + ' ' + counts[groups[i]]),
        this.group, i => { this.group = i; ctx.refresh(); }));
    highlight();
    const grouped = new Map<ModuleId, ModuleInstance[]>();
    for (const m of options) grouped.set(m.id, [...grouped.get(m.id) ?? [], m]);
    for (const [id, copies] of grouped) {
      const next = copies[0];
      const target = this.smartTarget(ctx, next);
      const elem = elementOfModule(id);
      const hints = elem ? reactionHintsForElement(elem, presentElements) : [];
      const place = button('', () => {
        const index = this.pool.indexOf(next);
        if (index < 0 || !target) return;
        this.pool.splice(index, 1);
        const displaced = this.links[target.chain].slots.splice(target.slot, 1, next);
        this.pool.push(...displaced);
        this.chain = target.chain;
        this.slot = target.slot;
        const kind = MODULE_BY_ID[id].kind;
        this.lastHint = kind === 'trigger'
          ? '已放入触发器，再点一个法术即可完成联动。'
          : '';
        const updated = poolCounts(this.pool);
        const tail = target.slot === this.links[target.chain].slots.length - 1;
        if (kind === 'trigger' && tail) {
          // Show the spells that complete this link, so the next tap finishes it.
          const next = id === 'trig_minion' ? [1] : [0, 1];
          const group = next.find(g => updated[groups[g]] > 0);
          if (group !== undefined) this.group = group;
        }
        if (!this.pool.some(m => MODULE_BY_ID[m.id].kind === groups[this.group])) {
          this.group = Math.max(0, groups.findIndex(group => updated[group] > 0));
        }
        ctx.refresh();
      }, 'ds-module-pick', target ? '' : this.placementReason(ctx, next));
      place.onmouseenter = place.onfocus = () => highlight(next);
      place.onmouseleave = place.onblur = () => highlight();
      place.dataset.key = 'module-' + id;
      place.append(moduleIcon(id), el('span', '',
        el('strong', '', elementBadge(elem), ' ', id === 'trig_kill' ? '击杀触发' : MODULE_BY_ID[id].name, ' ×', copies.length),
        el('span', 'ds-muted', description(id, ctx)),
        hints.length ? el('span', 'ds-boon-ready', '可触发 ' + hints.map(h => h.name).join('　')) : null));
      right.append(place);
    }
    if (!options.length) right.append(el('p', 'ds-muted', starting && !this.picks.length
      ? '暂无自选组件。可在星图解锁开局自选模块。' : '该分类暂无可用模块。'));
    if (starting && this.picks.length) right.append(el('p', 'ds-muted', '可在出征页调整首发主技与自选模块。'));
    const error = result.errors[0]?.reason;
    const paused = ctx.hud.phase === 'paused';
    let primary: HTMLButtonElement;
    if (paused) {
      // One tap back to combat: resume when clean, save and resume when dirty.
      primary = this.dirty
        ? button('保存并继续', () => this.submit(ctx, () => ctx.send('resume')), 'ds-primary', error)
        : button('继续', () => ctx.resume(), 'ds-primary');
      key(primary, 'resume').dataset.autofocus = 'true';
    } else {
      primary = key(button('保存法阵', () => this.submit(ctx), 'ds-primary', error), 'save-links');
      if (!error && !this.dirty) {
        // Nothing to save is not a gate, so no lock glyph.
        primary.setAttribute('aria-disabled', 'true');
        primary.setAttribute('aria-description', '法阵已生效');
      }
    }
    const summary = this.dirty ? '尚未生效' + (error ? '　' + error : '') : error || '法阵已生效';
    const footer = el('footer', 'ds-action', el('div', 'ds-summary', summary),
      this.dirty && button('取消修改', () => this.cancel(ctx), 'ds-quiet'), primary);
    return { left, right, footer };
  }
}
