import { DUO_BOONS } from '../data/duoBoons';
import { MAGE_MODULES, MODULE_BY_ID, modifierEffect } from '../data/mageModules';
import { durationTicks } from './EventQueue';
import { raidLedger } from './RaidLedger';
import type {
  CoreDef, DuoId, Element, ModifierDef, ModuleId, ModuleInstance, RuleOverrides,
  LevelUpOfferView, MetaLevels, SpellLink, StatBonuses, SummonDef, TriggerDef, TriggerId, UpgradeChoice, VolatileRaid,
} from '../types/game';
export type { UpgradeChoice } from '../types/game';

export const FIXED_STARTER = Object.freeze({ uid: 'starter', id: 'core_ember' } as const);
export const STARTER_LOCK_REASON = '第一链首格须保留原有的余烬火球。点「取消修改」还原法阵';

export interface BoundSegment {
  uid: string;
  spell: CoreDef | SummonDef;
  modifiers: ModuleInstance[];
  overwritten: string[];
  element: Element | null;
  units: number;
  damageBonus: number;
  damageFactor: number;
  radiusBonus: number;
  critBonus: number;
  castSpeed: number;
  minionSpeed: number;
  chargeSpeed: number;
  minionHp: number;
  mastery: number;
  count: number;
  pierces: number;
  chains: number;
  splits: number;
  extraPulses: number;
  durationTicks: number;
  rainPulses: number;
  expansions: number;
}
export interface TriggerBinding {
  uid: string;
  def: TriggerDef;
  left: string | null;
  right: string;
  loop: boolean;
}
export interface CompiledChain {
  segments: BoundSegment[];
  bindings: TriggerBinding[];
  passive: boolean;
}
export interface LinkDiagnostic { chain: number; slot: number; reason: string }
export type Compilation =
  | { ok: true; chains: CompiledChain[]; errors: []; warnings: LinkDiagnostic[] }
  | { ok: false; chains: []; errors: LinkDiagnostic[]; warnings: LinkDiagnostic[] };
export interface CompileOptions {
  stats?: StatBonuses;
  capacities?: readonly number[];
  lockedRootUid?: string;
  owned?: readonly ModuleInstance[];
  /** Existing bindings can become saturated on a stat change without invalidating the chain. */
  previous?: Compilation;
}

function newSegment(uid: string, spell: CoreDef | SummonDef, stats: StatBonuses): BoundSegment {
  const projectiles = stats.projectileCount ?? 1;
  const count = spell.kind === 'summon' ? 1 : spell.bladeCount ?? (spell.projectileSpeed ? projectiles : 1);
  const chainable = !!spell.projectileSpeed || spell.id === 'core_chainlightning';
  return {
    uid, spell, modifiers: [], overwritten: [], element: spell.units ? spell.damageType as Element : null,
    units: spell.units, damageBonus: 0, damageFactor: 1, radiusBonus: 0, castSpeed: 0, minionSpeed: 0,
    chargeSpeed: 0, minionHp: 0, mastery: 0, count, critBonus: spell.kind === 'core' ? spell.critBonus ?? 0 : 0,
    pierces: spell.projectileSpeed ? Math.min(4, (stats.pierceCount ?? 0) + (spell.id === 'core_tidebolt' ? 1 : 0)) : 0,
    chains: chainable ? Math.min(4, (stats.chainCount ?? 0) + (spell.id === 'core_chainlightning' ? 3 : 0)) : 0,
    splits: spell.projectileSpeed ? Math.min(2, stats.splitCount ?? 0) : 0,
    durationTicks: spell.kind === 'core' ? spell.durationTicks ?? 0 : spell.lifespanTicks ?? 0,
    extraPulses: 0, expansions: 0, rainPulses: spell.id === 'core_rain' ? 7 : 0,
  };
}

