import type {
  AchievementDef, ArenaId, Currency, DeepReadonly, Element, EquipmentItem, EquipSlot, EquipVisualSlot,
  MetaNodeId, ModuleId, PermanentState, PetId, Rarity, StatKey, Torment,
} from '../types/game';
import {
  ACHIEVEMENTS, ARENAS, BOSS_DEFS, BOSS_ORDER, CLASS_DEFS, ENHANCE_COSTS, EQUIP_SLOTS, GAMBLE_COST, GAMBLE_WEIGHTS,
  LEGENDARIES, MAX_ENHANCE_LEVEL, MAX_STASH_SIZE, META_NODES, PET_DEFS, RARITIES, RARITY_META,
  REFORGE_COSTS, TORMENTS, VISUAL_SLOTS, getSalvageYield, isSpecial, nodeCost, slotFor,
} from '../data';
import { itemBonuses } from '../systems/StatCalculator';
import { createArenaLayout } from '../systems/DungeonGenerator';
import {
  assetImage, button, closeWallet, el, formatStat, formatStatDelta, header, heroPortrait, icon, itemFlags, itemName, rarityName, segments, slotName, statName,
  type UIContext,
} from './shared';
import { FIXED_STARTER } from '../systems/RuleCompiler';
import { elementOfModule } from './SpellEditor';
import { gearColor } from './visualTokens';

/** Live, uncommitted sanctuary selections. Mirrored on `.ds-shell` as `data-preview-*` for the 3D stage. */
export interface SanctuaryPreview {
  tab: 'deploy' | 'stars' | 'forge' | 'links' | 'journal';
  arena: ArenaId;
  torment: Torment;
  pet: PetId;
  petAsset: string;
  starter: ModuleId | '';
  element: Element | '';
}
const tabKeys: readonly SanctuaryPreview['tab'][] = ['deploy', 'stars', 'forge', 'links', 'journal'];

type Permanent = DeepReadonly<PermanentState>;
type Item = DeepReadonly<EquipmentItem>;
type View = { work: HTMLElement; footer: HTMLElement };
type Wallet = Partial<Currency>;
const pages = ['出征', '星图', '熔炉', '法阵', '纪事'];
const roman = ['', 'I', 'II', 'III', 'IV', 'V', 'VI'];
const coins = ['embers', 'crystals', 'shards', 'gold'] as const;
const currencyNames: Record<keyof Currency, string> = { embers: '余烬', crystals: '结晶', shards: '碎片', gold: '金币' };
const maps = Object.values(ARENAS);
const stockFilters = ['全部状态', '已锁定', '未锁定', '未撤出'] as const;
const arenaNotes: Record<ArenaId, string> = {
  crypt: '石柱能挡住直射攻击。走近即可开启宝箱。',
  marsh: '酸雨使敌我减速，并让敌人沾水。我方反应伤害 +15%，增幅只提升额外伤害。',
  foundry: '敌人护甲 +20，小心熔岩喷发。携此地新装备撤离，回收时基础碎片 +20%。',
  citadel: '精英和首领更早现身。传奇和神话的掉落权重 +10%。',
};
const petNotes: Record<PetId, string> = {
  'pet-0': '可代捡 16 米内的普通、精良和稀有装备。',
  'pet-1': '装备寻获率提高 15 个百分点。',
  'pet-2': '安全袋可存一件未穿戴的稀有及以下装备，阵亡不丢失。',
  'pet-3': '战利品行囊 +8 格。',
  'pet-4': '拾取半径 +1.5 米，经验加成提高 10 个百分点。',
  'pet-5': '每局可护送 1 至 3 件未穿戴的稀有及以下装备，再战 10 秒送达。',
};

function keyed<T extends HTMLElement>(node: T, key: string): T {
  node.dataset.key = key;
  return node;
}
function column(id: string, classes = '') {
  const node = el('section', 'ds-column ' + classes);
  node.dataset.scroll = id;
  return node;
}
function selector<T extends string>(label: string, values: readonly T[], active: T,
  name: (value: T) => string, choose: (value: T) => void) {
  const control = keyed(el('select', 'ds-picker'), label);
  control.setAttribute('aria-label', label);
  for (const id of values) control.add(new Option(name(id), id, false, id === active));
  control.onchange = () => choose(values[control.selectedIndex]);
  return control;
}
function selectButton(name: string, key: string, selected: boolean, choose: () => void, cls: string) {
  const node = keyed(button(name, choose, cls), key);
  node.setAttribute('aria-pressed', String(selected));
  return node;
}
function action(summary: string | HTMLElement, label: string, invoke: () => void, reason = '') {
  const body = el('div', 'ds-summary', summary);
  if (reason && !body.textContent?.includes(reason) && reason !== label) body.append(el('div', 'ds-muted ds-action-reason', reason));
  else if (reason) body.classList.add('ds-muted');
  body.id = 'ds-sanctuary-summary';
  const primary = keyed(button(label, invoke, 'ds-primary', reason || undefined), 'sanctuary-action');
  primary.setAttribute('aria-describedby', body.id);
  return el('footer', 'ds-action', body, primary);
}
function gap(wallet: Currency, price: Wallet) {
  return coins.filter(k => wallet[k] < (price[k] ?? 0))
    .map(k => `需 ${price[k]} ${currencyNames[k]}，现有 ${wallet[k]}，还差 ${price[k]! - wallet[k]}`).join('。');
}
function amount(wallet: Wallet) {
  return coins.filter(k => wallet[k]).map(k => `${wallet[k]} ${currencyNames[k]}`).join('、');
}
function balances(wallet: Currency, price: Wallet, credit = false): string[] {
  return [`${credit ? '存入圣所' : '从圣所扣除'} ${amount(price)}`,
    ...coins.filter(k => price[k]).map(k => `${currencyNames[k]}　${wallet[k]} → ${wallet[k] + (credit ? 1 : -1) * price[k]!}`)];
}
function descriptor(item: Item) {
  return `${itemName(item)}　${slotName(item.slot)}　${rarityName(item.rarity)}　等级 ${item.iLvl}　+${item.rank}`;
}
// The projection is frozen. Only the affix list needs a mutable copy for the numeric helpers.
function calculationItem(item: Item): EquipmentItem {
  return { ...item, affixes: [...item.affixes] };
}
function comparison(item: Item, nextRank = false, original?: Item, equipAction?: HTMLElement) {
  const gear = calculationItem(item);
  const special = isSpecial(item.rarity);
  const raw = itemBonuses(gear, 1, false);
  const carried = itemBonuses(gear, 1, true);
  const upgraded = nextRank ? { ...gear, rank: gear.rank + 1 } : undefined;
  const other = original && itemBonuses(calculationItem(original), 1, true);
  const keys = [...new Set([...Object.keys(raw), ...Object.keys(other ?? {})])] as StatKey[];
  const table = el('table', 'ds-compare');
  const head = el('tr', '', el('th', '', '属性'), el('th', '', '原值'),
    special && el('th', '', '1 级携入'), other && el('th', '', '当前携入'));
  const rows = el('tbody');
  const fullNext = upgraded && itemBonuses(upgraded, 1, false);
  const carriedNext = upgraded && special ? itemBonuses(upgraded, 1, true) : undefined;
  if (upgraded) {
    head.children[1].textContent = '原值 → 强化后';
    if (special) head.children[2].textContent = '1 级携入 → 强化后';
  }
  for (const k of keys) {
    const valueCell = (before: number, after?: number) => {
      const cell = el('td', '', formatStat(k, before));
      if (after !== undefined) {
        cell.append(' → ', el('strong', '', formatStat(k, after)));
        markDelta(cell, k, before, after);
      }
      return cell;
    };
    const full = valueCell(raw[k] ?? 0, fullNext?.[k]);
    const entry = special && valueCell(carried[k] ?? 0, carriedNext?.[k]);
    if (other && entry) markDelta(entry, k, other[k] ?? 0, carried[k] ?? 0);
    rows.append(el('tr', '', el('th', '', statName(k)), full, entry, other && valueCell(other[k] ?? 0)));
  }
  table.append(el('thead', '', head), rows);
  const result = el('div', 'ds-item-comparison', el('h2', 'ds-item-heading', icon(item.rarity), itemName(item), ' +', item.rank),
    el('div', 'ds-muted', `${rarityName(item.rarity)}　${slotName(item.slot)}　装备等级 ${item.iLvl}`),
    itemFlags(item), equipAction, table);
  result.style.setProperty('--gear', gearColor(item.rarity));
  if (item.legendaryId) result.append(el('p', '', LEGENDARIES.find(d => d.id === item.legendaryId)?.description));
  return result;
}
function equippedSlot(p: Permanent, item: Item) {
  return EQUIP_SLOTS.find(slot => p.loadout[slot] === item.uid);
}
// Signed difference under the value so direction survives grayscale and color-blind reading.
function markDelta(cell: HTMLElement, key: StatKey, before: number, after: number) {
  if (before === after) return;
  cell.classList.add(after > before ? 'ds-delta-up' : 'ds-delta-down');
  cell.append(el('span', 'ds-delta', formatStatDelta(key, before, after)));
}
function soulSummary(items: readonly Item[], level = 0) {
  const count = items.length;
  const souls = items.reduce((n, item) => n + RARITY_META[item.rarity].souls, 0);
  const limit = 3 + level;
  const slots = level ? 2 : 1;
  const overflow = [souls > limit ? `魂点超出 ${souls - limit}` : '', count > slots ? `携入超出 ${count - slots} 件` : '']
    .filter(Boolean).join('，');
  return { text: `魂点 ${souls}/${limit}　携入 ${count}/${slots} 件`, souls, limit, count, slots, overflow };
}

