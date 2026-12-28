import { MAGE_MODULES, MODULE_BY_ID } from '../data';
import { compileLinks, FIXED_STARTER, rootCooldownTicks, triggerTicks, type BoundSegment, type Compilation } from '../systems/RuleCompiler';
import type { DeepReadonly, Element, ModuleId, ModuleInstance, RuleOverrides, SpellLink, StatBonuses } from '../types/game';
import { button, el, elementBadge, icon, moduleIcon, segments, type UIContext } from './shared';

const groups = ['core', 'summon', 'trigger', 'modifier'] as const;
const elements: Record<Element, string> = { fire: '火', water: '水', ice: '冰', lightning: '雷' };
const selectable = MAGE_MODULES.filter(m => m.kind !== 'modifier');
const key = <T extends HTMLElement>(node: T, id: string): T => { node.dataset.key = id; return node; };
const keyOf = (links: SpellLink[], pool: ModuleInstance[]) =>
  JSON.stringify([links, pool.map(m => [m.uid, m.id]).sort()]);

export const BINARY_REACTION_GUIDE: readonly {
  a: Element; b: Element; name: string; effect: string; short: string; plain: string;
}[] = [
  { a: 'fire', b: 'water', name: '蒸发', effect: '水→火 1.5× / 火→水 2.0×', short: '蒸发 1.5~2.0×', plain: '基础倍率为先水后火 1.5 倍，先火后水 2 倍' },
  { a: 'fire', b: 'ice', name: '融化', effect: '冰→火 2.0× / 火→冰 1.5×', short: '融化 1.5~2.0×', plain: '基础倍率为先冰后火 2 倍，先火后冰 1.5 倍' },
  { a: 'water', b: 'ice', name: '冻结', effect: '冻结后重击可碎冰，火可融化', short: '冻结', plain: '重击碎冰，火焰融化。首领改为削韧并易伤' },
  { a: 'water', b: 'lightning', name: '感电', effect: '水雷共存，雷电在潮湿敌人间跳跃', short: '感电连锁', plain: '水雷共存时，雷电波及附近潮湿敌人' },
  { a: 'fire', b: 'lightning', name: '超载', effect: '火焰爆炸，击退首领以外的敌人', short: '超载爆炸', plain: '火焰爆炸，击退首领以外的敌人' },
  { a: 'ice', b: 'lightning', name: '超导', effect: '范围冰伤，护甲降低 35%，全抗降低 35 个百分点', short: '超导破甲', plain: '范围冰伤，护甲降低 35%，全抗降低 35 个百分点' },
];