function bindModifiers(seg: BoundSegment, root: boolean, report: (uid: string, reason: string, warning?: boolean) => void,
  previous?: BoundSegment) {
  const { spell, modifiers } = seg;
  const conversions = modifiers.filter(m => (MODULE_BY_ID[m.id] as ModifierDef).convert);
  seg.overwritten = conversions.slice(0, -1).map(m => m.uid);
  // Allocate limited gains to retained bindings first. Keep the actual slot
  // order above for conversion precedence and on the segment for diagnostics.
  const retained = new Set(modifiers.filter(m => previous?.modifiers.some(p => p.uid === m.uid && p.id === m.id)));
  const ordered = [...modifiers].sort((a,b) => Number(retained.has(b)) - Number(retained.has(a)));
  for (const modifier of ordered) {
    const { uid, id } = modifier;
    const def = MODULE_BY_ID[id] as ModifierDef;
    const effect = modifierEffect(spell.id, def.id);
    const params = def.params;
    if (seg.overwritten.includes(uid)) {
      report(uid, '同一法术只保留最右侧的转化效果', true);
      continue;
    }
    if (def.convert) {
      seg.element = def.convert;
      seg.units = spell.damageType === 'fire' && def.convert === 'fire' ? 2 : Math.max(1, seg.units);
    }
    function capped(added: number, requested: number) {
      if (added === requested) return;
      report(uid, added ? '已达上限，只能获得部分加成' : '已达上限，此修饰不会生效', added > 0 || retained.has(modifier));
    }
    switch (effect) {
      case '禁配': report(uid, '此法术不能搭配穿链'); break;
      case '火': seg.damageBonus += params.damageBonus; break;
      case '水': seg.radiusBonus += params.radiusBonus; break;
      case '冰': seg.critBonus += params.critBonus; break;
      case '雷': if (root) seg.castSpeed += params.speedBonus; break;
      case '雷仆':
        if (spell.id === 'sum_imp') seg.chargeSpeed += params.speedBonus;
        else seg.minionSpeed += params.speedBonus;
        break;
      case '只+1': seg.count++; break;
      case '弹+2': case '点+1': case '弧+1': case '刃+1': {
        const requested = effect === '弹+2' ? 2 : 1;
        const added = Math.min(requested, 5 - seg.count);
        capped(added, requested);
        if (added > 0) {
          seg.count += added;
          seg.damageFactor *= params.damageFactor;
        }
        break;
      }
      case '跳+2': case '穿跳': {
        const pierces = effect === '穿跳' ? Math.min(2, 4 - seg.pierces) : 0;
        const chains = Math.min(2, 4 - seg.chains);
        capped(pierces + chains, effect === '穿跳' ? 4 : 2);
        seg.pierces += pierces;
        seg.chains += chains;
        break;
      }
      case '脉+1': case '雨+1': seg.extraPulses++; break;
      case '域': case '时域': case '仆域':
        seg.expansions++;
        seg.radiusBonus += params.radiusBonus;
        if (effect === '仆域') seg.minionHp += params.hpBonus;
        if (effect === '时域' && spell.kind === 'core') {
          seg.durationTicks = Math.ceil((spell.durationTicks ?? 0) * (10 + 3 * seg.expansions) / 10);
        }
        break;
      case '焦': case '仆焦':
        seg.damageBonus += params.damageBonus;
        seg.mastery += params.mastery;
        if (effect === '焦') seg.radiusBonus += params.radiusBonus;
        break;
    }
  }
  if (spell.id === 'core_rain') {
    seg.rainPulses = Math.floor(7 * (10 + 3 * seg.expansions) / 10) + seg.extraPulses;
    seg.durationTicks = seg.rainPulses * 30;
  }
}

export function isModuleInstance(value: unknown): value is ModuleInstance {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return Object.keys(entry).length === 2 && Object.hasOwn(entry, 'uid') && Object.hasOwn(entry, 'id')
    && typeof entry.uid === 'string' && !!entry.uid.trim()
    && typeof entry.id === 'string' && Object.hasOwn(MODULE_BY_ID, entry.id);
}

/** Compile a complete candidate in isolation. Diagnostics use zero-based array coordinates. */
export function compileLinks(links: readonly SpellLink[], rules: RuleOverrides = {}, options: CompileOptions = {}): Compilation {
  return compileLayout(links, rules, options, true);
}

/** Only the save reader needs the pre-lock grammar. Never expose an executable legacy compilation. */
export function isLegacyStarterLayout(links: readonly SpellLink[], rules: RuleOverrides): boolean {
  return compileLayout(links, rules, {}, false).ok;
}