function starValue(id: MetaNodeId, level: number) {
  const bonus = META_NODES[id].bonus;
  switch (id) {
    case 'bag': return `${12 + level * bonus.bagCapacity} 格`;
    case 'magicFind': return `${Math.round(level * bonus.magicFind * 100)}%`;
    case 'xp': return `${Math.round(level * bonus.xpGain * 100)}%`;
    case 'magnet': return `${2.5 + level * bonus.pickupRadius} 米`;
    case 'extraction': return `${(240 + level * bonus.extractionTicks) / 60} 秒`;
    case 'reroll': case 'ban': return `每局 ${level} 次`;
    case 'blessing': return `生命 +${level * bonus.maxHp}，法强 +${level * bonus.spellPower}`;
    case 'duo': return level ? '满足两项条件后可能出现双重机制' : '未开启';
    case 'fourth': return `${3 + level} 选 1`;
    case 'links': return `${level === 2 ? 5 : 4} 条链，每链 ${level ? 4 : 3} 格`;
    case 'soul': return `${3 + level} 魂，${level ? 2 : 1} 件`;
    case 'reforge': return level ? '保留 1 条词条，重铸其余' : '未开启';
    case 'starter': return `额外自选 ${level} 枚`;
    case 'paragonHp': return `生命 +${bonus.maxHp * level}`;
    case 'paragonPower': return `法强 +${bonus.spellPower * level}`;
    case 'paragonMastery': return `精通 +${bonus.elementalMastery * level}`;
    case 'paragonMinion': return `仆从伤害 +${Math.round(bonus.minionDamage * 100 * level)}%`;
  }
}
const starGroups: readonly MetaNodeId[][] = [
  ['bag', 'magicFind', 'xp', 'magnet', 'extraction', 'soul', 'reforge'],
  ['reroll', 'blessing', 'duo', 'fourth', 'ban'],
  ['links', 'starter', 'paragonHp', 'paragonPower', 'paragonMastery', 'paragonMinion'],
];
const tierNames = { beginner: '初阶', forbidden: '高阶禁术', paragon: '无尽巅峰' };
function starQuote(p: Permanent, id: MetaNodeId) {
  const def = META_NODES[id];
  const level = p.meta[id] ?? 0;
  const price = nodeCost(id, level);
  const need = def.tier === 'forbidden' ? '在折磨 II 击败第 2 位首领并撤离' : def.tier === 'paragon' ? '在折磨 VI 成功撤离' : '';
  const unlocked = def.tier === 'beginner' || (def.tier === 'forbidden' ? p.highestTorment >= 3
    : p.achievements.extracted.some(e => e.torment === 6));
  const reason = !price ? '已满级' : !unlocked ? '需先' + need : gap(p.currency, price);
  const rank = def.tier === 'paragon' ? `${level} 级` : `${level}/${def.costs.length} 级`;
  const effect = starValue(id, level) + (price ? ' → ' + starValue(id, level + 1) : '');
  return { def, level, price, reason, rank, effect, unlocked, need };
}
function progress(p: Permanent, entry: AchievementDef) {
  const a = p.achievements;
  const earned = a.earned.includes(entry.id);
  const claimed = a.claimed.includes(entry.id);
  // Single-raid records are settled as earned flags. No historic partial record crosses into the next run.
  const total = entry.metric === 'torment' ? 1 : entry.threshold;
  let done = 0;
  switch (entry.metric) {
    case 'kills': done = a.kills; break;
    case 'salvaged': done = a.salvaged; break;
    case 'extractions': done = a.extracted.length; break;
    case 'arenas': done = new Set(a.extracted.filter(e => e.torment >= 4).map(e => e.arena)).size; break;
    case 'torment': done = Number(a.extracted.some(e => e.torment === entry.threshold)); break;
  }
  return { fraction: `${earned || claimed ? total : Math.min(total, done)}/${total}`,
    label: claimed ? '已领取' : earned ? '可领取' : '进行中' };
}

export class SanctuaryUI {
  private tab = 0;
  private drawer = false;
  private restoreSelection = false;
  private arena: ArenaId = 'crypt';
  private torment: Torment = 1;
  private petPreview?: PetId;
  private equipUid?: string;
  private finger: 'ring1' | 'ring2' = 'ring1';
  private group = 0;
  private star: MetaNodeId = 'bag';
  private forgeMode = 0;
  private forgeUid?: string;
  private stashObserver?: IntersectionObserver;
  private localBack?: EventTarget & { destroy(): void };
  private batch = false;
  private affix = 0;
  private gambleSlot: EquipVisualSlot = 'weapon';
  private rarity: Rarity | '' = '';
  private part: EquipVisualSlot | '' = '';
  private filter = 0;
  private journalFilter = 0;
  private journalId?: number;
  private claimed?: { name: string; embers: number; crystals: number };
  private routeSeeded = false;
  private mapOpen = false;
  private equipSource?: string;
  private comparisonMotion?: 'open' | 'close';
  private snapshot?: SanctuaryPreview;

  get activeTab() { return this.tab; }
  /** Read-only view of the current selections, including previews that are not committed yet. */
  get preview(): Readonly<SanctuaryPreview> | undefined { return this.snapshot; }

  // UI-02: after a raid, land on the forge when items wait to be claimed, otherwise on deployment.
  landOnReturn(p: Permanent): void {
    this.equipUid = this.equipSource = undefined;
    this.comparisonMotion = undefined;
    this.tab = p.pending.length > 0 ? 2 : 0;
    this.drawer = false;
  }