const TRIUNE_REACTION_GUIDE: readonly { elements: readonly Element[]; name: string; effect: string }[] = [
  { elements: ['water', 'ice', 'fire'], name: '极热冰爆', effect: '本次伤害基础倍率 2.5 倍，另引爆大片火焰' },
  { elements: ['water', 'lightning', 'fire'], name: '等离子风暴', effect: '雷暴席卷周围，另降下至多 3 道追雷' },
  { elements: ['water', 'lightning', 'ice'], name: '绝对零域', effect: '冻结敌人，首领改为削韧并易伤。护甲降低 50%，全抗降低 50 个百分点' },
  { elements: ['fire', 'lightning', 'ice'], name: '棱镜湮灭', effect: '奥术爆炸，对首领部件造成 2 倍伤害' },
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

/** A reaction trigger cannot supply the second element needed to start itself. */
export function reachableElements(result: Compilation) {
  const reachable = new Map<string, Element | null>();
  if (!result.ok) return reachable;
  const present = new Set<Element>();
  let previousSize: number;
  do {
    previousSize = reachable.size;
    for (const chain of result.chains) for (const segment of chain.segments) {
      if (reachable.has(segment.uid)) continue;
      const binding = chain.bindings.find(b => !b.loop && b.right === segment.uid);
      if (binding?.left) {
        if (!reachable.has(binding.left)) continue;
        if (binding.def.id === 'trig_reaction') {
          const source = reachable.get(binding.left);
          if (!source || !reactionHintsForElement(source, present).length) continue;
        }
      }
      const element = segment.units > 0 ? segment.element : null;
      reachable.set(segment.uid, element);
      if (element) present.add(element);
    }
  } while (reachable.size !== previousSize);
  return reachable;
}

function projection(result: Compilation, overrides: RuleOverrides) {
  const reachable = reachableElements(result);
  const present = new Set([...reachable.values()].filter((e): e is Element => !!e));
  const names = activeReactionsForElements(present).map(r => r.name);
  if (names.includes('冻结') && result.chains.some(chain =>
    chain.segments.some(s => s.spell.heavy && reachable.has(s.uid)))) names.push('碎冰');
  if (overrides.leg_triune) {
    for (const r of TRIUNE_REACTION_GUIDE) if (r.elements.every(e => present.has(e))) names.push(r.name);
  }
  return { present, names };
}

function projectLinks(links: DeepReadonly<SpellLink[]>, overrides: RuleOverrides, stats: StatBonuses) {
  const snapshot = links.map(l => ({ capacity: l.capacity, slots: [...l.slots] }));
  const previous = compileLinks(snapshot, overrides);
  return projection(compileLinks(snapshot, overrides, { stats, previous }), overrides);
}

export function effectiveSpellElements(links: DeepReadonly<SpellLink[]>, overrides: RuleOverrides = {}, stats: StatBonuses = {}) {
  return projectLinks(links, overrides, stats).present;
}

export function projectSpellReactions(links: DeepReadonly<SpellLink[]>, overrides: RuleOverrides = {}, stats: StatBonuses = {}) {
  return projectLinks(links, overrides, stats).names;
}

function moduleName(id: ModuleId) {
  const def = MODULE_BY_ID[id];
  return def.kind === 'trigger' && id !== 'trig_cwdt' ? def.name + '触发' : def.name;
}

function isSpell(module: ModuleInstance) {
  const kind = MODULE_BY_ID[module.id].kind;
  return kind === 'core' || kind === 'summon';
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

/** Keep every installed instance in its original slot. Only fill legal, empty tails. */
export function autoArrangeLinks(
  modules: readonly ModuleInstance[],
  capacities: readonly number[],
  rules: RuleOverrides = {},
  stats: StatBonuses = {},
  retainedLinks?: readonly SpellLink[],
): SpellLink[] {
  const chains: SpellLink[] = capacities.map((capacity, i) => ({
    capacity, slots: retainedLinks?.[i]?.slots.map(m => ({ ...m })) ?? [],
  }));
  // Standalone simulations may use a local UID. In the editor we always have the actual fixed instance.
  const starter = modules.find(m => m.uid === FIXED_STARTER.uid) ?? modules.find(m => m.id === FIXED_STARTER.id);
  if (!retainedLinks && starter?.id === FIXED_STARTER.id && chains.length) chains[0].slots.push({ ...starter });
  const previous = compileLinks(chains, rules);
  const validate = () => compileLinks(chains, rules, {
    stats, capacities, previous, lockedRootUid: retainedLinks ? FIXED_STARTER.uid : starter?.uid,
  });
  if (!validate().ok) return chains;
  const used = new Set(chains.flatMap(l => l.slots.map(m => m.uid)));
  const free = modules.filter(m => !used.has(m.uid));
  const spells = free.filter(isSpell);
  const triggers = free.filter(m => MODULE_BY_ID[m.id].kind === 'trigger' && m.id !== 'trig_cwdt');
  const modifiers = free.filter(m => MODULE_BY_ID[m.id].kind === 'modifier');
  const append = (chain: SpellLink, ...tail: ModuleInstance[]) => {
    if (chain.slots.length + tail.length > chain.capacity || tail.some(m => used.has(m.uid))) return false;
    chain.slots.push(...tail.map(m => ({ ...m })));
    if (!validate().ok) {
      chain.slots.length -= tail.length;
      return false;
    }
    tail.forEach(m => used.add(m.uid));
    return true;
  };

  for (const chain of chains) {
    if (chain.slots.length || !spells.length) continue;
    const { present } = projection(validate(), rules);
    const distinct = spells.findIndex(m => {
      const element = elementOfModule(m.id);
      return element && !present.has(element);
    });
    const index = Math.max(0, distinct);
    if (append(chain, spells[index])) spells.splice(index, 1);
  }
  for (const trigger of triggers) {
    if (!spells.length && !rules.leg_mobius) break;
    const tail = spells.length ? [trigger, spells[0]] : [trigger];
    if (chains.some(chain => append(chain, ...tail)) && tail.length > 1) spells.shift();
  }

  for (const mod of modifiers) {
    const def = MODULE_BY_ID[mod.id];
    const converts = def.kind === 'modifier' && def.convert;
    const current = validate();
    const eligible = chains.filter((chain, index) => {
      if (!chain.slots.length || chain.slots.length >= chain.capacity) return false;
      const segment = current.chains[index]?.segments.at(-1);
      return !converts || !segment?.modifiers.some(m => elementOfModule(m.id));
    });
    if (!eligible.length) continue;
    // A conversion that would erase an existing reaction stays in the pool for manual review.
    if (converts) {
      const names = projection(current, rules).names;
      const matching = eligible.find(chain => {
        chain.slots.push(mod);
        const next = validate();
        chain.slots.pop();
        const projected = projection(next, rules).names;
        return next.ok && names.every(name => projected.includes(name));
      });
      if (matching) append(matching, mod);
      continue;
    }
    eligible.some(chain => append(chain, mod));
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
      mod_cryo: '转为冰，暴击率提高 8 个百分点', mod_electro: '转为雷，主动施法或仆从攻击加快 15%，自爆灵改为冲锋加速',
      mod_multishot: '增加弹数、落点、光刃或召唤数', mod_pierce_chain: '增加穿透、连锁或重复打击',
      mod_expand: '扩大范围，部分法术持续更久', mod_focus: '伤害提高 45%，精通提高 40，核心法术半径缩小 20%',
    })[def.id];
  }
  if (def.kind === 'trigger') {
    const chance = Number((def.chance + (id === 'trig_hit' ? ctx.hud.stats.triggerChance : 0)).toFixed(9));
    const guaranteed = Math.floor(chance);
    const percent = Number(((chance - guaranteed) * 100).toFixed(2));
    const probability = chance <= 1 ? '触发率 ' + Number((chance * 100).toFixed(2)) + '%'
      : '必发 ' + guaranteed + ' 次' + (percent ? '，另有 ' + percent + '% 再发一次' : '');
    const condition = def.id === 'trig_cwdt' ? '累计损失生命上限的 15% 时，'
      : def.id === 'trig_minion' ? '仆从每攻击 3 次，末击命中或任一击暴击时，' : '';
    return `${condition}${probability}　间隔 ${(triggerTicks(def.id, ctx.hud.stats.triggerCdr) / 60).toFixed(2)}\u00a0秒　触发倍率 ${def.multiplier}`;
  }
  return `基础冷却 ${def.cooldown} 秒　${def.kind === 'summon' ? '每只需 ' + def.cost + ' 个军团名额' : def.range ? '射程 ' + def.range + ' 米' : '以自身为中心'}`;
}