function compileLayout(links: readonly SpellLink[], rules: RuleOverrides, options: CompileOptions, lockStarter: boolean): Compilation {
  const errors: LinkDiagnostic[] = [];
  const warnings: LinkDiagnostic[] = [];
  const seen = new Set<string>();
  const chains: CompiledChain[] = [];
  const previous = options.previous?.chains.flatMap(c => c.segments);
  if (!Array.isArray(links) || links.length < 4 || links.length > 5 ||
      (options.capacities && links.length !== options.capacities.length)) {
    return { ok: false, chains: [], errors: [{ chain: 0, slot: 0, reason: '法术链数量与当前法阵不符' }], warnings };
  }
  for (let chain = 0; chain < links.length; chain++) {
    const link: SpellLink = links[chain];
    const fail = (slot: number, reason: string) => errors.push({ chain, slot, reason });
    if (!Array.isArray(link?.slots) || !Number.isInteger(link.capacity) || link.capacity < (links.length === 5 ? 4 : 3)
        || link.capacity > 5 || link.slots.length > link.capacity ||
        (options.capacities && link.capacity !== options.capacities[chain])) {
      fail(0, '请检查这条法术链的格数');
      continue;
    }
    const { slots } = link;
    const passive = slots[0]?.id === 'trig_cwdt';
    const segments: BoundSegment[] = [];
    const bindings: TriggerBinding[] = [];
    let pending: Omit<TriggerBinding, 'right' | 'loop'> | undefined;
    let left: BoundSegment | undefined;
    for (let i = 0; i < slots.length; i++) {
      const entry = slots[i];
      if (!isModuleInstance(entry)) {
        fail(i, '请从左到右依次放入可用组件');
        continue;
      }
      const { uid, id } = entry;
      if (seen.has(uid)) fail(i, '同一枚组件只能放在一格');
      seen.add(uid);
      if (options.owned && !options.owned.some(m => m.uid === uid && m.id === id)) fail(i, '尚未获得这枚组件');
      const def = MODULE_BY_ID[id];
      if (def.kind === 'modifier') {
        if (!left || pending) fail(i, '需要左侧法术');
        else left.modifiers.push({ uid, id });
      } else if (def.kind === 'trigger') {
        if (pending) fail(i, '两个触发器之间需接法术');
        else if (id === 'trig_cwdt' && i !== 0) fail(i, '受伤施法只能放在首格');
        else if (id !== 'trig_cwdt' && !left) fail(i, '需要左侧法术');
        else if (id === 'trig_minion' && left?.spell.kind !== 'summon') fail(i, '只能跟在召唤之后');
        else pending = { uid, def, left: left?.uid ?? null };
      } else {
        if (left && !pending) fail(i, '两个法术之间需要触发器');
        if (pending) bindings.push({ ...pending, right: uid, loop: false });
        pending = undefined;
        left = newSegment(uid, def, options.stats ?? {});
        segments.push(left);
      }
    }
    if (pending) {
      if (rules.leg_mobius && !passive && segments.length) {
        bindings.push({ ...pending, right: segments[0].uid, loop: true });
      } else fail(slots.length - 1, '请在触发器右侧接上核心或召唤');
    }
    segments.forEach((seg, index) => bindModifiers(seg, !passive && index === 0, (uid, reason, warning) => {
      (warning ? warnings : errors).push({ chain, slot: slots.findIndex(m => m?.uid === uid), reason });
    }, previous?.find(s => s.uid === seg.uid && s.spell.id === seg.spell.id)));
    chains.push({ segments, bindings, passive });
  }
  if (lockStarter) {
    const first = links[0]?.slots?.[0];
    // Standalone previews may use local UIDs. Committed layouts keep their original instance.
    const lockedUid = options.lockedRootUid ?? options.previous?.chains[0]?.segments[0]?.uid;
    if (first?.id !== FIXED_STARTER.id || (lockedUid !== undefined && first.uid !== lockedUid)
        || (first.uid !== FIXED_STARTER.uid && (seen.has(FIXED_STARTER.uid)
          || options.owned?.some(m => m.uid === FIXED_STARTER.uid)))) {
      errors.unshift({ chain: 0, slot: 0, reason: STARTER_LOCK_REASON });
    }
  } else if (!chains.some(c => !c.passive && c.segments.length > 0)) {
    errors.push({ chain: 0, slot: 0, reason: '法阵至少需要保留 1 个主动核心或召唤技能' });
  }
  return errors.length ? { ok: false, errors, warnings, chains: [] } : { ok: true, errors: [], warnings, chains };
}

export function detachMobius(links: readonly SpellLink[]) {
  const returned: ModuleInstance[] = [];
  const next = links.map(link => {
    const slots = link.slots.slice();
    const tail = slots.at(-1);
    if (tail && MODULE_BY_ID[tail.id]?.kind === 'trigger' && slots[0].id !== 'trig_cwdt') returned.push(slots.pop()!);
    return { capacity: link.capacity, slots };
  });
  return { links: next, returned, compilation: compileLinks(next) };
}