  back(): boolean {
    if (closeWallet()) return true;
    if (this.mapOpen && this.tab === 0 && !this.drawer) {
      this.mapOpen = false;
      return true;
    }
    if (!this.drawer) return false;
    if (this.tab === 0) this.comparisonMotion = 'close';
    this.drawer = false;
    this.restoreSelection = true;
    return true;
  }

  render(ctx: UIContext): HTMLElement {
    this.localBack?.destroy();
    this.localBack = undefined;
    this.stashObserver?.disconnect();
    this.stashObserver = undefined;
    const p = ctx.save?.permanent;
    if (!p) return el('main', 'ds-shell', '正在进入圣所…');
    // UI-01: seed the route once per session from the highest unlocked torment and the last battlefield.
    if (!this.routeSeeded) {
      this.routeSeeded = true;
      this.torment = p.highestTorment;
      this.arena = ctx.save?.lastSettlement?.arena ?? 'crypt';
    }
    const claimable = ACHIEVEMENTS.filter(entry => progress(p, entry).label === '可领取');
    const titles = pages.map((name, i) => i === 4 && claimable.length ? name + '\u00a0' + claimable.length : name);
    const nav = header(titles, this.tab, index => {
      if (index === 4 && this.tab !== 4) {
        this.journalFilter = 0;
        this.journalId = claimable[0]?.id;
        this.claimed = undefined;
      }
      if (this.tab !== index) this.mapOpen = false;
      this.tab = index;
      this.drawer = false;
      ctx.refresh();
    }, ctx);
    let view: View;
    switch (this.tab) {
      case 1: view = this.stars(ctx, p); break;
      case 2: view = this.forge(ctx, p); break;
      case 3: {
        const { left, right, footer } = ctx.spells.render(ctx);
        view = { work: el('div', 'ds-work', left, right), footer };
        break;
      }
      case 4: view = this.chronicle(ctx, p); break;
      default: view = this.expedition(ctx, p);
    }
    const detail = view.work.querySelector<HTMLElement>('.ds-detail:not([inert])');
    if (detail && this.drawer) {
      this.addDismiss(ctx, detail);
    }
    const shell = el('main', 'ds-shell' + (this.drawer && detail ? ' has-drawer' : ''), nav, view.work, view.footer);
    this.expose(shell, p);
    if (this.restoreSelection) {
      this.restoreSelection = false;
      queueMicrotask(() => {
        if (!shell.isConnected || shell.inert) return;
        const trigger = shell.querySelector<HTMLElement>('[data-source=true]') ??
          shell.querySelector<HTMLElement>('.ds-forge-grid > .ds-segments [aria-pressed=true]');
        trigger?.focus({ preventScroll: true });
        trigger?.scrollIntoView({ block: 'nearest' });
      });
    }
    return shell;
  }

  // A local grid pick does not invoke UIManager.refresh, which normally registers browser Back.
  private watchLocalDrawer(ctx: UIContext) {
    const Watcher = (window as Window & { CloseWatcher?: new () => EventTarget & { destroy(): void } }).CloseWatcher;
    if (!Watcher || this.drawer) return;
    this.localBack = new Watcher();
    this.localBack.addEventListener('close', () => { if (this.back()) ctx.refresh(); }, { once: true });
  }

  private addDismiss(ctx: UIContext, detail: HTMLElement) {
    const close = keyed(button('关闭', () => { this.back(); ctx.refresh(); }, 'ds-quiet ds-drawer-dismiss'), 'detail-close');
    close.setAttribute('aria-label', '关闭详情');
    detail.prepend(close);
  }

  // The 3D sanctum reads these attributes every frame, so arena, pet and starter previews show before departure.
  private expose(shell: HTMLElement, p: Permanent) {
    const starter = FIXED_STARTER.id;
    const pet = this.petPreview ?? p.selectedPetId;
    const preview: SanctuaryPreview = {
      tab: tabKeys[this.tab] ?? 'deploy', arena: this.arena, torment: this.torment, pet,
      petAsset: PET_DEFS[pet].assetId, starter, element: elementOfModule(starter) ?? '',
    };
    this.snapshot = preview;
    Object.assign(shell.dataset, {
      tab: preview.tab, previewArena: preview.arena, previewTorment: String(preview.torment),
      previewPet: preview.pet, previewPetAsset: preview.petAsset, previewStarter: preview.starter,
      previewElement: preview.element,
    });
  }

  private expedition(ctx: UIContext, p: Permanent): View {
    const eligible = p.stash.filter(i => isSpecial(i.rarity));
    const worn = eligible.filter(i => equippedSlot(p, i));
    const soul = soulSummary(worn, p.meta.soul);
    const level = TORMENTS[this.torment];
    const required = this.torment > p.highestTorment
      ? `先在折磨 ${roman[this.torment - 1]} 击败第 ${level.requiredBoss} 位首领并撤离` : '';
    const pending = p.pending.length ? `还有 ${p.pending.length} 件装备待领，请先到熔炉领取` : '';
    const selected = eligible.find(i => i.uid === this.equipUid);
    const preview = (item: Item, source: string, slot?: EquipSlot) => {
      this.equipUid = item.uid;
      this.equipSource = source;
      this.finger = slot === 'ring2' || (slot !== 'ring1' && p.loadout.ring1 && !p.loadout.ring2) ? 'ring2' : 'ring1';
      if (!this.drawer) this.comparisonMotion = 'open';
      this.drawer = true;
      ctx.refresh();
    };
    const hero = column('hero', 'ds-hero-pane');
    const slots = el('div', 'ds-gear-slots');
    const track = (label: string, used: number, max: number) => {
      const meter = el('meter');
      meter.max = max;
      meter.value = Math.min(used, max);
      meter.setAttribute('aria-label', label);
      return el('div', 'ds-track', el('div', 'ds-line', label, el('strong', '', used, '/', max)), meter);
    };
    const capacity = el('div', 'ds-capacity', track('魂点', soul.souls, soul.limit), track('携入件数', soul.count, soul.slots));
    capacity.dataset.overflow = String(Boolean(soul.overflow));
    hero.append(heroPortrait(), el('h2', 'ds-mage-name', CLASS_DEFS['hero-4'].name),
      el('h2', 'ds-rack-title', '出征装备'), capacity, slots,
      el('p', 'ds-soul-key', icon('gold'), '传奇 2 魂', icon('rainbow'), '神话 3 魂'));
    for (const slot of EQUIP_SLOTS) {
      const current = worn.find(i => i.uid === p.loadout[slot]);
      const candidate = current ?? eligible.find(i => i.slot === slotFor(slot) && !equippedSlot(p, i));
      const key = 'loadout-' + slot;
      const cell = candidate ? selectButton('', key, this.drawer && this.equipSource === key,
        () => preview(candidate, key, slot), 'ds-gear-slot') : el('div', 'ds-gear-slot');
      if (this.equipSource === key) cell.dataset.source = 'true';
      cell.append(current ? gearImage(current) : icon(slotFor(slot)), el('span', '', slotName(slot)));
      if (current) {
        cell.style.setProperty('--gear', gearColor(current.rarity));
        cell.setAttribute('aria-label', slotName(slot) + '已携入 ' + descriptor(current));
      } else if (candidate) {
        cell.append(el('small', '', '可选'));
        cell.setAttribute('aria-label', '预览' + slotName(slot) + ' ' + descriptor(candidate));
      }
      slots.append(cell);
    }

    const stash = column('bring-in', 'ds-bring-in');
    stash.id = 'ds-bring-in';
    stash.append(el('h2', 'ds-line', '可携装备', el('span', 'ds-muted', eligible.length, ' 件')));
    if (!eligible.length) {
      stash.append(el('p', 'ds-muted', p.stash.length
        ? '仅传奇和神话能随你出征。其余装备可收藏、改造或回收。'
        : '不带装备也能出征。捡到装备后可在行囊穿戴。'));
    }
    for (const item of eligible) {
      const wearing = equippedSlot(p, item);
      const key = 'bring-' + item.uid;
      const row = selectButton('', key, this.drawer && item === selected,
        () => preview(item, key, wearing), 'ds-list-pick ds-carry-row');
      if (this.equipSource === key) row.dataset.source = 'true';
      row.append(gearImage(item), el('span', '', el('strong', '', itemName(item), ' +', item.rank),
        el('small', 'ds-muted', rarityName(item.rarity), '　', slotName(item.slot), '　等级 ', item.iLvl), itemFlags(item)),
        el('span', '', wearing ? '已携入' : `${RARITY_META[item.rarity].souls} 魂`));
      stash.append(row);
    }
    const work = el('div', 'ds-work ds-three ds-expedition', el('div', 'ds-pair', hero, stash),
      this.stage(eligible.length), this.routeOptions(ctx, p, required, soul.text));
    const motion = this.comparisonMotion;
    this.comparisonMotion = undefined;
    if (selected && (this.drawer || motion === 'close')) {
      const drawer = column('gear-drawer-' + selected.uid, 'ds-detail ds-gear-drawer');
      drawer.append(this.equipDetail(ctx, p, selected, worn, 'ds-drawer-body'));
      if (motion) drawer.dataset.motion = motion;
      if (!this.drawer) {
        drawer.inert = true;
        drawer.setAttribute('aria-hidden', 'true');
        // Mobile and reduced-motion layouts have no exit animation.
        queueMicrotask(() => {
          const exit = drawer.getAnimations()[0];
          if (exit) void exit.finished.then(() => drawer.remove(), () => drawer.remove());
          else drawer.remove();
        });
      }
      work.append(drawer);
    }
    const summary = el('div', 'ds-depart-summary',
      el('strong', '', '本次携入 ', worn.length, ' 件', worn.length ? '　' + worn.map(itemName).join('、') : '　可直接出征'),
      el('span', 'ds-muted', '出战宠物　', PET_DEFS[p.selectedPetId].name));
    const hardBlocked = [soul.overflow, pending, required].filter(Boolean).join('。');
    const dirtyBlock = ctx.spells.resumeBlock(ctx);
    const canSaveAndDepart = !hardBlocked && ctx.spells.dirty && !dirtyBlock;
    const blocked = [hardBlocked, dirtyBlock ? dirtyBlock + '，请先在法阵调整' : '']
      .filter(Boolean).join('。');
    const depart = () => ctx.send('depart', { arena: this.arena, torment: this.torment });
    const invoke = canSaveAndDepart ? () => ctx.spells.submit(ctx, depart) : depart;
    return { work, footer: action(summary,
      canSaveAndDepart ? '保存并出征' : '出征', invoke, blocked) };
  }