function preview(segment: BoundSegment, ctx: UIContext, isRoot: boolean) {
  const { spell, element } = segment;
  const stats = ctx.hud.stats;
  const lines = ['数量 ' + segment.count];
  if (!element) lines.unshift(spell.damageType === 'arcane' ? '奥术' : '物理');
  if (isRoot) {
    const ticks = rootCooldownTicks(spell.cooldown, stats.cooldownReduction, stats.castSpeed, segment.castSpeed);
    lines.push('冷却 ' + (ticks / 60).toFixed(2) + '\u00a0秒');
    if (spell.kind === 'core') {
      const crit = Math.min(1, stats.critChance + segment.critBonus);
      const hit = (spell.flatDamage + spell.spellRatio * stats.spellPower) * (1 + segment.damageBonus) * segment.damageFactor;
      const avg = hit * (1 + crit * (stats.critDamage - 1)) * 60 / ticks;
      lines.push('按一击估算，秒伤约\u00a0' + avg.toFixed(1));
    }
  } else lines.push('由触发器施放');
  if (spell.radius) {
    const radius = spell.radius * Math.sqrt(1 + stats.areaBonus) * Math.max(0.2, 1 + segment.radiusBonus);
    lines.push((spell.id === 'core_chainlightning' ? '跳距 ' : '半径 ') + Number(radius.toFixed(2)) + '\u00a0米');
  }
  if (segment.overwritten.length) {
    const covered = segment.modifiers.filter(m => segment.overwritten.includes(m.uid));
    lines.push(covered.map(m => moduleName(m.id)).join('、') + '已被覆盖');
  }
  if (segment.pierces) lines.push('穿透 ' + segment.pierces);
  if (segment.chains) lines.push('连锁 ' + segment.chains);
  return el('p', 'ds-muted', elementBadge(element), ' ', spell.name + '　' + lines.join('　'));
}