export function echoSource(compilation: Compilation) {
  const first = compilation.chains[0];
  return first && !first.passive && first.segments[0]?.spell.kind === 'core' ? first.segments[0] : null;
}

export function duoEligible(id: DuoId, committed: Compilation, researched: boolean): boolean {
  if (!researched || !committed.ok) return false;
  const card = DUO_BOONS.find(d => d.id === id);
  if (!card) return false;
  const [a, b] = card.requires;
  const segments = committed.chains.flatMap(c => c.segments);
  if (a === 'summon') return segments.some(s => s.spell.kind === 'summon') && committed.chains.some(c => c.bindings.length);
  if (a === 'sum_imp') return segments.some(s => s.spell.id === a) &&
    segments.some(s => s.spell.id === 'core_ember' || s.spell.id === 'core_tidebolt' ||
      s.spell.id === 'core_icelance' || s.modifiers.some(m => m.id === 'mod_multishot'));
  return segments.some(s => s.element === a) && segments.some(s => s.element === b);
}

export interface DuoState {
  owned: DuoId[];
  active: DuoId[];
  buffs: { id: DuoId; stacks: number; until: number }[];
  pending: { id: DuoId; dueTick: number; uid: string }[];
  ready: Partial<Record<DuoId, number>>;
}
export function refreshDuos(state: DuoState, committed: Compilation, researched: boolean): DuoState {
  const active = state.owned.filter(id => duoEligible(id, committed, researched));
  return { ...state, active, buffs: state.buffs.filter(b => active.includes(b.id)),
    pending: state.pending.filter(p => active.includes(p.id)) };
}

export interface UpgradePool {
  links: readonly SpellLink[];
  committed: Compilation;
  researched: boolean;
  fourthPage: boolean;
  owned: readonly DuoId[];
  banned: readonly ModuleId[];
  rerolls: number;
  bans: number;
}

function ordinaryPool(pool: UpgradePool): UpgradeChoice[] {
  const choices: UpgradeChoice[] = [
    { kind: 'stat', stat: 'spellPower', value: 5 }, { kind: 'stat', stat: 'maxHp', value: 20 },
    { kind: 'stat', stat: 'elementalMastery', value: 20 }, { kind: 'stat', stat: 'armor', value: 4 },
  ];
  for (const { id } of MAGE_MODULES) if (!pool.banned.includes(id)) choices.push({ kind: 'module', id });
  pool.links.forEach((link, chain) => { if (link.capacity < 5) choices.push({ kind: 'expand', chain }); });
  return choices;
}
function draw<T>(pool: T[], rng: () => number): T {
  const n = rng();
  if (!(n >= 0 && n < 1) || !pool.length) throw new RangeError('未能抽取升级选项');
  return pool.splice(Math.floor(n * pool.length), 1)[0];
}
export function rollUpgrades(pool: UpgradePool, rng: () => number, reroll?: readonly UpgradeChoice[]) {
  if (reroll && pool.rerolls <= 0) throw new RangeError('本局重随次数已用尽');
  const ordinary = ordinaryPool(pool);
  let duo = reroll?.find(c => c.kind === 'duo');
  if (!reroll && rng() < 0.2) {
    const eligible = DUO_BOONS.filter(d => !pool.owned.includes(d.id) && duoEligible(d.id, pool.committed, pool.researched));
    if (eligible.length) duo = { kind: 'duo', id: draw(eligible, rng).id };
  }
  const count = (pool.fourthPage ? 4 : 3) - (duo ? 1 : 0);
  const choices = Array.from({ length: count }, () => draw(ordinary, rng));
  if (duo) choices.push(duo);
  return { choices, pool: reroll ? { ...pool, rerolls: pool.rerolls - 1 } : pool };
}
export function banUpgrade(pool: UpgradePool, current: readonly UpgradeChoice[], index: number, rng: () => number) {
  const choice = current[index];
  if (pool.bans <= 0 || choice?.kind !== 'module' || choice.id === FIXED_STARTER.id || pool.banned.includes(choice.id)) {
    throw new RangeError('该选项不可禁用');
  }
  const next = { ...pool, bans: pool.bans - 1, banned: [...pool.banned, choice.id] };
  const available = ordinaryPool(next).filter(x => !current.some(c => {
    if (x.kind === 'expand') return c.kind === 'expand' && c.chain === x.chain;
    if (x.kind === 'stat') return c.kind === 'stat' && c.stat === x.stat;
    return x.kind === 'module' && c.kind === 'module' && c.id === x.id;
  }));
  const choices = current.slice();
  choices[index] = draw(available, rng);
  return { choices, pool: next };
}

