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
  assetImage, button, el, formatStat, header, heroPortrait, icon, itemFlags, itemName, rarityName, segments, slotName, statName,
  type UIContext,
} from './shared';
import { elementOfModule } from './SpellEditor';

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
  crypt: '石柱可挡住直射攻击。靠近宝箱即可打开。',
  marsh: '酸雨会减速并使敌人潮湿。元素反应伤害加成提高 15%。',
  foundry: '敌人护甲增加 20，留意地面喷发。本图新装备撤出后回收可多得 20% 基础碎片。',
  citadel: '精英和首领更早到来，传奇和神话掉落权重提高 10%。',
};
const petNotes: Record<PetId, string> = {
  'pet-0': '搜索范围 16 米，可代捡普通、精良和稀有装备。',
  'pet-1': '装备寻获率提高 15%。',
  'pet-2': '安全袋可保护一件未穿戴的白绿蓝装备。',
  'pet-3': '战利品行囊增加 8 格。',
  'pet-4': '拾取半径增加 1.5 米，经验获得提高 10%。',
  'pet-5': '每局可护送 1 至 3 件白绿蓝装备，继续战斗 10 秒后送达。',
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
  const tone = reason === '已领取' || reason === '已满级' ? 'ds-muted' : 'ds-danger';
  if (reason && !body.textContent?.includes(reason) && reason !== label) body.append(el('div', tone + ' ds-action-reason', reason));
  else if (reason) body.classList.add(tone);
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
  return [`永久账户${credit ? '获得' : '支付'} ${amount(price)}`,
    ...coins.filter(k => price[k]).map(k => `${currencyNames[k]}　${wallet[k]} → ${wallet[k] + (credit ? 1 : -1) * price[k]!}`)];
}
function metric(key: StatKey, value: number) {
  return formatStat(key, value) + (key === 'moveSpeed' ? '\u00a0米/秒' : '');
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
  const other = nextRank ? itemBonuses({ ...gear, rank: gear.rank + 1 }, 1, false)
    : original && itemBonuses(calculationItem(original), 1, true);
  const keys = [...new Set([...Object.keys(raw), ...Object.keys(other ?? {})])] as StatKey[];
  const table = el('table', 'ds-compare');
  const head = el('tr', '', el('th', '', '属性'), el('th', '', '原值'),
    special && el('th', '', '1 级携入'), other && el('th', '', nextRank ? '强化后' : '当前携入'));
  const rows = el('tbody');
  for (const k of keys) {
    const rawCell = el('td', '', metric(k, raw[k] ?? 0));
    const carriedCell = special && el('td', '', metric(k, carried[k] ?? 0));
    const otherCell = other && el('td', '', metric(k, other[k] ?? 0));
    if (other) {
      // Enhance preview: the next rank against the raw value. Swap preview: this item against the equipped one.
      const target = nextRank ? other[k] ?? 0 : (special ? carried[k] : raw[k]) ?? 0;
      const base = nextRank ? raw[k] ?? 0 : other[k] ?? 0;
      const cell = nextRank ? otherCell : carriedCell || rawCell;
      if (cell) markDelta(cell, k, target - base);
    }
    rows.append(el('tr', '', el('th', '', statName(k)), rawCell, carriedCell, otherCell));
  }
  table.append(el('thead', '', head), rows);
  const result = el('div', 'ds-item-comparison', el('h2', 'ds-item-heading', icon(item.rarity), itemName(item), ' +', item.rank),
    el('div', 'ds-muted', `${rarityName(item.rarity)}　${slotName(item.slot)}　装备等级 ${item.iLvl}`),
    itemFlags(item), equipAction, table);
  result.style.setProperty('--gear', `var(--ds-rarity-${item.rarity})`);
  if (item.legendaryId) result.append(el('p', '', LEGENDARIES.find(d => d.id === item.legendaryId)?.description));
  return result;
}
function equippedSlot(p: Permanent, item: Item) {
  return EQUIP_SLOTS.find(slot => p.loadout[slot] === item.uid);
}
// Signed difference under the value so direction survives grayscale and color-blind reading.
function markDelta(cell: HTMLElement, key: StatKey, diff: number) {
  const text = formatStat(key, Math.abs(diff));
  if (!diff || text === '0' || text === '0%') return;
  cell.classList.add(diff > 0 ? 'ds-delta-up' : 'ds-delta-down');
  cell.append(el('span', 'ds-delta', diff > 0 ? '+' + text : '-' + text));
}
function soulSummary(items: readonly Item[], level = 0) {
  const count = items.length;
  const souls = items.reduce((n, item) => n + RARITY_META[item.rarity].souls, 0);
  const limit = 3 + level;
  const slots = level ? 2 : 1;
  const overflow = [souls > limit ? `魂点超出 ${souls - limit}` : '', count > slots ? `携入超出 ${count - slots} 件` : '']
    .filter(Boolean).join('，');
  return { text: `魂点 ${souls}/${limit}　携入 ${count}/${slots} 件`, souls, limit, overflow };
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
    case 'duo': return level ? '满足双前置可出现双重机制' : '未开启';
    case 'fourth': return `${3 + level} 选 1`;
    case 'links': return `${level === 2 ? 5 : 4} 条链，每链 ${level ? 4 : 3} 格`;
    case 'soul': return `${3 + level} 魂，${level ? 2 : 1} 件`;
    case 'reforge': return level ? '保留 1 条，重铸其余' : '未开启';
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
  const need = def.tier === 'forbidden' ? '解锁折磨 III' : def.tier === 'paragon' ? '在折磨 VI 成功撤离' : '';
  const unlocked = def.tier === 'beginner' || (def.tier === 'forbidden' ? p.highestTorment >= 3
    : p.achievements.extracted.some(e => e.torment === 6));
  const reason = price ? [!unlocked && '前置未解锁，需先' + need, gap(p.currency, price) && '余额不足，' + gap(p.currency, price)].filter(Boolean).join('。') : '已满级';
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
  private starterId?: ModuleId;
  private snapshot?: SanctuaryPreview;

  get activeTab() { return this.tab; }
  /** Read-only view of the current selections, including previews that are not committed yet. */
  get preview(): Readonly<SanctuaryPreview> | undefined { return this.snapshot; }

  // UI-02: after a raid, land on the forge when items wait to be claimed, otherwise on deployment.
  landOnReturn(p: Permanent): void {
    this.tab = p.pending.length > 0 ? 2 : 0;
    this.drawer = false;
  }

  back(): boolean {
    if (!this.drawer) return false;
    this.drawer = false;
    this.restoreSelection = true;
    return true;
  }

  render(ctx: UIContext): HTMLElement {
    const p = ctx.save?.permanent;
    if (!p) return el('main', 'ds-shell', '正在读取圣所');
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
    const detail = view.work.querySelector<HTMLElement>('.ds-detail');
    if (detail && this.drawer) {
      const close = button('关闭', () => { this.back(); ctx.refresh(); }, 'ds-quiet ds-drawer-dismiss');
      close.setAttribute('aria-label', '关闭详情');
      detail.prepend(close);
    }
    const shell = el('main', 'ds-shell' + (this.drawer && detail ? ' has-drawer' : ''), nav, view.work, view.footer);
    this.expose(shell, view.work, p);
    if (this.restoreSelection) {
      this.restoreSelection = false;
      queueMicrotask(() => {
        if (!shell.isConnected || shell.inert) return;
        const trigger = shell.querySelector<HTMLElement>('[data-source=true]') ??
          shell.querySelector<HTMLElement>('.ds-forge-grid > .ds-segments [aria-pressed=true]');
        trigger?.focus({ preventScroll: true });
      });
    }
    return shell;
  }


  // The 3D sanctum reads these attributes every frame, so arena, pet and starter previews show before departure.
  private expose(shell: HTMLElement, work: HTMLElement, p: Permanent) {
    const main = work.querySelector<HTMLSelectElement>('select[data-key="starter-main"]');
    if (main?.value) this.starterId = main.value as ModuleId;
    const starter = this.starterId
      ?? p.starter.flatMap(link => link.slots).find(module => module?.uid === 'starter')?.id ?? '';
    const pet = this.petPreview ?? p.selectedPetId;
    const preview: SanctuaryPreview = {
      tab: tabKeys[this.tab] ?? 'deploy', arena: this.arena, torment: this.torment, pet,
      petAsset: PET_DEFS[pet].assetId, starter, element: starter ? elementOfModule(starter) ?? '' : '',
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
    const pending = p.pending.length ? `待领 ${p.pending.length} 件，请先在熔炉整理仓库并领取` : '';
    const selected = eligible.find(i => i.uid === this.equipUid);
    const preview = (item: Item, slot?: EquipSlot) => {
      this.equipUid = item.uid;
      this.finger = slot === 'ring2' || (slot !== 'ring1' && p.loadout.ring1 && !p.loadout.ring2) ? 'ring2' : 'ring1';
      this.drawer = true;
      ctx.refresh();
    };
    const hero = column('hero', 'ds-hero-pane');
    const slots = el('div', 'ds-gear-slots');
    const meter = el('meter');
    meter.max = soul.limit;
    meter.value = soul.souls;
    meter.setAttribute('aria-label', '携入魂点');
    const capacity = el('div', 'ds-capacity', el('strong', '', soul.text), meter,
      el('span', 'ds-muted', '传奇 2 魂　神话 3 魂'));
    capacity.dataset.overflow = String(Boolean(soul.overflow));
    hero.append(heroPortrait(), el('h2', 'ds-mage-name', CLASS_DEFS['hero-4'].name),
      el('h2', 'ds-rack-title', '六槽与魂容'), slots, capacity);
    for (const slot of EQUIP_SLOTS) {
      const current = worn.find(i => i.uid === p.loadout[slot]);
      const candidate = current ?? eligible.find(i => i.slot === slotFor(slot) && !equippedSlot(p, i));
      const cell = candidate ? keyed(button('', () => preview(candidate, slot), 'ds-gear-slot'), 'loadout-' + slot)
        : el('div', 'ds-gear-slot');
      cell.append(current ? gearImage(current) : icon(slotFor(slot)), el('span', '', slotName(slot)));
      if (current) {
        cell.style.setProperty('--gear', `var(--ds-rarity-${current.rarity})`);
        cell.setAttribute('aria-label', slotName(slot) + ' ' + descriptor(current));
      }
      slots.append(cell);
    }

    const stash = column('bring-in', 'ds-bring-in');
    const title = el('h2', 'ds-line', '携入装备', el('span', 'ds-muted', `可选 ${eligible.length} 件`));
    stash.append(title);
    if (pending) stash.append(el('p', 'ds-danger', pending));
    if (!eligible.length) {
      stash.append(el('p', 'ds-muted', '暂无可携入的传奇或神话装备。可在战场拾取，或在熔炉定向赌博获得。'));
    }
    for (const item of eligible) {
      const wearing = equippedSlot(p, item);
      const row = selectButton('', 'bring-' + item.uid, item === selected, () => preview(item, wearing), 'ds-list-pick ds-carry-row');
      if (item === selected) row.dataset.source = 'true';
      row.append(gearImage(item), el('span', '', el('strong', '', itemName(item), ' +', item.rank),
        el('span', 'ds-muted', '　', rarityName(item.rarity), '　', slotName(item.slot)), itemFlags(item)),
        el('span', '', wearing ? '已携入' : `可携入　${RARITY_META[item.rarity].souls} 魂`));
      stash.append(row);
      if (item === selected && this.drawer) stash.append(this.equipDetail(ctx, p, item, worn, 'ds-carry-detail'));
    }
    const work = el('div', 'ds-work ds-three ds-expedition',
      el('div', 'ds-pair', hero, stash), this.stage(ctx, p), this.routeOptions(ctx, p, required, soul.text));
    if (selected && this.drawer) {
      const drawer = column('gear-drawer-' + selected.uid, 'ds-detail ds-gear-drawer');
      drawer.append(this.equipDetail(ctx, p, selected, worn, 'ds-drawer-body'));
      work.append(drawer);
    } else {
      stash.append(this.routePreview(p));
    }
    const summary = `${ARENAS[this.arena].name}　折磨 ${roman[this.torment]}　${PET_DEFS[p.selectedPetId].name}`;
    // UI-03: a valid unsaved spell draft is saved and deployed in one tap instead of blocking departure.
    const hardBlocked = [soul.overflow, pending, required].filter(Boolean).join('。');
    const dirtyBlock = ctx.spells.dirty ? ctx.spells.resumeBlock(ctx) : undefined;
    const canSaveAndDepart = !hardBlocked && ctx.spells.dirty && !dirtyBlock;
    const blocked = [hardBlocked, ctx.spells.dirty && dirtyBlock ? dirtyBlock + '，请先在法阵调整' : '']
      .filter(Boolean).join('。');
    const depart = () => ctx.send('depart', { arena: this.arena, torment: this.torment });
    const invoke = canSaveAndDepart ? () => ctx.spells.submit(ctx, depart) : depart;
    return { work, footer: action(blocked || (canSaveAndDepart ? '开局模块将先保存，再出征' : summary),
      canSaveAndDepart ? '保存并出征' : '出征', invoke, blocked) };
  }

  private equipDetail(ctx: UIContext, p: Permanent, item: Item, worn: Item[], cls: string) {
    const active = equippedSlot(p, item);
    const slot = active ?? (item.slot === 'ring' ? this.finger : item.slot);
    const replaced = worn.find(i => i.uid === p.loadout[slot]);
    const rest = worn.filter(i => i !== replaced);
    const projected = soulSummary(active ? rest : [...rest, item], p.meta.soul);
    const reason = !active && rest.some(i => i.legendaryId === item.legendaryId) ? '同名装备规则只能启用一次' : projected.overflow;
    const detail = el('div', cls);
    if (item.slot === 'ring' && !active) detail.append(segments(['戒一', '戒二'], slot === 'ring1' ? 0 : 1, i => {
      this.finger = i ? 'ring2' : 'ring1';
      ctx.refresh();
    }));
    const warning = replaced?.legendaryId === 'leg_mobius' && (active || item.legendaryId !== replaced.legendaryId)
      ? { title: '卸下莫比乌斯法杖', lines: ['法阵末端的回指触发器将拆下并返还组件池。'], confirm: '确认换装' } : undefined;
    const equip = button(active ? '卸下' : '携入' + slotName(slot), () => {
      const payload = active ? { slot } : { slot, uid: item.uid };
      ctx.send(active ? 'unequip' : 'equip', payload, warning, () => { this.drawer = false; });
    }, 'ds-secondary', reason);
    const quote = el('div', 'ds-gear-quote',
      el('div', 'ds-line', el('span', reason ? 'ds-danger' : '', reason || '换装后 ' + projected.text), equip),
      reason && el('p', 'ds-muted', '换装后 ', projected.text),
      !active && replaced && el('p', 'ds-muted', '将替换', slotName(slot), '的', itemName(replaced)));
    detail.append(comparison(item, false, active ? undefined : replaced, quote),
      el('p', 'ds-muted', '携入时属性按 40% 生效，13 级恢复全额。装备特效立即生效。'));
    return detail;
  }

  private nextBoss(p: Permanent) {
    const next = TORMENTS[Math.min(this.torment + 1, 6) as Torment];
    const ordinal = this.torment === p.highestTorment && this.torment < 6 ? next.requiredBoss : 1;
    return { ordinal, boss: BOSS_DEFS[BOSS_ORDER[ordinal - 1]] };
  }

  // Desktop center stays open for the live 3D mage. Only a plaque sits on the lower edge; the map opens on demand.
  private stage(ctx: UIContext, p: Permanent) {
    const { ordinal, boss } = this.nextBoss(p);
    const stage = el('section', 'ds-stage');
    stage.setAttribute('aria-label', '法师展台');
    stage.dataset.stageWindow = 'true';
    const toggle = keyed(button(this.mapOpen ? '收起地图' : '战场地图', () => {
      this.mapOpen = !this.mapOpen;
      ctx.refresh();
    }, 'ds-secondary ds-map-toggle'), 'stage-map');
    toggle.prepend(icon('map'));
    toggle.setAttribute('aria-expanded', String(this.mapOpen));
    toggle.setAttribute('aria-controls', 'ds-stage-map');
    if (this.mapOpen) {
      const map = el('div', 'ds-map-pop ds-route-preview ds-' + this.arena,
        el('h3', '', ARENAS[this.arena].name, '　战场俯视'), arenaDiagram(this.arena));
      map.id = 'ds-stage-map';
      stage.append(map);
    }
    const crest = el('figure', 'ds-crest', assetImage('portrait-' + boss.id, boss.name));
    stage.append(el('div', 'ds-plaque', crest,
      el('div', 'ds-plaque-copy',
        el('h2', 'ds-plaque-title', CLASS_DEFS['hero-4'].name),
        el('p', 'ds-plaque-route', ARENAS[this.arena].name, '　折磨 ', roman[this.torment], '　', PET_DEFS[this.petPreview ?? p.selectedPetId].name),
        el('p', 'ds-plaque-boss', boss.name, '　首轮第 ', ordinal, ' 位首领')),
      toggle));
    return stage;
  }

  private routePreview(p: Permanent) {
    const { ordinal, boss } = this.nextBoss(p);
    return el('div', 'ds-route-preview ds-' + this.arena, el('h2', '', '战场预览'),
      arenaDiagram(this.arena), el('div', 'ds-briefing', assetImage('portrait-' + boss.id, boss.name),
        el('div', '', el('strong', '', boss.name), el('p', '', '首轮第 ' + ordinal + ' 位首领'))));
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
    options.append(el('h2', '', field.name), arena,
      el('p', 'ds-route-extraction', countdown, ' 开启撤离门，坚守 ', el('span', 'ds-nowrap', channel, ' 秒'), '即可撤离'),
      ...(nextTier && this.torment === p.highestTorment ? [el('p', 'ds-muted',
        (nextTier.requiredBoss === 1 ? '击败首领' : '击败第 ' + nextTier.requiredBoss + ' 位首领') +
        '并撤离解锁折磨 ' + roman[this.torment + 1])] : []),
      el('p', 'ds-muted', arenaNotes[this.arena]),
      el('h2', '', '折磨'), tier,
      el('p', required ? 'ds-danger' : 'ds-muted', required || `敌人生命 ×${d.hp}　伤害 ×${d.damage}　装备等级 ${d.minLevel} 至 ${d.maxLevel}`));
    const petId = this.petPreview ?? p.selectedPetId;
    const pet = PET_DEFS[petId];
    const owned = p.unlockedPets.includes(petId);
    const missing = gap(p.currency, pet.cost);
    const select = selector('陪伴宠物', Object.values(PET_DEFS).map(pet => pet.id), petId,
      id => PET_DEFS[id].name + (id === p.selectedPetId ? '　已出战' : p.unlockedPets.includes(id) ? '' : '　待解锁'),
      id => {
        this.petPreview = id === p.selectedPetId ? undefined : id;
        ctx.refresh();
      });
    options.append(el('h2', '', '陪伴宠物'), select, el('p', 'ds-muted', petNotes[petId]));
    if (!owned) {
      options.append(el('div', 'ds-line', el('span', '', amount(pet.cost)),
        button('解锁宠物', () => ctx.send('unlockPet', { id: petId },
          { title: '解锁' + pet.name, lines: [...balances(p.currency, pet.cost), '永久解锁，出战前仍需选择本宠物。'], confirm: '确认解锁' }),
        'ds-secondary', missing)));
      if (missing) options.append(el('p', 'ds-danger', missing));
    } else if (petId !== p.selectedPetId) {
      options.append(button('设为出战宠物', () => ctx.send('pet', { id: petId }, undefined,
        () => { this.petPreview = undefined; }), 'ds-secondary'));
    }
    options.append(ctx.spells.starters(ctx), el('p', 'ds-route-soul', soul));
    return options;
  }

  private stars(ctx: UIContext, p: Permanent): View {
    const work = el('div', 'ds-work ds-three ds-stars');
    const groups = ['搜打撤后勤', '肉鸽机制', '法阵与巅峰'];
    for (const [index, ids] of starGroups.entries()) {
      const list = column('star-' + index, 'ds-star-group' + (index === this.group ? ' ds-current' : ''));
      const categories = segments(['后勤', '机制', '法阵'], this.group, group => {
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
        row.append(icon(reason && price ? 'lock' : 'gold'),
          el('span', '', el('strong', '', def.name), el('span', 'ds-muted', '　', rank),
            el('span', 'ds-node-effect', starValue(id, level))),
          el('span', 'ds-node-cost', !price ? '已满级' : unlocked ? amount(price) : '待解锁'));
        list.append(row);
      }
      work.append(list);
    }
    const { def, level, price, rank, effect, need, reason } = starQuote(p, this.star);
    const detail = column('star-detail-' + this.star, 'ds-detail ds-star-preview');
    detail.append(el('h2', '', def.name, '　', rank), el('p', '', effect),
      el('p', 'ds-muted', need ? '前置条件　' + need : '初阶节点无前置条件'));
    if (price) {
      const lines = balances(p.currency, price);
      detail.append(el('p', '', lines[0]));
      if (!gap(p.currency, price)) lines.slice(1).forEach(line => detail.append(el('div', 'ds-muted', line)));
      else detail.append(el('p', 'ds-muted', `持有 ${p.currency.embers} 余烬　${p.currency.crystals} 结晶`));
    }
    if (reason) detail.append(el('p', price ? 'ds-danger' : 'ds-muted', reason));
    work.append(detail);
    const summary = el('div', 'ds-star-summary',
      price && el('span', 'ds-star-price', '费用 ', amount(price)),
      el('span', 'ds-star-effect', el('strong', '', def.name, '　', rank), '　', effect),
      need && el('span', 'ds-muted', '前置 ', need));
    const footer = action(summary, '升级节点', () => {
      if (price) ctx.send('buyNode', { id: def.id }, {
        title: '升级' + def.name, confirm: '确认升级',
        lines: [`${level} 级 → ${level + 1} 级`, effect, ...balances(p.currency, price), '购买后立即生效，无法退还。'],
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
      row.append(el('span', '', entry.name, entry.metric === 'kills' && el('small', 'ds-journal-scope', '仅统计成功撤离')), el('span', 'ds-muted', status.fraction),
        el('span', status.label === '可领取' ? 'ds-ready' : '', status.label));
      list.append(row);
    }
    if (!selected) {
      const empty = this.journalFilter === 1 ? '暂无可领取纪事' : '当前筛选无结果';
      list.append(el('p', 'ds-muted', empty));
      return { work, footer: action(empty, '领取奖励', () => {}, empty) };
    }
    const { label, fraction } = progress(p, selected);
    const reward = selected.reward;
    const note = ['reactions', 'peakReaction', 'peakAmplified', 'peakMinions', 'bosses', 'fusions'].includes(selected.metric)
      ? '须在同一局完成并成功撤离。未达标的单局进度不跨局保留。'
      : selected.metric === 'kills' ? '仅统计成功撤离。' : '达成后可在圣所领取一次。';
    detail.append(el('h2', '', selected.name), el('p', '', '进度 ', fraction, '　', label), el('p', 'ds-muted', note),
      el('h3', 'ds-tier-heading', '永久账户奖励'),
      el('div', 'ds-rewards', icon('embers'), `${reward.embers} 余烬`, icon('crystals'), `${reward.crystals} 结晶`));
    const reason = label === '可领取' ? '' : label === '已领取' ? label : '尚未达成　' + fraction;
    const footer = action(`${reward.embers} 余烬　${reward.crystals} 结晶`, label === '已领取' ? label : '领取奖励',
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
          title: '领取待领装备', lines: [descriptor(item), `移入永久仓库，占用 1 格。已有 ${p.stash.length}/${MAX_STASH_SIZE} 件。`],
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
    list.append(el('h2', 'ds-line', '永久仓库', el('span', 'ds-muted', `${p.stash.length}/${MAX_STASH_SIZE}`)),
      el('div', 'ds-filters',
        selector('品质筛选', ['', ...RARITIES] as const, this.rarity, r => r ? rarityName(r) : '全部品质', r => { this.rarity = r; reset(); }),
        selector('部位筛选', ['', ...VISUAL_SLOTS] as const, this.part, s => s ? slotName(s) : '全部部位', s => { this.part = s; reset(); }),
        selector('状态筛选', stockFilters, stockFilters[this.filter], s => s, s => {
            this.filter = stockFilters.indexOf(s);
            reset();
          })));
    if (!this.forgeMode) {
      const shape = segments(['逐件回收', '批量回收白绿蓝'], Number(this.batch), i => {
        this.batch = Boolean(i);
        this.drawer = this.batch;
        ctx.refresh();
      });
      shape.setAttribute('aria-label', '回收方式');
      list.append(shape);
    }
    const grid = el('div', 'ds-stash-grid');
    const batch = filtered.filter(i => !isSpecial(i.rarity) && !i.locked && !equippedSlot(p, i));
    for (const item of filtered) {
      const chosen = this.batch ? batch.includes(item) : selected === item;
      const cell = selectButton('', 'stash-' + item.uid, chosen, () => {
        this.forgeUid = item.uid;
        this.affix = 0;
        this.batch = false;
        this.drawer = true;
        ctx.refresh();
      }, 'ds-stash-cell');
      const flags = itemFlags(item);
      if (item === selected && !this.batch && this.forgeMode !== 3) cell.dataset.source = 'true';
      cell.style.setProperty('--gear', `var(--ds-rarity-${item.rarity})`);
      const wearing = equippedSlot(p, item);
      cell.setAttribute('aria-label', [descriptor(item), flags.textContent, wearing && '已穿戴'].filter(Boolean).join(' '));
      cell.append(gearImage(item), el('span', 'ds-cell-rank', icon(item.rarity), '+' + item.rank),
        el('span', 'ds-cell-flags', item.locked && icon('lock'), item.unextracted && icon('door'),
          isSpecial(item.rarity) && icon('soul')), wearing ? el('span', 'ds-worn', '穿戴') : '');
      grid.append(cell);
    }
    list.append(grid);
    if (!filtered.length) list.append(el('p', 'ds-muted', p.stash.length ? '当前筛选无结果' : !this.forgeMode ? '暂无可回收装备' : '暂无装备'));
    if (this.forgeMode === 3) return { work, footer: this.gamble(ctx, p, detail) };
    if (this.batch) {
      detail.append(el('h2', '', '回收筛选内的白绿蓝装备'), el('p', 'ds-muted', '已排除穿戴中与已锁定的装备，传奇与神话请逐件回收。'));
      for (const item of batch) detail.append(el('p', '', descriptor(item)));
      return { work, footer: this.salvage(ctx, p, detail, batch) };
    }
    if (!selected) {
      const empty = p.stash.length ? '请调整筛选条件' : '仓库暂无装备';
      detail.append(el('p', 'ds-muted', empty));
      return { work, footer: action(empty, ['回收', '强化', '重铸'][this.forgeMode], () => {}, empty) };
    }
    const lockButton = (suffix = '') => keyed(button(selected.locked ? '解除锁定' : '锁定装备', () =>
      ctx.send('lock', { uid: selected.uid, locked: !selected.locked }, selected.locked ? {
        title: '解除装备锁定', confirm: '确认解锁', lines: [descriptor(selected), '解锁后可以回收、强化或重铸该装备。'],
      } : undefined), 'ds-quiet'), 'lock-' + selected.uid + suffix);
    detail.append(comparison(selected, this.forgeMode === 1 && selected.rank < MAX_ENHANCE_LEVEL),
      el('div', 'ds-line', el('span', 'ds-muted', equippedSlot(p, selected) ? '已穿戴' : '存放在仓库'), lockButton()));
    if (!this.drawer) list.append(el('div', 'ds-forge-summary',
      el('strong', '', itemName(selected)), el('span', 'ds-muted', rarityName(selected.rarity),
        selected.unextracted && '　未撤出　回收一成'),
      el('div', 'ds-row', lockButton('-summary'), keyed(button('查看详情', () => {
        this.forgeUid = selected.uid;
        this.drawer = true;
        ctx.refresh();
      }, 'ds-secondary'), 'forge-open-detail'))));
    if (!this.forgeMode) return { work, footer: this.salvage(ctx, p, detail, [selected]) };
    return { work, footer: this.modify(ctx, p, detail, selected) };
  }

  private salvage(ctx: UIContext, p: Permanent, detail: HTMLElement, items: Item[]) {
    const single = items[0];
    const reason = !single ? '当前筛选内没有可回收装备' : single.locked ? '已锁定，请先解除锁定'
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
    const label = this.batch ? `批量回收 ${items.length} 件` : '回收选中项';
    const warning = single?.unextracted ? '未撤出 回收一成。携带本件成功撤离后可全额回收。' : '';
    if (warning) detail.append(el('p', 'ds-warning', warning));
    if (items.length) detail.append(el('p', '', lines[0]));
    if (reason) detail.append(el('p', 'ds-danger', reason));
    const targets = this.batch ? [`仅回收筛选内未穿戴、未锁定的白绿蓝装备，共 ${items.length} 件。`, ...items.map(descriptor)]
      : single ? [descriptor(single), '共 1 件'] : [];
    return action(items.length ? '获得 ' + amount(gain) : reason, label,
      () => ctx.send('salvage', { uids: items.map(i => i.uid), confirmed: true }, {
        title: this.batch ? '批量回收装备' : '回收装备', confirm: '确认回收',
        lines: [...lines, warning, '回收后装备将永久销毁。', ...targets].filter(Boolean),
      }, () => { this.drawer = false; this.forgeUid = undefined; this.affix = 0; }), reason);
  }

  private modify(ctx: UIContext, p: Permanent, detail: HTMLElement, item: Item) {
    const reforge = this.forgeMode === 2;
    const next = item.rank + 1;
    const affixIndex = item.affixes[this.affix] ? this.affix : 0;
    const price = reforge ? (item.rarity === 'white' || item.rarity === 'green' ? undefined : REFORGE_COSTS[item.rarity])
      : ENHANCE_COSTS[next];
    const reason = item.locked ? '已锁定，请先解除锁定'
      : reforge && !p.meta.reforge ? '需先在星图解锁铁匠锁词条重铸'
      : reforge && (!price || item.affixes.length < 2) ? '仅限稀有及以上装备，至少需要 2 条随机词条'
      : !price ? '已强化至上限 +12' : gap(p.currency, price);
    const affixLines = item.affixes.map(a => statName(a.stat) + ' +' + metric(a.stat, a.value));
    if (reforge && price) {
      detail.append(el('h3', 'ds-tier-heading', '选择保留的随机词条'),
        selector('保留的随机词条', affixLines, affixLines[affixIndex], s => s, s => {
          this.affix = affixLines.indexOf(s);
          ctx.refresh();
        }));
    }
    const title = reforge ? '重铸未锁定词条' : price ? '强化至 +' + next : '强化';
    if (price) detail.append(el('p', '', '永久账户支付 ', amount(price)));
    if (reason) detail.append(el('p', 'ds-danger', reason));
    return action(price ? '费用 ' + amount(price) : reason, title, () => {
      if (!price || reason) return;
      const lines = [descriptor(item), ...balances(p.currency, price)];
      if (reforge) {
        lines.push('保留 ' + affixLines[affixIndex], '其余随机词条将按原品阶重新生成，可能与原先相同，无法撤销。');
        ctx.send('reforge', { uid: item.uid, index: affixIndex }, { title, lines, confirm: '确认重铸' });
      } else {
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
    const note = '每次获得 1 件指定部位的随机装备。每次独立抽取，无保底。';
    detail.append(el('h2', '', '秘法定向赌博'),
      segments(VISUAL_SLOTS.map(slotName), VISUAL_SLOTS.indexOf(slot), i => { this.gambleSlot = VISUAL_SLOTS[i]; ctx.refresh(); }),
      el('p', '', level), el('p', '', note), el('p', 'ds-muted', odds), el('p', '', '永久账户支付 ', amount(GAMBLE_COST)),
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
  svg.setAttribute('aria-label', '战场俯视图。中心为出生点，周围八根石柱可阻挡直射。');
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
    draw('path', { d: 'M-6 0l-9 5 12 0 8-5Z', fill: '#0c0a0f', opacity: .72, transform: `translate(${x} ${y})` });
    draw('path', { d: 'M-5 -16v16l5 3 5-3v-16l-5-3Z M-5 -16l5 3 5-3 M0 -13V3', stroke: 'currentColor', fill: '#241f25',
      transform: `translate(${x} ${y})` });
  }
  draw('path', { d: 'M260 113L267 125L260 132L253 125Z', fill: '#f0b95b', stroke: '#f4eee4' });
  return svg;
}