  private equipDetail(ctx: UIContext, p: Permanent, item: Item, worn: Item[], cls: string) {
    const active = equippedSlot(p, item);
    const slot = active ?? (item.slot === 'ring' ? this.finger : item.slot);
    const replaced = worn.find(i => i.uid === p.loadout[slot]);
    const rest = worn.filter(i => i !== replaced);
    const projected = soulSummary(active ? rest : [...rest, item], p.meta.soul);
    const reason = !active && rest.some(i => i.legendaryId === item.legendaryId) ? '同名装备只能带一件' : projected.overflow;
    const detail = el('div', cls);
    if (item.slot === 'ring' && !active) detail.append(segments(['戒一', '戒二'], slot === 'ring1' ? 0 : 1, i => {
      this.finger = i ? 'ring2' : 'ring1';
      ctx.refresh();
    }));
    const warning = replaced?.legendaryId === 'leg_mobius' && (active || item.legendaryId !== replaced.legendaryId)
      ? { title: '卸下莫比乌斯法杖', lines: ['卸下法杖后，主动链末尾如有触发器，会退回组件池。'], confirm: '确认换装' } : undefined;
    const equip = button(active ? '卸下' : '携入' + slotName(slot), () => {
      const payload = active ? { slot } : { slot, uid: item.uid };
      ctx.send(active ? 'unequip' : 'equip', payload, warning, () => {
        this.drawer = false;
        this.restoreSelection = true;
        this.comparisonMotion = 'close';
      });
    }, 'ds-secondary', reason);
    const quote = el('div', 'ds-gear-quote',
      el('div', 'ds-line', el('span', reason ? 'ds-danger' : '', reason || (active ? '卸下后 ' : '携入后 ') + projected.text), equip),
      reason && el('p', 'ds-muted', '预览 ', projected.text),
      !active && el('p', 'ds-muted', replaced ? '将替换' + slotName(slot) + '的' + itemName(replaced) : slotName(slot) + '当前为空'));
    detail.append(comparison(item, false, active ? undefined : replaced, quote),
      el('p', 'ds-muted', '装备特效立即生效。属性从 40% 起逐级提升，13 级恢复全额。'));
    return detail;
  }

  private nextBoss(p: Permanent) {
    const next = TORMENTS[Math.min(this.torment + 1, 6) as Torment];
    const ordinal = this.torment === p.highestTorment && this.torment < 6 ? next.requiredBoss : 1;
    return { ordinal, boss: BOSS_DEFS[BOSS_ORDER[ordinal - 1]] };
  }

