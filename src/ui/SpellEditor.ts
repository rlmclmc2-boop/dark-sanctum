import { MAGE_MODULES, MODULE_BY_ID } from '../data';
import { compileLinks, rootCooldownTicks, triggerTicks, type BoundSegment } from '../systems/RuleCompiler';
import type { ModuleId, ModuleInstance, RuleOverrides, SpellLink } from '../types/game';
import { button, el, icon, moduleIcon, segments, type UIContext } from './shared';

const groups = ['core', 'summon', 'trigger', 'modifier'] as const;
const elements = { fire: '火', water: '水', ice: '冰', lightning: '雷' };
const selectable = MAGE_MODULES.filter(m => m.kind !== 'modifier');
const keyOf = (links: SpellLink[], pool: ModuleInstance[]) =>
  JSON.stringify([links, pool.map(m => [m.uid, m.id]).sort()]);

export function poolCounts(pool: readonly ModuleInstance[]) {
  const counts = { core: 0, summon: 0, trigger: 0, modifier: 0 };
  for (const module of pool) counts[MODULE_BY_ID[module.id].kind]++;
  return counts;
}

type Slot = { chain: number; slot: number };
const fixedSlot = (chain: number, slot: number) => chain === 0 && slot === 0;

export function defaultSpellSlot(links: readonly SpellLink[], preferRoot: boolean,
  accepts: (target: Slot) => boolean = () => true): Slot | undefined {
  const positions = links.flatMap((link, chain) => link.slots.length < link.capacity && !fixedSlot(chain, link.slots.length)
    ? [{ chain, slot: link.slots.length }] : []);
  const roots = positions.filter(p => p.chain > 0 && p.slot === 0);
  return (preferRoot ? [...roots, ...positions.filter(p => !roots.includes(p))] : positions).find(accepts);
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
  return el('p', 'ds-muted', spell.name + '　' + lines.join('　'));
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
    const extras = this.all().filter(m => m.uid !== 'starter');
    this.picks = Array.from({ length: p?.meta.starter ?? 0 }, (_, i) => extras[i] ?? null);
    const counts = poolCounts(this.pool);
    this.group = Math.max(0, groups.findIndex(group => counts[group] > 0));
    this.selectDefault(ctx);
  }

  private all() { return [...this.links.flatMap(l => l.slots), ...this.pool]; }
  get dirty() { return this.original !== keyOf(this.links, this.pool); }
  private selectDefault(ctx: UIContext) {
    const counts = poolCounts(this.pool);
    const preferRoot = counts.core + counts.summon > 0;
    const target = defaultSpellSlot(this.links, preferRoot, pos =>
      this.pool.some(module => this.canPlace(ctx, module, pos)))
      ?? defaultSpellSlot(this.links, preferRoot);
    this.chain = target?.chain ?? (this.links[0]?.capacity > 1 ? 0 : 1);
    this.slot = target?.slot ?? (this.chain === 0 ? 1 : 0);
  }

  private canPlace(ctx: UIContext, module: ModuleInstance, { chain, slot }: Slot) {
    const link = this.links[chain];
    if (!link || fixedSlot(chain, slot) || slot >= link.capacity || slot > link.slots.length) return false;
    const slots = [...link.slots];
    slots.splice(slot, 1, module);
    const candidate = this.links.map((entry, i) => i === chain ? { ...entry, slots } : entry);
    const overrides = rules(ctx);
    const valid = (links: SpellLink[]) => compileLinks(links, overrides, {
      stats: ctx.hud.stats, previous: compileLinks(this.base, overrides),
    }).errors.every(error => error.chain !== chain);
    if (valid(candidate)) return true;
    if (slots.length >= link.capacity || MODULE_BY_ID[slots.at(-1)!.id].kind !== 'trigger') return false;
    // A trigger can be staged before its right-hand spell. Saving still requires a complete chain.
    slots.push({ uid: 'preview-right', id: 'core_ember' });
    return valid(candidate);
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
      capacities: this.base.map(l => l.capacity), lockedRootUid: 'starter', stats: ctx.hud.stats,
      previous, owned: this.all(),
    });
  }

  submit(ctx: UIContext, accepted?: () => void) {
    if (!this.dirty || !this.compile(ctx).ok) return;
    const links = structuredClone(this.links);
    ctx.send('editLinks', ctx.hud.phase === 'sanctuary' ? { links, pool: structuredClone(this.pool) } : { links }, undefined, accepted);
  }

  starters(ctx: UIContext) {
    this.sync(ctx);
    const area = el('section', 'ds-starters', el('h3', '', '开局模块'));
    area.append(el('div', 'ds-row', moduleIcon('core_ember'), '余烬火球', el('small', 'ds-muted', '首格固定')));
    if (!this.picks.length) {
      area.append(el('p', 'ds-muted', '在星图解锁开局自选模块，可额外携入两枚。'));
      return area;
    }
    this.picks.forEach((pick, index) => {
      const select = el('select');
      select.dataset.key = 'starter-' + index;
      select.add(new Option('暂不携入', ''));
      for (const def of selectable) select.add(new Option(def.name, def.id, false, def.id === pick?.id));
      select.onchange = () => {
        const def = selectable.find(m => m.id === select.value);
        const replacement = def ? { id: def.id, uid: this.freshUid() } : null;
        const inChain = this.links.find(l => l.slots.some(m => m.uid === pick?.uid));
        if (inChain) {
          const at = inChain.slots.findIndex(m => m.uid === pick?.uid);
          inChain.slots.splice(at, 1, ...(replacement ? [replacement] : []));
        } else {
          this.pool = this.pool.filter(m => m.uid !== pick?.uid);
          if (replacement) this.pool.push(replacement);
        }
        this.picks[index] = replacement;
        ctx.refresh();
      };
      area.append(el('label', 'ds-row', '自选 ' + (index + 1), select));
    });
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
    const locked = this.chain === 0 && this.slot === 0;
    const result = this.compile(ctx);
    const counts = poolCounts(this.pool);
    const options = this.pool.filter(m => MODULE_BY_ID[m.id].kind === groups[this.group]);
    const targets: { cell: HTMLButtonElement; pos: Slot }[] = [];
    const highlight = (module = options[0]) => {
      for (const { cell, pos } of targets) cell.classList.toggle('ds-slot-target', !!module && this.canPlace(ctx, module, pos));
    };
    const left = el('section', 'ds-column ds-chains', el('h2', '', starting ? '开局法阵' : '本局法阵'));
    left.dataset.scroll = 'chains';
    const right = el('section', 'ds-column ds-modules');
    right.dataset.scroll = 'modules';
    for (const [i, link] of this.links.entries()) {
      const cells = el('div', 'ds-link-row', el('strong', '', '链 ' + (i + 1)));
      const errors = result.errors.filter(e => e.chain === i);
      const warnings = result.warnings.filter(e => e.chain === i);
      for (let j = 0; j < link.capacity; ++j) {
        const m = link.slots[j];
        const fixed = i === 0 && j === 0;
        const cell = button('', () => {
          this.chain = i;
          this.slot = j;
          ctx.refresh();
        }, 'ds-spell-cell');
        const gap = j > link.slots.length;
        cell.classList.toggle('ds-slot-fixed', fixed);
        cell.classList.toggle('ds-slot-gap', gap);
        cell.append(m ? moduleIcon(m.id) : gap ? '左' : icon('plus'));
        targets.push({ cell, pos: { chain: i, slot: j } });
        if (m) cell.append(el('span', 'ds-spell-name', (m.id === 'trig_kill' ? '击杀触发' : MODULE_BY_ID[m.id].name)));
        if (fixed) cell.append(icon('lock'));
        cell.dataset.key = `spell-${i}-${j}`;
        const error = errors.find(e => e.slot === j)?.reason;
        cell.setAttribute('aria-label', `链 ${i + 1} 第 ${j + 1} 格 ${m ? MODULE_BY_ID[m.id].name : '空位'} ${fixed ? '固定' : gap ? '需要先填左侧空位' : error ?? ''}`);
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
    if (current) left.append(el('p', 'ds-muted', description(current.id, ctx)));
    if (locked) left.append(el('p', 'ds-muted', '首格固定，请选择其他位置。'));
    else if (current) left.append(button('移回组件池', () => {
      this.pool.push(...selected.slots.splice(this.slot, 1));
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
    right.append(el('h2', '', starting ? '开局组件池' : '本局组件池'),
      segments(['核心', '召唤', '触发', '修饰'].map((name, i) => name + ' ' + counts[groups[i]]),
        this.group, i => { this.group = i; ctx.refresh(); }));
    highlight();
    const grouped = new Map<ModuleId, ModuleInstance[]>();
    for (const m of options) grouped.set(m.id, [...grouped.get(m.id) ?? [], m]);
    for (const [id, copies] of grouped) {
      const next = copies[0];
      const direct = { chain: this.chain, slot: this.slot };
      const append = { chain: this.chain, slot: selected?.slots.length ?? 0 };
      const accepts = (pos: Slot) => this.canPlace(ctx, next, pos);
      const target = accepts(direct) ? direct : accepts(append) ? append
        : defaultSpellSlot(this.links, ['core', 'summon'].includes(MODULE_BY_ID[id].kind), accepts);
      const place = button('', () => {
        const index = this.pool.indexOf(next);
        if (index < 0 || !target) return;
        this.pool.splice(index, 1);
        this.pool.push(...this.links[target.chain].slots.splice(target.slot, 1, next));
        this.chain = target.chain;
        this.slot = target.slot;
        if (!this.pool.some(m => MODULE_BY_ID[m.id].kind === groups[this.group])) {
          const counts = poolCounts(this.pool);
          this.group = Math.max(0, groups.findIndex(group => counts[group] > 0));
        }
        ctx.refresh();
      }, 'ds-module-pick', target ? '' : '暂无可放入此组件的格位');
      place.onmouseenter = place.onfocus = () => highlight(next);
      place.onmouseleave = place.onblur = () => highlight();
      place.dataset.key = 'module-' + id;
      place.append(moduleIcon(id), el('span', '', el('strong', '', id === 'trig_kill' ? '击杀触发' : MODULE_BY_ID[id].name, ' ×', copies.length),
        el('span', 'ds-muted', description(id, ctx))));
      right.append(place);
    }
    if (!options.length) right.append(el('p', 'ds-muted', starting && !this.picks.length
      ? '暂无自选组件。可在星图解锁开局自选模块。' : '该分类暂无可用模块。'));
    if (starting && this.picks.length) right.append(el('p', 'ds-muted', '可在出征页调整自选模块。'));
    const blocked = result.errors[0]?.reason || (!this.dirty ? '法阵已生效' : '');
    const footer = el('footer', 'ds-action', el('div', 'ds-summary', this.dirty ? '尚未生效' + (blocked ? '　' + blocked : '') : blocked),
      this.dirty && button('取消修改', () => this.cancel(ctx), 'ds-quiet'),
      button('保存法阵', () => this.submit(ctx), 'ds-primary', blocked));
    return { left, right, footer };
  }
}

