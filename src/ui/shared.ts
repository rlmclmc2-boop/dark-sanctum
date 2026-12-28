import { AFFIX_POOL, LEGENDARIES, MODULE_BY_ID } from '../data';
import type {
  CommandKind, DeepReadonly, Element, EquipmentItem, EquipSlot, EquipVisualSlot, HudSnapshot, ModuleId,
  Rarity, SaveDataV2, StatKey, V2AssetManifest, VolatileRaid, WorldSnapshot,
} from '../types/game';
import type { SpellEditor } from './SpellEditor';
import { icon } from './icons';
export { icon };

export interface Confirmation {
  title: string;
  lines: string[];
  confirm: string;
}

export interface UIContext {
  hud: HudSnapshot;
  save: DeepReadonly<SaveDataV2> | null;
  run: DeepReadonly<VolatileRaid> | null;
  world?: WorldSnapshot | null;
  spells: SpellEditor;
  refresh(): void;
  resume(): void;
  settings(): void;
  send(kind: CommandKind, payload?: Record<string, unknown>, confirmation?: Confirmation, onAccepted?: () => void): void;
}

type Child = Node | number | string | null | undefined | false;
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', ...children: Child[]) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  for (const child of children) {
    if (child !== undefined && child !== null && child !== false) node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

export function button(label: string, action: () => void, cls = '', reason = '') {
  const node = el('button', cls, label);
  node.type = 'button';
  if (reason) {
    node.setAttribute('aria-disabled', 'true');
    node.setAttribute('aria-description', reason);
    node.prepend(icon('lock'));
  }
  node.addEventListener('click', e => {
    if (node.isConnected && !node.closest('[inert]') && node.getAttribute('aria-disabled') !== 'true' && e.detail <= 1) action();
  });
  return node;
}

export function segments(labels: readonly string[], active: number, select: (index: number) => void) {
  const bar = el('div', 'ds-segments');
  bar.setAttribute('role', 'group');
  labels.forEach((label, index) => {
    const choice = button(label, () => select(index));
    choice.setAttribute('aria-pressed', String(index === active));
    bar.append(choice);
  });
  return bar;
}

const slots = { weapon: '武器', clothes: '护甲', shoes: '战靴', amulet: '护符', ring: '戒指', ring1: '戒一', ring2: '戒二' };
const rarity = { white: '普通', green: '精良', blue: '稀有', gold: '传奇', rainbow: '神话' };
const stats: Record<StatKey, string> = {
  maxHp: '生命上限', spellPower: '法强', armor: '护甲', moveSpeed: '移动速度', castSpeed: '施法速度',
  critChance: '暴击率', critDamage: '暴击伤害', cooldownReduction: '冷却缩减', lifesteal: '生命汲取',
  areaBonus: '范围加成', projectileCount: '弹体数', chainCount: '连锁次数', pierceCount: '穿透次数',
  splitCount: '分裂数', maxMinions: '军团上限', minionDamage: '仆从伤害', minionHp: '仆从生命',
  elementalMastery: '元素精通', triggerChance: '触发概率', triggerCdr: '触发冷却缩减',
};
export const slotName = (slot: EquipSlot | EquipVisualSlot) => slots[slot];
export const rarityName = (r: Rarity) => rarity[r];
export function formatStat(key: StatKey, value: number) {
  const ratio = AFFIX_POOL.some(affix => affix.stat === key && affix.kind === 'ratio');
  return ratio ? Number((value * 100).toFixed(1)) + '%' : String(Math.round(value));
}
export const statName = (key: StatKey) => stats[key];
export function itemName(item: DeepReadonly<EquipmentItem>) {
  return LEGENDARIES.find(l => l.id === item.legendaryId)?.name ?? rarityName(item.rarity) + slotName(item.slot);
}

export function itemFlags(item: DeepReadonly<EquipmentItem>) {
  const flags = el('span', 'ds-flags');
  if (item.locked) flags.append(el('span', '', icon('lock'), '已锁定'));
  if (item.rarity === 'gold' || item.rarity === 'rainbow') flags.append(el('span', '', icon('soul'), '已魂绑'));
  if (item.unextracted) flags.append(el('span', 'ds-warning', icon('door'), '未撤出 回收一成'));
  return flags;
}

export function moduleIcon(id: ModuleId) {
  const def = MODULE_BY_ID[id];
  const element = 'damageType' in def ? def.damageType : def.kind === 'modifier' ? def.convert : null;
  const glyph = icon(id);
  if (element) glyph.style.color = `var(--ds-el-${element}, var(--ds-accent-bronze))`;
  return glyph;
}