  private stage(count: number) {
    const stage = el('section', 'ds-stage');
    stage.setAttribute('aria-label', '出征法师');
    stage.dataset.stageWindow = 'true';
    const browse = count && keyed(button('浏览可携装备', () => {
      const row = stage.closest('.ds-work')?.querySelector<HTMLElement>('.ds-carry-row');
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: 'nearest' });
    }, 'ds-quiet'), 'browse-gear');
    if (browse) browse.setAttribute('aria-controls', 'ds-bring-in');
    stage.append(el('div', 'ds-plaque', el('h2', '', CLASS_DEFS['hero-4'].name), browse || null));
    return stage;
  }

  private routeOptions(ctx: UIContext, p: Permanent, required: string, soul: string) {
    const options = column('route', 'ds-route');
    const arena = segments(maps.map(a => a.name), maps.findIndex(a => a.id === this.arena), i => {
      this.arena = maps[i].id;
      ctx.refresh();
    });
    arena.setAttribute('aria-label', '选择战场');
    const tier = segments(roman.slice(1), this.torment - 1, i => {
      this.torment = (i + 1) as Torment;
      ctx.refresh();
    });
    tier.setAttribute('aria-label', '折磨难度');
    Array.from(tier.children).forEach((choice, i) => {
      const locked = i + 1 > p.highestTorment;
      choice.setAttribute('aria-label', '折磨 ' + roman[i + 1] + (locked ? '，查看解锁条件' : ''));
      if (locked) choice.prepend(icon('lock'));
    });
    const d = TORMENTS[this.torment];
    const field = ARENAS[this.arena];
    const time = field.bossIntervalTicks / 60;
    const countdown = `${Math.floor(time / 60)}:${String(time % 60).padStart(2, '0')}`;
    const channel = (240 + (p.meta.extraction ?? 0) * META_NODES.extraction.bonus.extractionTicks) / 60;
    const nextTier = this.torment < 6 && TORMENTS[(this.torment + 1) as Torment];
    const { ordinal, boss } = this.nextBoss(p);
    const objective = nextTier && this.torment === p.highestTorment
      ? `击败该首领并撤离，解锁折磨 ${roman[this.torment + 1]}` : '击败首领可获得装备和组件';
    const map = el('div', 'ds-map-pop ds-route-preview ds-' + this.arena);
    map.id = 'ds-stage-map';
    map.hidden = !this.mapOpen;
    if (this.mapOpen) map.append(arenaDiagram(this.arena));
    const toggle = keyed(button(this.mapOpen ? '收起地图' : '战场地图', () => {
      this.mapOpen = !this.mapOpen;
      map.hidden = !this.mapOpen;
      if (this.mapOpen && !map.childElementCount) map.append(arenaDiagram(this.arena));
      toggle.replaceChildren(icon('map'), this.mapOpen ? '收起地图' : '战场地图');
      toggle.setAttribute('aria-expanded', String(this.mapOpen));
    }, 'ds-quiet ds-map-toggle'), 'stage-map');
    toggle.prepend(icon('map'));
    toggle.setAttribute('aria-expanded', String(this.mapOpen));
    toggle.setAttribute('aria-controls', map.id);
    options.append(el('div', 'ds-line', el('h2', '', '选择战场'), toggle), arena, map,
      el('div', 'ds-briefing', assetImage('portrait-' + boss.id, ''),
        el('div', '', el('strong', '', '第 ', ordinal, ' 位首领　', boss.name), el('small', 'ds-muted', objective))),
      el('p', 'ds-route-extraction', '光圈首次开启 ', countdown, '　守住 ', el('span', 'ds-nowrap', channel, ' 秒')),
      el('p', 'ds-muted ds-route-risk', arenaNotes[this.arena]),
      el('h2', '', '折磨'), tier,
      el('p', required ? 'ds-warning' : 'ds-muted', required || `敌人生命 ×${d.hp}　伤害 ×${d.damage}　装备等级 ${d.minLevel} 至 ${d.maxLevel}`));
    const petId = this.petPreview ?? p.selectedPetId;
    const pet = PET_DEFS[petId];
    const owned = p.unlockedPets.includes(petId);
    const missing = gap(p.currency, pet.cost);
    const select = selector('陪伴宠物', Object.values(PET_DEFS).map(pet => pet.id), petId,
      id => PET_DEFS[id].name + (id === p.selectedPetId ? '　已出战' : p.unlockedPets.includes(id) ? '' : '　未解锁'),
      id => {
        this.petPreview = id === p.selectedPetId ? undefined : id;
        ctx.refresh();
      });
    options.append(el('h2', '', '陪伴宠物', owned && petId !== p.selectedPetId && el('span', 'ds-muted', '　预览')), select, el('p', 'ds-muted', petNotes[petId]));
    if (!owned) {
      options.append(el('div', 'ds-line', el('span', '', '永久解锁　', amount(pet.cost)),
        button('解锁宠物', () => ctx.send('unlockPet', { id: petId },
          { title: '解锁' + pet.name, lines: [...balances(p.currency, pet.cost), '永久解锁后，需手动设为出战宠物。'], confirm: '确认解锁' }),
        'ds-secondary', missing)));
      if (missing) options.append(el('p', 'ds-muted', missing));
    } else if (petId !== p.selectedPetId) {
      options.append(button('设为出战宠物', () => ctx.send('pet', { id: petId }, undefined,
        () => { this.petPreview = undefined; }), 'ds-secondary'));
    }
    options.append(ctx.spells.starters(ctx), el('p', 'ds-route-soul', soul));
    return options;
  }

  private stars(ctx: UIContext, p: Permanent): View {
    const work = el('div', 'ds-work ds-three ds-stars');
    const groups = ['出征后勤', '命运与庇佑', '法阵与巅峰'];
    for (const [index, ids] of starGroups.entries()) {
      const list = column('star-' + index, 'ds-star-group' + (index === this.group ? ' ds-current' : ''));
      const categories = segments(['后勤', '命运', '法阵'], this.group, group => {
        this.group = group;
        this.star = starGroups[group][0];
        this.drawer = false;
        ctx.refresh();
      });
      categories.setAttribute('aria-label', '星图分类');
      list.append(el('h2', '', groups[index]), categories);
      let heading = '';
      for (const id of ids) {
        const { def, rank, price, reason, level, unlocked } = starQuote(p, id);
        if (heading !== def.tier) {
          heading = def.tier;
          list.append(el('h3', 'ds-tier-heading', tierNames[def.tier]));
        }
        const row = selectButton('', 'star-' + id, id === this.star, () => {
          this.group = index;
          this.star = id;
          this.drawer = true;
          ctx.refresh();
        }, 'ds-list-pick ds-star-node');
        if (id === this.star) row.dataset.source = 'true';
        const state = !price ? 'max' : !unlocked ? 'locked' : reason ? 'short' : 'ready';
        row.dataset.state = state;
        const status = { max: '已满级', locked: '待解锁', ready: '可升级', short: '余额不足' }[state];
        row.append(el('strong', '', def.name), el('span', 'ds-node-state', !unlocked && price && icon('lock'), status),
          el('span', 'ds-node-effect', rank, '　', starValue(id, level)),
          price ? el('span', 'ds-node-cost', amount(price)) : '');
        list.append(row);
      }
      work.append(list);
    }
    const { def, level, price, rank, effect, need, reason, unlocked } = starQuote(p, this.star);
    const detail = column('star-detail-' + this.star, 'ds-detail ds-star-preview');
    detail.append(el('h2', '', def.name, '　', rank), el('p', '', effect),
      need && !unlocked ? el('p', 'ds-muted', '需先' + need) : '');
    if (price) {
      for (const k of ['embers', 'crystals'] as const) {
        const cost = price[k] ?? 0;
        if (!cost) continue;
        const owned = p.currency[k];
        detail.append(el('p', 'ds-muted', currencyNames[k], '　需 ', cost, '，现有 ', owned,
          owned < cost ? '，还差 ' + (cost - owned) : '，升级后剩余 ' + (owned - cost)));
      }
    }
    work.append(detail);
    const summary = el('div', 'ds-star-summary',
      price && !reason && el('span', 'ds-star-price', '费用 ', amount(price)),
      el('span', 'ds-star-effect', el('strong', '', def.name, '　', rank), '　', effect),
      !unlocked && price && el('span', 'ds-muted', gap(p.currency, price) || '费用 ' + amount(price)));
    const footer = action(summary, '升级节点', () => {
      if (price) ctx.send('buyNode', { id: def.id }, {
        title: '升级' + def.name, confirm: '确认升级',
        lines: [`${level} 级 → ${level + 1} 级`, effect, ...balances(p.currency, price), '升级立即生效，消耗的资源不退还。'],
      });
    }, reason);
    return { work, footer };
  }

  private chronicle(ctx: UIContext, p: Permanent): View {
    const filters = ['全部', '可领取', '进行中', '已领取'];
    const list = column('chronicles', 'ds-journal');
    const detail = column('chronicle-detail', 'ds-detail ds-journal-detail');
    const work = el('div', 'ds-work ds-journal-work', list, detail);
    const filter = segments(filters, this.journalFilter, index => {
      this.journalFilter = index;
      this.drawer = false;
      this.journalId = undefined;
      ctx.refresh();
    });
    filter.setAttribute('aria-label', '纪事筛选');
    const entries = ACHIEVEMENTS.filter(d => !this.journalFilter || filters[this.journalFilter] === progress(p, d).label);
    const selected = entries.find(d => d.id === this.journalId) ?? entries[0];
    detail.dataset.scroll = 'chronicle-detail-' + (selected?.id ?? 0);
    list.append(el('h2', 'ds-line', '纪事', el('span', 'ds-muted',
      `已领取 ${p.achievements.claimed.length}/${ACHIEVEMENTS.length}`)), filter);
    if (this.claimed) {
      const affordable = starGroups.flat().map(id => starQuote(p, id)).filter(quote => quote.price && !quote.reason);
      const reward = this.claimed;
      const notice = el('p', 'ds-claim-notice', '已领取 ', reward.name, '　', amount(reward));
      notice.setAttribute('role', 'status');
      list.append(notice);
      if (affordable.length) list.append(el('p', 'ds-muted', '星图可升级：',
        affordable.slice(0, 3).map(quote => quote.def.name).join('、')));
    }
    for (const entry of entries) {
      const status = progress(p, entry);
      const row = selectButton('', 'journal-' + entry.id, entry === selected, () => {
        this.journalId = entry.id;
        this.drawer = true;
        ctx.refresh();
      }, 'ds-list-pick ds-journal-entry');
      if (entry === selected) row.dataset.source = 'true';
      row.append(el('span', '', entry.name, entry.metric === 'kills' && el('small', 'ds-journal-scope', '撤离成功才计入')), el('span', 'ds-muted', status.fraction),
        el('span', status.label === '可领取' ? 'ds-ready' : '', status.label));
      list.append(row);
    }
    if (!selected) {
      const empty = this.journalFilter === 1 ? '暂无可领奖励' : '当前筛选无结果';
      list.append(el('p', 'ds-muted', empty));
      return { work, footer: action(empty, '领取奖励', () => {}, empty) };
    }
    const { label, fraction } = progress(p, selected);
    const reward = selected.reward;
    const note = ['reactions', 'peakReaction', 'peakAmplified', 'peakMinions', 'bosses', 'fusions'].includes(selected.metric)
      ? '须在同一局达成并成功撤离，进度不跨局累计。'
      : selected.metric === 'kills' ? '只累计成功撤离时的击杀数。' : '达成后可领取一次奖励。';
    detail.append(el('h2', '', selected.name), el('p', '', '进度 ', fraction, '　', label), el('p', 'ds-muted', note),
      el('h3', 'ds-tier-heading', '纪事奖励'),
      el('div', 'ds-rewards', icon('embers'), `${reward.embers} 余烬`, icon('crystals'), `${reward.crystals} 结晶`));
    const reason = label === '可领取' ? '' : label === '已领取' ? label : '尚未达成　' + fraction;
    const footer = action(selected.name, label === '已领取' ? label : '领取奖励',
      () => ctx.send('claim', { id: selected.id }, { title: '领取纪事奖励', confirm: '确认领取',
        lines: [selected.name, ...balances(p.currency, reward, true), '每项奖励仅能领取一次。'] },
      () => {
        this.claimed = { name: selected.name, embers: reward.embers, crystals: reward.crystals };
        if (this.journalFilter === 1) this.drawer = false;
      }), reason);
    return { work, footer };
  }

  private forge(ctx: UIContext, p: Permanent): View {
    const list = column('forge-grid', 'ds-forge-grid');
    const detail = column('forge-detail', 'ds-detail ds-forge-detail');
    const work = el('div', 'ds-work ds-forge', list, detail);
    const modes = segments(['回收', '强化', '重铸', '赌博'], this.forgeMode, index => {
      this.forgeMode = index;
      this.drawer = index === 3;
      this.batch = false;
      this.affix = 0;
      ctx.refresh();
    });
    modes.setAttribute('aria-label', '熔炉操作');
    list.append(modes);
    if (p.pending.length) {
      list.append(el('h2', 'ds-tier-heading', '待领 ', p.pending.length, ' 件'));
      const full = p.stash.length >= MAX_STASH_SIZE ? '仓库已满，请先回收装备腾出位置' : '';
      if (full) list.append(el('p', 'ds-danger', full));
      for (const item of p.pending) list.append(el('div', 'ds-line ds-pending-entry',
        el('span', '', descriptor(item), itemFlags(item)), keyed(button('领取', () => ctx.send('claimPending', { uid: item.uid }, {
          title: '领取装备', lines: [descriptor(item), `领取后占用 1 格。仓库已有 ${p.stash.length}/${MAX_STASH_SIZE} 件。`],
          confirm: '确认领取',
        }), 'ds-secondary', full), 'pending-' + item.uid)));
    }
    const filtered = p.stash.filter(i => (!this.rarity || this.rarity === i.rarity) && (!this.part || this.part === i.slot)
      && [true, i.locked, !i.locked, i.unextracted][this.filter]);
    const selected = filtered.find(i => i.uid === this.forgeUid) ?? filtered[0];
    detail.dataset.scroll = 'forge-detail-' + this.forgeMode + '-' + (this.batch ? 'batch' : selected?.uid ?? '');
    const reset = () => {
      this.forgeUid = undefined;
      this.affix = 0;
      this.drawer = this.forgeMode === 3;
      ctx.refresh();
    };
    list.append(el('h2', 'ds-line', '圣所仓库', el('span', 'ds-muted', `${p.stash.length}/${MAX_STASH_SIZE}`)),
      p.stash.length ? el('div', 'ds-filters',
        selector('品质筛选', ['', ...RARITIES] as const, this.rarity, r => r ? rarityName(r) : '全部品质', r => { this.rarity = r; reset(); }),
        selector('部位筛选', ['', ...VISUAL_SLOTS] as const, this.part, s => s ? slotName(s) : '全部部位', s => { this.part = s; reset(); }),
        selector('状态筛选', stockFilters, stockFilters[this.filter], s => s, s => {
            this.filter = stockFilters.indexOf(s);
            reset();
          })) : '');
    if (!this.forgeMode && p.stash.length) {
      const shape = segments(['逐件回收', '批量回收'], Number(this.batch), i => {
        this.batch = Boolean(i);
        this.drawer = this.batch;
        ctx.refresh();
      });
      shape.setAttribute('aria-label', '回收方式');
      list.append(shape);
    }
    const grid = el('div', 'ds-stash-grid');
    const batch = filtered.filter(i => !isSpecial(i.rarity) && !i.locked && !equippedSlot(p, i));
    list.append(grid);
    if (!filtered.length && this.forgeMode !== 3) {
      this.drawer = false;
      const empty = p.stash.length ? '没有符合条件的装备，请调整筛选。' : '仓库暂无装备。带回战利品后，可在这里查看和回收。';
      work.classList.add('is-empty');
      list.append(el('div', 'ds-forge-empty ds-muted', icon('bag'), el('p', '', empty)));
      const primary = button(['回收', '强化', '重铸'][this.forgeMode], () => {}, 'ds-primary', empty);
      list.lastElementChild!.id = 'ds-stash-empty';
      primary.setAttribute('aria-describedby', 'ds-stash-empty');
      const footer = el('footer', 'ds-action', primary);
      return { work, footer };
    }

    // Keep the list, the focused UID and the navigation mounted for local preview changes.
    const batchIds = new Set(batch.map(item => item.uid));
    const choose = (item: Item, cell: HTMLButtonElement) => {
      if (this.forgeMode === 3) return;
      const shell = work.closest<HTMLElement>('.ds-shell');
      if (!shell) return;
      this.forgeUid = item.uid;
      this.affix = 0;
      if (this.batch) {
        this.batch = false;
        const buttons = list.querySelectorAll('[aria-label="回收方式"] button');
        buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(!i)));
      }
      this.watchLocalDrawer(ctx);
      this.drawer = true;
      shell.classList.add('has-drawer');
      grid.querySelectorAll<HTMLElement>('[aria-pressed=true]').forEach(b => {
        b.setAttribute('aria-pressed', 'false');
        delete b.dataset.source;
      });
      cell.dataset.source = 'true';
      cell.setAttribute('aria-pressed', 'true');
      list.querySelector('.ds-forge-summary')?.remove();
      detail.replaceChildren();
      detail.dataset.scroll = 'forge-detail-' + this.forgeMode + '-' + item.uid;
      const footer = this.forgeSelection(ctx, p, item, detail, list);
      this.addDismiss(ctx, detail);
      shell.querySelector(':scope > .ds-action')?.replaceWith(footer);
      detail.scrollTop = 0;
      cell.focus({ preventScroll: true });
      cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    const renderCell = (item: Item) => {
      const chosen = this.batch ? batchIds.has(item.uid) : (this.forgeUid ?? selected?.uid) === item.uid && this.forgeMode !== 3;
      const cell = selectButton('', 'stash-' + item.uid, chosen, () => choose(item, cell), 'ds-stash-cell');
      if (this.forgeMode === 3) {
        cell.disabled = true;
        cell.removeAttribute('aria-pressed');
      }
      if (chosen && !this.batch) cell.dataset.source = 'true';
      cell.style.setProperty('--gear', gearColor(item.rarity));
      const wearing = equippedSlot(p, item);
      cell.setAttribute('aria-label', [descriptor(item), itemFlags(item).textContent, wearing && '已穿戴'].filter(Boolean).join(' '));
      cell.append(gearImage(item), el('span', 'ds-cell-rank', icon(item.rarity), '+' + item.rank),
        el('span', 'ds-cell-flags', item.locked && icon('lock'), item.unextracted && icon('door'),
          isSpecial(item.rarity) && icon('soul')), wearing ? el('span', 'ds-worn', icon('equipped')) : '');
      return cell;
    };
    this.populateGrid(grid, filtered, selected, renderCell);
    if (this.forgeMode === 3) return { work, footer: this.gamble(ctx, p, detail) };
    if (this.batch) {
      detail.append(el('h2', '', '批量回收稀有及以下装备'), el('p', 'ds-muted', '只回收筛选出的未穿戴、未锁定装备。传奇和神话须逐件回收。'));
      const group = el('details', 'ds-batch-items', el('summary', '', '查看回收清单　', batch.length, ' 件'));
      group.ontoggle = () => {
        if (group.open && group.childElementCount === 1) {
          group.append(...batch.map(item => el('p', '', descriptor(item))));
        }
      };
      if (batch.length) detail.append(group);
      return { work, footer: this.salvage(ctx, p, detail, batch) };
    }
    return { work, footer: this.forgeSelection(ctx, p, selected, detail, list) };
  }

  /** Stable geometry for every UID, with artwork and interactive controls only near the viewport. */
  private populateGrid(grid: HTMLElement, items: readonly Item[], selected: Item | undefined,
    render: (item: Item) => HTMLButtonElement) {
    const lazy = items.length > 40 && typeof IntersectionObserver !== 'undefined';
    const hosts = items.map((_, i) => {
      const host = el('div', 'ds-stash-position');
      host.dataset.index = String(i);
      return host;
    });
    const mount = (index: number) => {
      const host = hosts[index];
      if (!host.firstElementChild) host.append(render(items[index]));
      return host.firstElementChild as HTMLButtonElement;
    };
    if (lazy) {
      this.stashObserver = new IntersectionObserver(entries => {
        for (const entry of entries) {
          const host = entry.target as HTMLElement;
          if (entry.isIntersecting) mount(Number(host.dataset.index));
          else if (!host.matches(':focus-within') && !host.querySelector('[data-source]')) host.replaceChildren();
        }
      }, { rootMargin: '160px 0px', scrollMargin: '160px 0px' } as IntersectionObserverInit);
    }
    hosts.forEach((host, index) => {
      if (!lazy || index === 0 || items[index] === selected) mount(index);
      this.stashObserver?.observe(host);
    });
    grid.append(...hosts);
    grid.addEventListener('keydown', event => {
      const target = (event.target as HTMLElement).closest<HTMLElement>('.ds-stash-position');
      if (!target || event.altKey || event.ctrlKey || event.metaKey) return;
      const index = Number(target.dataset.index);
      const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').length;
      const move: Record<string, number> = { Home: 0, End: items.length - 1, ArrowLeft: index - 1,
        ArrowRight: index + 1, ArrowUp: index - cols, ArrowDown: index + cols };
      const next = move[event.key];
      if (next === undefined || !hosts[next]) return;
      event.preventDefault();
      mount(next).focus();
    });
  }

  private forgeSelection(ctx: UIContext, p: Permanent, selected: Item, detail: HTMLElement, list: HTMLElement) {
    const lockButton = (suffix = '') => keyed(button(selected.locked ? '解除锁定' : '锁定装备', () =>
      ctx.send('lock', { uid: selected.uid, locked: !selected.locked }, selected.locked ? {
        title: '解除装备锁定', confirm: '确认解锁', lines: [descriptor(selected), '锁定可防止误回收、强化或重铸。确定解锁？'],
      } : undefined), 'ds-quiet'), 'lock-' + selected.uid + suffix);
    detail.append(comparison(selected, this.forgeMode === 1 && selected.rank < MAX_ENHANCE_LEVEL),
      el('div', 'ds-line', el('span', 'ds-muted', equippedSlot(p, selected) ? '已穿戴' : '存放在仓库'), lockButton()));
    if (!this.drawer) list.append(el('div', 'ds-forge-summary',
      el('strong', '', itemName(selected)), el('span', 'ds-muted', rarityName(selected.rarity),
        selected.unextracted && '　未撤出　回收收益仅一成'),
      el('div', 'ds-row', lockButton('-summary'), keyed(button('查看详情', () => {
        this.forgeUid = selected.uid;
        this.drawer = true;
        ctx.refresh();
      }, 'ds-secondary'), 'forge-open-detail'))));
    return this.forgeMode ? this.modify(ctx, p, detail, selected) : this.salvage(ctx, p, detail, [selected]);
  }

  private salvage(ctx: UIContext, p: Permanent, detail: HTMLElement, items: Item[]) {
    const single = items[0];
    const reason = !single ? '暂无符合条件的可回收装备' : single.locked ? '请先解除装备锁定'
      : equippedSlot(p, single) ? '已穿戴，请先在出征页卸下' : '';
    const gain = { embers: 0, gold: 0, shards: 0 };
    let fifths = p.shardFifths;
    for (const item of items) {
      const value = getSalvageYield(calculationItem(item));
      gain.embers += value.embers;
      gain.gold += value.gold;
      gain.shards += value.shards;
      fifths += value.shardFifths;
    }
    gain.shards += Math.floor(fifths / 5);
    const lines = balances(p.currency, gain, true);
    if (fifths !== p.shardFifths) lines.push(`熔炉碎片余量　${p.shardFifths}/5 → ${fifths % 5}/5`);
    const label = this.batch ? `批量回收 ${items.length} 件` : '回收装备';
    const warning = single?.unextracted ? '未撤出，回收所得的余烬、碎片和金币均减至一成。带它成功撤离后可全额回收。' : '';
    if (warning) detail.append(el('p', 'ds-warning', warning));
    if (items.length) detail.append(el('p', '', lines[0]));
    if (reason) detail.append(el('p', 'ds-muted', reason));
    const enhanced = items.filter(i => i.rank > 0).length;
    if (enhanced) lines.push(`其中有 ${enhanced} 件强化装备，强化消耗的金币不返还。`);
    const targets = this.batch ? [`共 ${items.length} 件稀有及以下装备。已排除穿戴中和已锁定的装备。`, ...items.map(descriptor)]
      : single ? [descriptor(single), '共 1 件'] : [];
    return action(items.length ? '获得 ' + amount(gain) : reason, label,
      () => ctx.send('salvage', { uids: items.map(i => i.uid), confirmed: true }, {
        title: this.batch ? '批量回收装备' : '回收装备', confirm: '确认回收',
        lines: [...lines, warning, '回收会销毁装备，无法找回。', ...targets].filter(Boolean),
      }, () => { this.drawer = false; this.forgeUid = undefined; this.affix = 0; }), reason);
  }

  private modify(ctx: UIContext, p: Permanent, detail: HTMLElement, item: Item) {
    const reforge = this.forgeMode === 2;
    const next = item.rank + 1;
    const affixIndex = item.affixes[this.affix] ? this.affix : 0;
    const price = reforge ? (item.rarity === 'white' || item.rarity === 'green' ? undefined : REFORGE_COSTS[item.rarity])
      : ENHANCE_COSTS[next];
    const reason = item.locked ? '请先解除装备锁定'
      : reforge && !p.meta.reforge ? '请先在星图解锁「铁匠锁词条重铸」'
      : reforge && (!price || item.affixes.length < 2) ? '仅限稀有及以上装备，须有至少 2 条随机词条'
      : !price ? '已强化至上限 +12' : gap(p.currency, price);
    const affixLines = item.affixes.map(a => statName(a.stat) + ' +' + formatStat(a.stat, a.value));
    if (reforge && price) {
      detail.append(el('h3', 'ds-tier-heading', '选择保留的随机词条'),
        selector('保留的随机词条', affixLines, affixLines[affixIndex], s => s, s => {
          this.affix = affixLines.indexOf(s);
          ctx.refresh();
        }));
    }
    const title = reforge ? '重铸其余词条' : price ? '强化至 +' + next : '强化';
    const limitation = !reforge && !isSpecial(item.rarity) ? '强化不改变品质，这件装备仍无法随你出征。' : '';
    if (price) {
      detail.append(el('p', '', '从圣所扣除 ', amount(price)));
      if (limitation) detail.append(el('p', 'ds-warning', limitation));
    }
    if (reason) detail.append(el('p', 'ds-muted', reason));
    return action(price ? '费用 ' + amount(price) : reason, title, () => {
      if (!price || reason) return;
      const lines = [descriptor(item), ...balances(p.currency, price)];
      if (reforge) {
        lines.push('保留 ' + affixLines[affixIndex], '其余随机词条重新抽取，结果可能不变。重铸无法撤销。');
        ctx.send('reforge', { uid: item.uid, index: affixIndex }, { title, lines, confirm: '确认重铸' });
      } else {
        if (limitation) lines.push(limitation);
        lines.push(`强化 +${item.rank} → +${next}，必定成功。`);
        ctx.send('enhance', { uid: item.uid }, { title, lines, confirm: '确认强化' });
      }
    }, reason);
  }

  private gamble(ctx: UIContext, p: Permanent, detail: HTMLElement) {
    const tier = TORMENTS[p.highestTorment];
    const reason = p.stash.length >= MAX_STASH_SIZE ? '仓库已满，请先腾出 1 格' : gap(p.currency, GAMBLE_COST);
    const slot = this.gambleSlot;
    const odds = RARITIES.map((r, index) => `${rarityName(r)} ${Math.round(100 * GAMBLE_WEIGHTS[index])}%`).join('　');
    const level = `折磨 ${roman[tier.id]}　装备等级 ${tier.minLevel} 至 ${tier.maxLevel}`;
    const note = '随机获得 1 件指定部位的装备。每次独立抽取，无保底。';
    detail.append(el('h2', '', '秘法定向赌博'),
      segments(VISUAL_SLOTS.map(slotName), VISUAL_SLOTS.indexOf(slot), i => { this.gambleSlot = VISUAL_SLOTS[i]; ctx.refresh(); }),
      el('p', '', level), el('p', '', note), el('p', 'ds-muted', odds), el('p', '', '从圣所扣除 ', amount(GAMBLE_COST)),
      reason ? el('p', 'ds-danger', reason) : '');
    return action('费用 ' + amount(GAMBLE_COST), '定向赌博',
      () => ctx.send('gamble', { slot }, { title: '秘法定向赌博', confirm: '确认赌博',
        lines: ['指定部位　' + slotName(slot), level, ...balances(p.currency, GAMBLE_COST), odds, note] }), reason);
  }
}