function reactionSummaryBar(names: readonly string[], valid: boolean) {
  return el('p', 'ds-reaction-synergy', el('strong', '', '元素反应　'),
    !valid ? '补全法阵后可预览' : names.join('、') || '暂无，试试搭配不同元素');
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
  const frozen = elementBadge('frozen');
  grid.append(el('div', 'ds-reaction-guide-row',
    el('span', 'ds-reaction-formula', frozen, ' + 重击'),
    el('strong', '', '碎冰'),
    el('span', 'ds-muted', '打破冰封，造成范围物理伤害')));
  const triHead = el('p', 'ds-muted ds-triune-head', '装备「三相天灾」，在 3 秒内对同一敌人附着三种不同元素');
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

type Draft = { links: SpellLink[]; pool: ModuleInstance[] };
type Placement = Slot & { links: SpellLink[]; companion?: ModuleInstance; compilation: Compilation };

export function describeSpellChanges(
  before: SpellLink[], after: SpellLink[], overrides: RuleOverrides = {}, stats: StatBonuses = {},
): string[] {
  const positions = (links: SpellLink[]) => new Map(links.flatMap((l, chain) =>
    l.slots.map((module, slot) => [module.uid, { module, slot, chain }] as const)));
  const old = positions(before);
  const next = positions(after);
  const label = (module: ModuleInstance) =>
    (MODULE_BY_ID[module.id].kind === 'summon' ? '召唤 ' : '') + moduleName(module.id);
  const changes = (links: SpellLink[], other: typeof old) => links.flatMap((link, chain) => {
    const entries = link.slots.flatMap((m, slot) => other.has(m.uid) ? [] : [`第 ${slot + 1} 格 ${label(m)}`]);
    return entries.length ? [`第 ${chain + 1} 链${entries.join('、')}`] : [];
  });
  const lost = changes(before, next);
  const added = changes(after, old);
  const changed = after.flatMap((link, i) => {
    const from = before[i]?.slots[0];
    const to = link.slots[0];
    return from?.uid === to?.uid ? [] : [
      `第 ${i + 1} 链主技　${from ? moduleName(from.id) : '空位'} → ${to ? moduleName(to.id) : '空位'}`,
    ];
  });
  const at = ({ chain, slot }: Slot) => `第 ${chain + 1} 链第 ${slot + 1} 格`;
  const moves = [...next.values()].flatMap(b => {
    const a = old.get(b.module.uid);
    return !a || (a.chain === b.chain && a.slot === b.slot) ? [] :
      [label(b.module) + '　' + at(a) + ' → ' + at(b)];
  });
  const prevNames = projectSpellReactions(before, overrides, stats);
  const nextNames = projectSpellReactions(after, overrides, stats);
  const losses = prevNames.filter(n => !nextNames.includes(n));
  const gains = nextNames.filter(n => !prevNames.includes(n));
  return [
    ...(lost.length ? lost.map(line => '换出　' + line) : []),
    (lost.length ? '' : '换出　无　') + '失去反应　' + (losses.join('、') || '无'),
    '新增反应　' + (gains.join('、') || '无'),
    ...(added.length ? added.map(line => '换入　' + line) : ['换入　无']),
    ...changed, ...moves,
  ];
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
  private beforeArrange?: Draft & Slot & { group: number };
  private arrangeNote = '';
  private arrangeReason = '';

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
    const extras = this.all().filter(m => m.uid !== FIXED_STARTER.uid);
    this.picks = Array.from({ length: p?.meta.starter ?? 0 }, (_, i) => extras[i] ?? null);
    this.lastHint = '';
    this.clearArrange();
    this.selectDefault(ctx);
  }

  private all() { return [...this.links.flatMap(l => l.slots), ...this.pool]; }
  get dirty() { return this.original !== keyOf(this.links, this.pool); }

  private clearArrange() {
    this.beforeArrange = undefined;
    this.arrangeNote = '';
    this.arrangeReason = '';
  }

  private selectDefault(ctx: UIContext) {
    const candidates = [...new Map(this.pool.map(m => [m.id, m])).values()];
    const preferRoot = candidates.some(isSpell);
    const target = defaultSpellSlot(this.links, preferRoot, pos =>
      candidates.some(module => this.placement(ctx, module, pos)))
      ?? defaultSpellSlot(this.links, preferRoot)
      ?? (this.links[0]?.slots[1] ? { chain: 0, slot: 1 } : undefined);
    this.chain = target?.chain ?? 0;
    this.slot = target?.slot ?? 0;
    const first = candidates.find(m => target && this.placement(ctx, m, target)) ?? candidates[0];
    this.group = first ? groups.indexOf(MODULE_BY_ID[first.id].kind) : 0;
  }

  private compile(ctx: UIContext, links = this.links) {
    const equipped = rules(ctx);
    const previous = compileLinks(this.base, equipped);
    return compileLinks(links, equipped, {
      capacities: this.base.map(l => l.capacity), stats: ctx.hud.stats,
      previous, lockedRootUid: FIXED_STARTER.uid,
    });
  }

  /** A trigger needs an actual companion in the pool, or a valid existing binding or loop. */
  private placement(ctx: UIContext, module: ModuleInstance, { chain, slot }: Slot): Placement | undefined {
    const link = this.links[chain];
    if (!link || (!chain && !slot) || module.uid === FIXED_STARTER.uid ||
        slot < 0 || slot >= link.capacity || slot > link.slots.length) return;
    const slots = [...link.slots];
    slots.splice(slot, 1, module);
    const links = this.links.map((entry, i) => i === chain ? { ...entry, slots } : entry);
    const compilation = this.compile(ctx, links);
    if (compilation.ok) return { chain, slot, links, compilation };
    if (slots.length >= link.capacity || slot !== slots.length - 1 || MODULE_BY_ID[module.id].kind !== 'trigger') return;
    const companion = this.pool.find(m => isSpell(m) && m.uid !== FIXED_STARTER.uid);
    if (!companion) return;
    slots.push(companion);
    const completed = this.compile(ctx, links);
    if (completed.ok) return { chain, slot, links, companion, compilation: completed };
  }

  private smartTarget(ctx: UIContext, module: ModuleInstance): Placement | undefined {
    const selected = this.links[this.chain];
    const direct = this.placement(ctx, module, { chain: this.chain, slot: this.slot });
    if (direct) return direct;
    if (selected) {
      const tail = this.placement(ctx, module, { chain: this.chain, slot: selected.slots.length });
      if (tail) return tail;
    }
    for (const [chain, link] of this.links.entries()) {
      const target = this.placement(ctx, module, { chain, slot: link.slots.length });
      if (target) return target;
    }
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
    this.sync(ctx);
    return this.compile(ctx).errors[0]?.reason;
  }

  private cancel(ctx: UIContext) {
    this.discard(ctx);
    ctx.refresh();
  }

  private autoArrange(ctx: UIContext) {
    const all = this.all();
    const capacities = this.base.map(l => l.capacity);
    const overrides = rules(ctx);
    const arranged = autoArrangeLinks(all, capacities, overrides, ctx.hud.stats, this.links);
    const used = new Set(arranged.flatMap(l => l.slots.map(m => m.uid)));
    const pool = all.filter(m => !used.has(m.uid));
    if (!this.compile(ctx, arranged).ok) return;
    this.lastHint = '';
    if (keyOf(arranged, pool) !== keyOf(this.links, this.pool)) {
      this.beforeArrange = structuredClone({
        links: this.links, pool: this.pool, chain: this.chain, slot: this.slot, group: this.group,
      });
      this.links = arranged;
      this.pool = pool;
      this.selectDefault(ctx);
    }
    // A second click with no changes must keep the first undo point.
    const blocked = pool.find(m => !this.smartTarget(ctx, m));
    this.arrangeReason = blocked ? moduleName(blocked.id) + '　' + this.placementReason(blocked)
      : pool.length ? '已保留原有法术和反应，点选格子可调整。' : '';
    this.arrangeNote = (this.beforeArrange ? '已整理，待保存' : '无需整理') + '　' +
      (pool.length ? `未编入 ${pool.length} 枚` : '已全部编入');
    ctx.refresh();
  }

  private undoArrange(ctx: UIContext) {
    const before = this.beforeArrange;
    if (!before) return;
    this.clearArrange();
    this.links = before.links;
    this.pool = before.pool;
    this.chain = before.chain;
    this.slot = before.slot;
    this.group = before.group;
    this.lastHint = '已撤销整理。';
    ctx.refresh();
  }

  private placementReason(module: ModuleInstance): string {
    const def = MODULE_BY_ID[module.id];
    if (def.kind === 'trigger') {
      if (def.id === 'trig_minion' && !this.links.some(l => l.slots.some(m => MODULE_BY_ID[m.id].kind === 'summon'))) {
        return '请先编入召唤法术，再接此触发器。';
      }
      if (!this.pool.some(isSpell)) return '右侧还缺 1 门法术。可先将核心或召唤移回组件池。';
      if (def.id === 'trig_cwdt') return '将受伤施法放在空链首格，再接核心或召唤。';
      return '在法术后留两格，先放触发器，再接法术。';
    }
    if (def.kind === 'modifier') {
      if (def.id === 'mod_pierce_chain') return '将「穿链」放在适用的法术后，效果已满时无法再加。';
      return '在适用的法术后留一格，效果已满时无法再加。';
    }
    return '选一门法术替换，或腾出一条链。';
  }

  submit(ctx: UIContext, accepted?: () => void) {
    this.sync(ctx);
    if (!this.dirty || !this.compile(ctx).ok) return;
    const links = structuredClone(this.links);
    ctx.send('editLinks', ctx.hud.phase === 'sanctuary' ? { links, pool: structuredClone(this.pool) } : { links }, undefined, () => {
      this.clearArrange();
      accepted?.();
    });
  }

  /** Return only the unbound suffix when an explicit removal would leave a hole or a dangling trigger. */
  private remove(ctx: UIContext, chain: number, slot: number) {
    const link = this.links[chain];
    if ((!chain && !slot) || !link.slots[slot] || link.slots[slot].uid === FIXED_STARTER.uid) return [];
    const removed = link.slots.splice(slot, 1);
    while (link.slots.length && this.compile(ctx).errors.some(error => error.chain === chain)) {
      if (!chain && link.slots.length === 1) break;
      removed.push(link.slots.pop()!);
    }
    return removed;
  }

  private replaceExtra(ctx: UIContext, old: ModuleInstance | null, replacement: ModuleInstance | null) {
    this.clearArrange();
    this.lastHint = '';
    if (old) {
      const chain = this.links.findIndex(l => l.slots.some(m => m.uid === old.uid));
      if (chain >= 0) {
        const slot = this.links[chain].slots.findIndex(m => m.uid === old.uid);
        const direct = replacement && this.placement(ctx, replacement, { chain, slot });
        if (direct && !direct.companion) {
          this.links = direct.links;
          this.selectDefault(ctx);
          return;
        }
        this.pool.push(...this.remove(ctx, chain, slot).slice(1));
      } else this.pool = this.pool.filter(m => m.uid !== old.uid);
    }
    if (replacement) {
      const empty = this.links.find((l, i) => i > 0 && !l.slots.length);
      if (empty && isSpell(replacement)) empty.slots.push(replacement);
      else this.pool.push(replacement);
    }
    this.selectDefault(ctx);
  }

  starters(ctx: UIContext) {
    this.sync(ctx);
    const area = el('section', 'ds-starters', el('h3', '', '开局模块'),
      el('div', 'ds-row ds-starter-fixed', icon('lock'), el('strong', '', moduleName(FIXED_STARTER.id)),
        el('span', 'ds-muted', '第一链首格锁定')));
    if (!this.picks.length) {
      area.append(el('p', 'ds-muted', '解锁「开局自选模块带入」可多带 1 至 2 枚。'));
    } else {
      this.picks.forEach((pick, index) => {
        const select = key(el('select'), 'starter-' + index);
        select.add(new Option('暂不携入', ''));
        for (const def of selectable) {
          const element = elementOfModule(def.id);
          const suffix = element ? '　' + elements[element] : def.kind === 'trigger' ? '　需配对' : '';
          select.add(new Option(moduleName(def.id) + suffix, def.id, false, def.id === pick?.id));
        }
        select.onchange = () => {
          const def = selectable.find(m => m.id === select.value);
          const replacement = def ? { id: def.id, uid: this.freshUid() } : null;
          this.replaceExtra(ctx, pick, replacement);
          this.picks[index] = replacement;
          ctx.refresh();
        };
        area.append(el('label', 'ds-row', '额外自选 ' + (index + 1), select));
      });
      area.append(el('p', 'ds-muted', this.pool.length
        ? this.pool.map(m => moduleName(m.id)).join('、') + '尚在组件池，编入法阵后生效。'
        : '核心或召唤可放在链首自动施放，触发器需搭配法术。'));
    }
    if (this.dirty) {
      const error = this.compile(ctx).errors[0]?.reason;
      area.append(el('p', error ? 'ds-danger' : 'ds-muted',
        error ? error + '，请到法阵页调整' : '出征时会保存这套法阵。'),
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

  private slotDescription(ctx: UIContext) {
    if (!this.chain && !this.slot) return '首格锁定余烬火球。点选其他格子继续编排。';
    const starting = ctx.hud.phase === 'sanctuary';
    const labels = ['核心', '召唤', '触发', '修饰'];
    const pos = { chain: this.chain, slot: this.slot };
    const available = groups.flatMap((group, i) => {
      const valid = (starting ? selectable : MAGE_MODULES).some(def => def.kind === group &&
        this.placement(ctx, { uid: 'preview-' + def.id, id: def.id }, pos));
      return valid ? [labels[i]] : [];
    });
    if (!available.length) {
      const link = this.links[this.chain];
      if (link?.slots[this.slot]) return '请先将此处的组件移回组件池。';
      if (link && this.slot + 1 < link.capacity) return '可放触发器，右侧需接核心或召唤。';
      return '末格不能只放触发器。可将核心或召唤放在空链首格。';
    }
    return '可放　' + available.join('、') + (available.includes('触发') ? '。触发器需搭配法术。' : '');
  }

  private place(ctx: UIContext, module: ModuleInstance, target: Placement) {
    if (!this.pool.some(m => m.uid === module.uid) || !target.compilation.ok) return;
    this.clearArrange();
    const prior = this.links[target.chain].slots[target.slot];
    this.pool = this.pool.filter(m => m.uid !== module.uid && m.uid !== target.companion?.uid);
    if (prior) this.pool.push(prior);
    this.links = target.links;
    this.chain = target.chain;
    this.slot = target.slot;
    this.lastHint = (prior ? moduleName(prior.id) + '已移回组件池。' : '') +
      (target.companion ? '已配对' + moduleName(target.companion.id) + '。' : '');
    const updated = poolCounts(this.pool);
    if (!updated[groups[this.group]]) this.group = Math.max(0, groups.findIndex(group => updated[group] > 0));
    ctx.refresh();
  }

  private arrangeSummary(ctx: UIContext) {
    const before = this.beforeArrange;
    const lines = before ? describeSpellChanges(before.links, this.links, rules(ctx), ctx.hud.stats) : [];
    if (this.arrangeReason) lines.push(this.arrangeReason);
    const details = key(el('div', 'ds-arrange-lines', el('strong', '', this.arrangeNote),
      ...lines.map(line => el('p', 'ds-muted', line))), 'arrange-details');
    details.tabIndex = 0;
    details.dataset.scroll = 'arrange-details';
    details.setAttribute('role', 'region');
    details.setAttribute('aria-label', '整理明细');
    const summary = el('div', 'ds-arrange-summary', details,
      before && key(button('撤销整理', () => {
        const root = details.closest('.ds-ui');
        this.undoArrange(ctx);
        root?.querySelector<HTMLElement>('[data-key=auto-arrange]')?.focus();
      }, 'ds-quiet'), 'undo-arrange'));
    summary.setAttribute('role', 'status');
    summary.setAttribute('aria-atomic', 'true');
    return summary;
  }

  render(ctx: UIContext) {
    this.sync(ctx);
    const starting = ctx.hud.phase === 'sanctuary';
    const selected = this.links[this.chain];
    const current = selected?.slots[this.slot];
    const locked = this.chain === 0 && this.slot === 0;
    const result = this.compile(ctx);
    const overrides = rules(ctx);
    const active = projection(result, overrides);
    const counts = poolCounts(this.pool);
    const options = this.pool.filter(m => MODULE_BY_ID[m.id].kind === groups[this.group]);
    const targets: { cell: HTMLButtonElement; pos: Slot }[] = [];
    const highlight = (module = options[0]) => {
      for (const { cell, pos } of targets) {
        cell.classList.toggle('ds-slot-target', !!module && !!this.placement(ctx, module, pos));
      }
    };
    const list = el('div', 'ds-chain-list');
    list.dataset.scroll = 'chain-list';
    const left = el('section', 'ds-column ds-chains',
      el('div', 'ds-chains-head',
        el('h2', '', starting ? '开局法阵' : '本局法阵'),
        el('div', 'ds-chains-actions',
          key(button('自动整理法阵', () => this.autoArrange(ctx), 'ds-secondary ds-auto-arrange'), 'auto-arrange'))),
      this.arrangeNote && this.arrangeSummary(ctx), list);
    left.dataset.scroll = 'chains';
    for (const [i, link] of this.links.entries()) {
      const cells = el('div', 'ds-link-row', el('strong', '', '链 ' + (i + 1)));
      const errors = result.errors.filter(e => e.chain === i);
      const warnings = result.warnings.filter(e => e.chain === i);
      const baseCapacity = ctx.save?.permanent.starter[i]?.capacity ?? link.capacity;
      const compiled = result.chains[i];
      for (let j = 0; j < link.capacity; ++j) {
        const m = link.slots[j];
        const gap = j > link.slots.length;
        const fixed = i === 0 && j === 0;
        const temporary = !starting && j >= baseCapacity;
        const cell = button('', () => {
          this.chain = i;
          this.slot = gap ? link.slots.length : j;
          this.lastHint = gap ? `请从第 ${i + 1} 链第 ${this.slot + 1} 格开始，依次向右编排。` : '';
          ctx.refresh();
        }, 'ds-spell-cell');
        cell.classList.toggle('ds-slot-gap', gap);
        cell.classList.toggle('ds-slot-empty', !m);
        cell.classList.toggle('ds-slot-locked', fixed);
        cell.classList.toggle('ds-slot-temporary', temporary);
        if (gap) cell.setAttribute('aria-description', '先填左侧空位，点此跳转');
        if (m) {
          const segment = compiled?.segments.find(s => s.uid === m.uid);
          const covered = compiled?.segments.some(s => s.overwritten.includes(m.uid));
          const elem = covered ? null : segment ? segment.element : elementOfModule(m.id);
          const glyph = moduleIcon(m.id);
          if (elem) {
            glyph.style.color = `var(--ds-el-${elem})`;
            cell.dataset.element = elem;
          } else if (covered) glyph.style.color = 'var(--ds-text-secondary)';
          cell.dataset.kind = MODULE_BY_ID[m.id].kind;
          if (compiled?.bindings.some(b => b.uid === m.uid && b.loop)) cell.dataset.loop = 'true';
          cell.append(glyph, el('span', 'ds-spell-name', moduleName(m.id)));
        } else if (!gap) cell.append(icon('plus'));
        if (fixed) cell.append(icon('lock'));
        targets.push({ cell, pos: { chain: i, slot: j } });
        cell.dataset.key = `spell-${i}-${j}`;
        const error = errors.find(e => e.slot === j)?.reason;
        cell.setAttribute('aria-label', [`链 ${i + 1} 第 ${j + 1} 格`, m ? moduleName(m.id) : '空位',
          fixed && '已锁定', temporary && '本局扩展', gap && '需要先填左侧空位', error].filter(Boolean).join(' '));
        cell.setAttribute('aria-pressed', String(i === this.chain && j === this.slot));
        if (error) cell.setAttribute('aria-invalid', 'true');
        cells.append(cell);
      }
      list.append(cells);
      if (!starting && link.capacity > baseCapacity) list.append(el('small', 'ds-muted', '本局扩展 ' + (link.capacity - baseCapacity) + ' 格'));
      for (const e of [...errors, ...warnings]) {
        list.append(el('p', errors.includes(e) ? 'ds-danger' : 'ds-warning', `第 ${e.slot + 1} 格　${e.reason}`));
      }
    }

    const info = el('div', 'ds-slot-info',
      el('h2', '', `第 ${this.chain + 1} 链　第 ${this.slot + 1} 格　${current ? moduleName(current.id) : '空位'}`),
      el('p', 'ds-muted', this.slotDescription(ctx)), reactionSummaryBar(active.names, result.ok));
    info.setAttribute('aria-live', 'polite');
    if (this.lastHint) info.append(el('p', 'ds-muted', this.lastHint));
    if (current) info.append(el('p', 'ds-muted', description(current.id, ctx)));
    if (current && !locked) info.append(key(button('移回组件池', () => {
      const returned = this.remove(ctx, this.chain, this.slot);
      if (!returned.length) return;
      this.clearArrange();
      this.pool.push(...returned);
      this.slot = Math.min(this.slot, selected.slots.length);
      this.group = groups.indexOf(MODULE_BY_ID[returned[0].id].kind);
      this.lastHint = returned.map(m => moduleName(m.id)).join('、') + '已移回组件池。';
      ctx.refresh();
    }, 'ds-secondary'), 'return-module'));
    const categories = segments(['核心', '召唤', '触发', '修饰'].map((label, i) => label + ' ' + counts[groups[i]]),
      this.group, i => { this.group = i; ctx.refresh(); });
    categories.setAttribute('aria-label', starting ? '开局组件池' : '本局组件池');
    const right = el('section', 'ds-column ds-modules', info, categories);
    right.dataset.scroll = `modules-${this.chain}-${this.slot}`;
    highlight();
    const grouped = new Map<ModuleId, ModuleInstance[]>();
    for (const m of options) {
      const copies = grouped.get(m.id);
      if (copies) copies.push(m);
      else grouped.set(m.id, [m]);
    }
    for (const [id, copies] of grouped) {
      const next = copies[0];
      const target = this.smartTarget(ctx, next);
      const elem = elementOfModule(id);
      const reason = target ? '' : this.placementReason(next);
      const place = button('', () => { if (target) this.place(ctx, next, target); }, 'ds-module-pick');
      if (reason) {
        place.setAttribute('aria-disabled', 'true');
        place.setAttribute('aria-description', reason);
      }
      place.onmouseenter = place.onfocus = () => highlight(next);
      place.onmouseleave = place.onblur = () => highlight();
      place.dataset.key = 'module-' + id;
      const text = el('span', '',
        el('strong', '', elementBadge(elem), ' ', moduleName(id), ' ×', copies.length),
        el('span', 'ds-muted', description(id, ctx)));
      if (target) {
        const displaced = this.links[target.chain].slots[target.slot];
        const label = `第 ${target.chain + 1} 链第 ${target.slot + 1} 格`
          + (displaced ? '　换出' + moduleName(displaced.id) : '')
          + (target.companion ? '　连入' + moduleName(target.companion.id) : '');
        text.append(el('span', 'ds-muted', label));
        if (!starting && displaced && MODULE_BY_ID[displaced.id].kind === 'summon') {
          text.append(el('span', 'ds-warning', '保存后，原召唤物将解散。'));
        }
        if (id === 'trig_reaction' && target.companion &&
            !reachableElements(target.compilation).has(target.companion.uid)) {
          text.append(el('span', 'ds-warning', '先附上另一种元素，再由左侧法术引发反应。'));
        }
        const projected = projection(target.compilation, overrides);
        const gained = projected.names.filter(n => !active.names.includes(n));
        const lost = active.names.filter(n => !projected.names.includes(n));
        if (gained.length) text.append(el('span', 'ds-boon-ready', '编入后可触发' + gained.join('、')));
        if (lost.length) text.append(el('span', 'ds-warning', '编入后失去' + lost.join('、')));
      } else text.append(el('span', 'ds-muted', reason));
      place.append(moduleIcon(id), text);
      right.append(place);
    }
    if (!options.length) {
      const msg = this.pool.length ? '此类暂无组件，可切换分类查看。'
        : !starting ? '升级或拾取组件后，可在此编入法阵。'
        : !this.picks.length ? '星图解锁「开局自选模块带入」后，到出征页自选。'
        : '暂无组件。可在出征页自选，或将法阵中的组件移回。';
      right.append(el('p', 'ds-muted ds-pool-empty', msg));
    }
    const compiled = result.chains[this.chain];
    if (compiled?.segments.length) {
      const detail = el('section', 'ds-link-preview', el('h3', '', '连携预览'));
      compiled.segments.forEach((seg, i) => detail.append(preview(seg, ctx, !i && !compiled.passive)));
      for (const binding of compiled.bindings) {
        detail.append(el('p', 'ds-muted', moduleName(binding.def.id), binding.loop ? '　重施本链首个法术' : '　施放右侧法术', '　倍率 ', binding.def.multiplier));
      }
      right.append(detail);
    }
    right.append(renderReactionGuide());

    const error = result.errors[0]?.reason;
    const paused = ctx.hud.phase === 'paused';
    let primary: HTMLButtonElement;
    if (paused) {
      primary = this.dirty
        ? button('保存并继续', () => this.submit(ctx, () => ctx.send('resume')), 'ds-primary', error)
        : button('继续', () => ctx.resume(), 'ds-primary');
      key(primary, 'resume').dataset.autofocus = 'true';
    } else {
      primary = key(button('保存法阵', () => this.submit(ctx), 'ds-primary', error), 'save-links');
      if (!error && !this.dirty) {
        primary.setAttribute('aria-disabled', 'true');
        primary.setAttribute('aria-description', '法阵已生效');
      }
    }
    const summary = this.dirty ? '修改尚未生效' + (error ? '　' + error : '') : error || '法阵已生效';
    const footer = el('footer', 'ds-action', el('div', 'ds-summary', summary),
      this.dirty && button('取消修改', () => this.cancel(ctx), 'ds-quiet'), primary);
    return { left, right, footer };
  }
}