export type BadgeElement = Element | 'frozen';
const elementLabels: Record<BadgeElement, string> = {
  fire: '火', water: '水', ice: '冰', lightning: '雷', frozen: '冻',
};
// UI-22: an element mark is an inline colored glyph plus its plain-text name, never a filled chip.
export function elementBadge(element: BadgeElement | null | undefined): HTMLSpanElement | null {
  if (!element) return null;
  const glyph = icon('el_' + element);
  glyph.classList.add('ds-el-icon');
  const badge = el('span', 'ds-el-badge', glyph, elementLabels[element]);
  badge.dataset.element = element;
  return badge;
}

const resources = ['embers', 'crystals', 'shards', 'gold'] as const;
const labels = ['余烬', '结晶', '碎片', '金币'];
export function header(tabs: readonly string[], active: number, select: (index: number) => void, ctx: UIContext) {
  const nav = el('nav', 'ds-nav');
  nav.setAttribute('aria-label', '圣所');
  tabs.forEach((title, i) => {
    const tab = button(title, () => select(i));
    tab.dataset.key = 'tab-' + i;
    if (i === active) tab.setAttribute('aria-current', 'page');
    nav.append(tab);
  });
  const currency = ctx.save?.permanent.currency ?? ctx.hud.currency;
  const wallet = el('div', 'ds-wallet');
  resources.forEach((key, i) => {
    const value = currency[key];
    const amount = el('span', '', icon(key === 'gold' ? 'coin' : key), el('span', 'ds-unit', labels[i]), el('b', '', value));
    const tooltip = el('span', 'ds-wallet-tooltip', labels[i], ' ', value);
    const toggle = button('', () => {
      const open = amount.dataset.open !== 'true';
      for (const chip of wallet.children) (chip as HTMLElement).dataset.open = 'false';
      amount.dataset.open = String(open);
    }, 'ds-wallet-toggle');
    toggle.setAttribute('aria-label', labels[i] + ' ' + value);
    toggle.title = labels[i] + ' ' + value;
    amount.append(toggle, tooltip);
    wallet.append(amount);
  });
  const settings = button('', ctx.settings, 'ds-settings-button');
  settings.setAttribute('aria-label', '设置');
  settings.dataset.key = 'settings';
  settings.append(icon('settings'));
  return el('header', 'ds-header', el('h1', '', icon('sanctum'), '暗黑圣所'), nav, wallet, settings);
}

// Only the active release is addressable. A failed fetch can be retried without reloading the session.
let images: Promise<Map<string, string>> | undefined;
function imageIndex() {
  return images ??= fetch('./assets/runtime/manifest.json').then(async response => {
    if (!response.ok) throw new Error('无法读取图像清单');
    const { assets, release } = await response.json() as V2AssetManifest;
    const map = new Map<string, string>();
    for (const { assetId, runtimePath, role } of assets) {
      if (['icon', 'portrait', 'equipment'].includes(role) && /^[a-f0-9]{20}$/.test(release)
        && runtimePath.startsWith(`assets/runtime/versions/${release}/`)
        && !runtimePath.includes('..') && /^[\w/@.-]+\.(png|svg)$/.test(runtimePath)) map.set(assetId, './' + runtimePath);
    }
    return map;
  }).catch(error => { images = undefined; throw error; });
}

export function assetImage(id: string, alt: string) {
  const img = el('img', 'ds-asset');
  img.alt = alt;
  img.draggable = false;
  img.decoding = 'async';
  if (id.startsWith('equip_')) img.loading = 'lazy';
  const fail = () => {
    if (!img.isConnected) return;
    const panel = img.closest('.ds-column, [role="dialog"]') ?? img.parentElement;
    if (!panel || panel.querySelector('.ds-image-retry')) return;
    panel.prepend(button('图像加载失败，重试', () => {
      images = undefined;
      panel.querySelector('.ds-image-retry')?.remove();
      panel.querySelectorAll<HTMLImageElement>('img.ds-asset').forEach(node => {
        if (!node.naturalWidth && node.dataset.asset) node.replaceWith(assetImage(node.dataset.asset, node.alt));
      });
    }, 'ds-image-retry'));
  };
  img.dataset.asset = id;
  img.onerror = fail;
  void imageIndex().then(map => {
    const url = map.get(id);
    if (url) img.src = url;
    else fail();
  }, fail);
  return img;
}

export function heroPortrait() {
  return el('figure', 'ds-portrait', el('div', 'ds-tracery'), assetImage('portrait-hero-4', '冰火法师'));
}