function gearImage(item: Item) {
  const type = item.slot === 'amulet' || item.slot === 'ring' ? 'accessory' : item.slot;
  const image = assetImage(`equip_${type}_${item.rarity}`, '');
  return el('span', 'ds-gear-image', image, type === 'accessory' && icon(item.slot));
}

// An oblique ground plan uses the same walls and pillar coordinates as the selected battlefield.
function arenaDiagram(arena: ArenaId) {
  const layout = createArenaLayout(arena);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 520 246');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', '战场俯视图。你从中央出发，周围八根石柱可挡住直射攻击。');
  svg.classList.add('ds-arena-diagram');
  const draw = (tag: string, attrs: Record<string, string | number>) => {
    const node = document.createElementNS(ns, tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
    svg.append(node);
  };
  const point = (x: number, z: number) => [260 + 2.4 * (x - z), 124 + 1.12 * (x + z)].join(',');
  function floor(scale: number) {
    const min = layout.min * scale;
    const max = layout.max * scale;
    return `M${point(min, min)} L${point(max, min)} ${point(max, max)} ${point(min, max)}Z`;
  }
  draw('path', { d: floor(1), fill: 'var(--field)', stroke: 'currentColor', 'stroke-width': 1.5 });
  draw('path', { d: floor(0.96), fill: 'none', stroke: 'currentColor', opacity: .45 });
  for (let k = -45; k <= 45; k += 5) {
    draw('path', { d: `M${point(k, -48)}L${point(k, 48)}M${point(-48, k)}L${point(48, k)}`,
      fill: 'none', stroke: 'currentColor', opacity: k % 15 ? .08 : .16 });
  }
  for (const radius of [28, 12, 5.2]) {
    draw('ellipse', { cx: 260, cy: 124, rx: 2.4 * Math.SQRT2 * radius, ry: 1.12 * Math.SQRT2 * radius,
      fill: 'none', stroke: 'currentColor', 'stroke-dasharray': radius > 6 ? '4 5' : 'none', opacity: .64 });
  }
  for (const pillar of layout.pillars) {
    const x = 260 + 2.4 * (pillar.x - pillar.z);
    const y = 124 + 1.12 * (pillar.x + pillar.z);
    draw('path', { d: 'M-6 0l-9 5 12 0 8-5Z', fill: 'var(--ds-bg-void)', opacity: .72, transform: `translate(${x} ${y})` });
    draw('path', { d: 'M-5 -16v16l5 3 5-3v-16l-5-3Z M-5 -16l5 3 5-3 M0 -13V3', stroke: 'currentColor', fill: 'var(--ds-surface-raised)',
      transform: `translate(${x} ${y})` });
  }
  draw('path', { d: 'M260 113L267 125L260 132L253 125Z', fill: 'var(--ds-warning)', stroke: 'var(--ds-text-primary)' });
  return svg;
}