/** Issue one immutable page. Refreshing a page spends the raid counter and advances its generation together. */
export function rollLevelUpOffer(run: VolatileRaid, meta: MetaLevels, committed: Compilation, rng: () => number,
  refresh?: { offer: LevelUpOfferView } & ({ kind: 'reroll' } | { kind: 'ban'; index: number })) {
  const level = run.pendingChoices[0];
  const offerId = run.raidId + ':' + level;
  const ledger = raidLedger(run);
  const current = ledger.offer;
  const generation = (current?.generation ?? -1) + 1;
  if (!Number.isSafeInteger(level) || level < 2 || level > run.level || !committed.ok || !Number.isSafeInteger(generation)
      || (current && (current.rerollsLeft !== run.rerolls || current.bansLeft !== run.bans))
      || (refresh ? !current || refresh.offer !== current || current.level !== level
          || current.remainingLevelUps !== run.pendingChoices.length || !['reroll','ban'].includes(refresh.kind)
        : level !== (current?.level ?? 1) + 1)) {
    throw new RangeError('升级选项已变化，请重新选择');
  }
  const pool: UpgradePool = { links: run.links, committed, researched: !!meta.duo, fourthPage: !!meta.fourth,
    owned: run.duos, banned: run.banned, rerolls: run.rerolls, bans: run.bans };
  const draw = refresh?.kind === 'ban' ? banUpgrade(pool, refresh.offer.choices, refresh.index, rng)
    : rollUpgrades(pool, rng, refresh?.offer.choices);
  const next = { ...run, rerolls: draw.pool.rerolls, bans: draw.pool.bans, banned: [...draw.pool.banned] };
  const offer: LevelUpOfferView = Object.freeze({
    offerId, generation, level, remainingLevelUps: run.pendingChoices.length,
    choices: Object.freeze(draw.choices.map(choice => Object.freeze({ ...choice }))),
    rerollsLeft: next.rerolls, bansLeft: next.bans,
  });
  ledger.offer = offer;
  return { run: next, offer };
}

// Milliseconds and billionths exactly cover the catalog steps, including the
// product of affix, quality, enhancement and bring-in fractions.
const scale = 1_000_000_000;
const ratio = (n: number, cap: number) => Math.round(scale * Math.max(0, Math.min(cap, n)));
export function rootCooldownTicks(base: number, reduction: number, speed: number, localSpeed = 0) {
  const ms = Math.round(base * 1000);
  const numerator = ms * (scale - ratio(reduction, 0.7));
  const denominator = 1000 * (scale + ratio(speed + localSpeed, 2));
  return Math.max(durationTicks(ms, 10_000), durationTicks(numerator, denominator));
}
export function triggerTicks(id: TriggerId, haste: number) {
  const def = MODULE_BY_ID[id] as TriggerDef;
  return Math.max(6, durationTicks(Math.round(def.icd * 1000) * (scale - ratio(haste, 0.65)), 1000 * scale));
}
export function retimeCooldown(remaining: number, oldTotal: number, newTotal: number) {
  return oldTotal > 0 ? Math.ceil(remaining * newTotal / oldTotal) : 0;
}
export function triggerBatch(id: TriggerId, tick: number, ready: number, depth: number, stats: StatBonuses, rng: () => number) {
  if (tick < ready || depth < 0 || depth > 4 || !Number.isInteger(depth) || (depth === 4 && id !== 'trig_cwdt')) {
    return { count: 0, ready };
  }
  const probability = id === 'trig_hit' ? (350_000_000 + ratio(stats.triggerChance ?? 0, 2)) / scale : 1;
  const whole = Math.floor(probability);
  const count = whole + Number(id === 'trig_hit' && rng() + whole < probability);
  return { count, ready: count ? tick + triggerTicks(id, stats.triggerCdr ?? 0) : ready };
}
export function bindingStillValid(committed: Compilation, chain: number, old: TriggerBinding) {
  return !!committed.chains[chain]?.bindings.some(b => b.uid === old.uid && b.def.id === old.def.id
    && b.left === old.left && b.right === old.right && b.loop === old.loop);
}
export const RuleCompiler = { compileLinks, detachMobius, duoEligible, refreshDuos, triggerBatch, bindingStillValid };
