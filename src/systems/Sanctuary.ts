import type {
  Currency, Equipment, EquipmentItem, EquipSlot, EquipVisualSlot, MetaNodeId, PermanentState, PetId,
  RaidProgress, RuleOverrides, SaveDataV2, TutorialState, SpellLink, ModuleInstance,
} from '../types/game';
import { PET_DEFS } from '../data/pets';
import { META_NODES, nodeCost } from '../data/metaTree';
import { ACHIEVEMENTS } from '../data/achievements';
import { MODULE_BY_ID } from '../data/mageModules';
import { ENHANCE_COSTS, REFORGE_COSTS, GAMBLE_COST, EQUIP_SLOTS, VISUAL_SLOTS,
  slotFor, isSpecial, getSalvageYield } from '../data/items';
import { gambleItem, reforgeItem } from './LootSystem';
import { compileLinks, detachMobius, FIXED_STARTER, isLegacyStarterLayout, isModuleInstance, STARTER_LOCK_REASON } from './RuleCompiler';
import { newTutorial } from './Defaults';

export const STASH_CAPACITY = 120;
function isScalarId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
export function ensure(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new RangeError(reason);
}
export function adjust(wallet: Currency, delta: Partial<Currency>, sign: 1 | -1 = 1) {
  for (const key of Object.keys(wallet) as (keyof Currency)[]) {
    const amount = delta[key] ?? 0;
    const next = wallet[key] + amount * sign;
    ensure(Number.isSafeInteger(amount) && amount >= 0 && Number.isSafeInteger(next) && next >= 0, '余额不足或已超上限');
    wallet[key] = next;
  }
}

export function checkEquipment(loadout: Equipment, items: readonly EquipmentItem[], soul?: number) {
  const selected: EquipmentItem[] = [];
  const rules: RuleOverrides = {};
  let cost = 0;
  for (const [key, uid] of Object.entries(loadout)) {
    const slot = key as EquipSlot;
    const item = items.find(i => i.uid === uid);
    ensure(EQUIP_SLOTS.includes(slot) && item && item.slot === slotFor(slot) && !selected.includes(item), '请重新选择装备和对应部位');
    if (soul !== undefined) ensure(isSpecial(item.rarity), '仅传奇与神话可以携入');
    if (item.legendaryId) {
      ensure(!rules[item.legendaryId], '同名传奇或神话只能装备一件');
      rules[item.legendaryId] = true;
    }
    selected.push(item);
    cost += item.rarity === 'rainbow' ? 3 : 2;
  }
  if (soul !== undefined) ensure(Number.isInteger(soul) && soul >= 0 && soul <= 2 &&
    selected.length <= (soul ? 2 : 1) && cost <= 3 + soul, '携入件数或魂点超出上限');
  return { selected, rules, cost };
}

function restoreFixedStarter(p: PermanentState, modules: ModuleInstance[], rules: RuleOverrides) {
  ensure(isLegacyStarterLayout(p.starter, rules), '旧档起手法阵无效，无法恢复固定的余烬火球');
  // Older editors identified the free pick by UID, falling back to the first slotted module.
  const primary = modules.find(m => m.uid === FIXED_STARTER.uid) ?? modules[0];
  const links = p.starter.map(c => ({ capacity: c.capacity, slots: c.slots.slice() }));
  const pool = p.starterPool.filter(m => m.uid !== primary.uid);
  let home = links.findIndex(c => c.slots.some(m => m.uid === primary.uid));
  // At most three starting modules on at least four chains leave a free chain for a pooled root.
  if (home < 0) home = links.findIndex(c => !c.slots.length);
  ensure(home >= 0, STARTER_LOCK_REASON);
  const slots = links[home].slots;
  if (slots[0]?.uid !== primary.uid) {
    pool.push(...slots.splice(0).filter(m => m.uid !== primary.uid));
  }
  slots[0] = { ...FIXED_STARTER };
  [links[0], links[home]] = [links[home], links[0]];
  // A summon-only trigger can lose its binding when its free summon becomes the fireball.
  if (!compileLinks(links, rules).ok) pool.push(...slots.splice(1));
  ensure(compileLinks(links, rules, { lockedRootUid: FIXED_STARTER.uid }).ok
    && links.flatMap(c => c.slots).length + pool.length === modules.length, STARTER_LOCK_REASON);
  p.starter = links;
  p.starterPool = pool;
}

/** Only the decoder may opt into repair on a freshly parsed save. */
export function checkStarter(p: PermanentState, savedItems: readonly EquipmentItem[] = p.stash, allowLegacyRepair = false) {
  const { rules } = checkEquipment(p.loadout, savedItems, p.meta.soul ?? 0);
  const size = p.meta.links ?? 0;
  ensure(Array.isArray(p.starter) && p.starter.length === (size === 2 ? 5 : 4)
    && p.starter.every(c => c.capacity === (size ? 4 : 3) && Array.isArray(c.slots))
    && Array.isArray(p.starterPool), '法阵格数不符，请重新编排');
  const modules = [...p.starter.flatMap(c => c.slots), ...p.starterPool];
  ensure(modules.length >= 1 && modules.length <= 1 + (p.meta.starter ?? 0)
    && modules.every(m => isModuleInstance(m) && MODULE_BY_ID[m.id].kind !== 'modifier')
    && new Set(modules.map(m => m.uid)).size === modules.length, '请检查起手模块和自选名额');
  const first = p.starter[0].slots[0];
  if (first?.uid !== FIXED_STARTER.uid || first.id !== FIXED_STARTER.id) {
    ensure(allowLegacyRepair === true, STARTER_LOCK_REASON);
    restoreFixedStarter(p, modules, rules);
  } else {
    ensure(compileLinks(p.starter, rules, { lockedRootUid: FIXED_STARTER.uid }).ok, '请重新编排起手法阵');
  }
  return rules;
}

export function recordAchievements(p: PermanentState, gained: EquipmentItem[], run?: RaidProgress, torment?: number) {
  const a = p.achievements;
  const metrics = {
    extractions: a.extracted.length, kills: a.kills, salvaged: a.salvaged,
    reactions: run?.reactions ?? 0, peakAmplified: run?.peakAmplified ?? 0, peakReaction: run?.peakReaction ?? 0,
    peakMinions: run?.peakMinions ?? 0, fusions: run?.fusions ?? 0,
    bosses: [1,2,3,4].filter(kind => run?.allBossesDefeated.includes(kind)).length,
    gold: Number(gained.some(i => i.rarity === 'gold')), rainbow: Number(gained.some(i => i.rarity === 'rainbow')),
    torment: torment ?? 0, arenas: new Set(a.extracted.filter(e => e.torment >= 4).map(e => e.arena)).size,
  };
  for (const d of ACHIEVEMENTS) {
    if ((d.metric === 'torment' ? metrics.torment === d.threshold : metrics[d.metric] >= d.threshold)
      && !a.earned.includes(d.id)) a.earned.push(d.id);
  }
}

export type SanctuaryAction =
  | { kind: 'buyNode'; id: MetaNodeId }
  | { kind: 'pet' | 'unlockPet'; id: PetId }
  | { kind: 'claim'; id: string }
  | { kind: 'claimPending' | 'enhance'; uid: string }
  | { kind: 'equip'; uid: string; slot: EquipSlot }
  | { kind: 'unequip'; slot: EquipSlot }
  | { kind: 'editLinks'; links: SpellLink[]; pool: ModuleInstance[] }
  | { kind: 'lock'; uid: string; locked: boolean }
  | { kind: 'reforge'; uid: string; index: number }
  | { kind: 'gamble'; uid: string; slot: EquipVisualSlot }
  | { kind: 'salvage'; uids: string[]; confirmed?: boolean };

/** Catalog projections use numeric achievement ordinals. Only that primitive
 * representation may be translated at the command/storage boundary. */
export type SanctuaryRequest = SanctuaryAction | { kind: 'claim'; id: number };
export function sanctuaryCommand(request: SanctuaryRequest): SanctuaryAction {
  if (request.kind !== 'claim') return request;
  const { id } = request;
  if (typeof id === 'number') {
    ensure(Number.isSafeInteger(id), '请重新选择要领取的奖励');
    return { kind:'claim',id:String(id) };
  }
  return { kind:'claim',id };
}

export function sanctuaryAction(save: SaveDataV2, action: SanctuaryAction, rng?: () => number): SaveDataV2 {
  ensure(!save.activeRaid, '返回圣所后才能操作');
  const next = structuredClone(save);
  const p = next.permanent;
  const a = p.achievements;
  const pay = (price: Partial<Currency>) => adjust(p.currency, price, -1);
  function owned(uid: string) {
    ensure(isScalarId(uid), '物品不在仓库');
    const item = p.stash.find(i => i.uid === uid);
    ensure(item, '物品不在仓库');
    return item;
  }
  switch (action.kind) {
    case 'buyNode': {
      const id = action.id;
      ensure(isScalarId(id) && Object.hasOwn(META_NODES, id), '此节点已满级或暂不可升级');
      const level = p.meta[id] ?? 0;
      const price = nodeCost(id, level);
      ensure(price, '此节点已满级或暂不可升级');
      const tier = META_NODES[id].tier;
      ensure(tier !== 'forbidden' || p.highestTorment >= 3, '请先解锁折磨 III');
      ensure(tier !== 'paragon' || a.extracted.some(e => e.torment === 6), '请先在折磨 VI 成功撤离');
      pay(price);
      p.meta[id] = level + 1;
      if (id === 'links') {
        if (!level) p.starter.forEach(c => { c.capacity = 4; });
        else p.starter.push({ capacity: 4, slots: [] });
      }
      break;
    }
    case 'unlockPet':
      ensure(isScalarId(action.id) && Object.hasOwn(PET_DEFS,action.id) && !p.unlockedPets.includes(action.id), '这只宠物已解锁或暂不可选');
      pay(PET_DEFS[action.id].cost);
      p.unlockedPets.push(action.id);
      break;
    case 'pet':
      ensure(isScalarId(action.id) && p.unlockedPets.includes(action.id), '宠物尚未解锁');
      p.selectedPetId = action.id;
      break;
    case 'claim': {
      ensure(isScalarId(action.id), '请重新选择要领取的奖励');
      const d = ACHIEVEMENTS.find(c => String(c.id) === action.id);
      ensure(d && a.earned.includes(d.id) && !a.claimed.includes(d.id), '纪事尚未达成或奖励已领取');
      adjust(p.currency,d.reward);
      a.claimed.push(d.id);
      break;
    }
    case 'claimPending': {
      ensure(isScalarId(action.uid), '物品已不在待领列表或仓库已满');
      const index = p.pending.findIndex(i => i.uid === action.uid);
      ensure(index >= 0 && p.stash.length < STASH_CAPACITY, '物品已不在待领列表或仓库已满');
      p.stash.push(...p.pending.splice(index,1));
      break;
    }
    case 'equip':
      ensure(isScalarId(action.slot) && EQUIP_SLOTS.includes(action.slot), '请重新选择装备和对应部位');
      owned(action.uid);
      p.loadout[action.slot] = action.uid;
      break;
    case 'unequip':
      ensure(isScalarId(action.slot) && EQUIP_SLOTS.includes(action.slot) && Object.hasOwn(p.loadout,action.slot), '此处尚未穿戴装备');
      delete p.loadout[action.slot];
      break;
    case 'editLinks':
      p.starter = structuredClone(action.links);
      p.starterPool = structuredClone(action.pool);
      break;
    case 'lock':
      ensure(typeof action.locked === 'boolean', '无法更改装备锁定状态');
      owned(action.uid).locked = action.locked;
      break;
    case 'enhance': {
      const item = owned(action.uid);
      ensure(!item.locked && item.rank < 12, '装备已锁定或强化已满级');
      pay(ENHANCE_COSTS[item.rank + 1]);
      item.rank++;
      break;
    }
    case 'reforge': {
      const item = owned(action.uid);
      ensure(p.meta.reforge && !item.locked && item.rarity !== 'white' && item.rarity !== 'green'
        && item.affixes.length >= 2 && Number.isInteger(action.index) && action.index >= 0
        && action.index < item.affixes.length && rng, '重铸时无法保留此词条');
      pay(REFORGE_COSTS[item.rarity]);
      p.stash[p.stash.indexOf(item)] = reforgeItem(item,action.index,rng);
      break;
    }
    case 'gamble': {
      ensure(p.stash.length < STASH_CAPACITY && isScalarId(action.slot) && VISUAL_SLOTS.includes(action.slot) && isScalarId(action.uid)
        && ![...p.stash,...p.pending].some(i => i.uid === action.uid) && rng, '请检查所选部位和仓库空位');
      pay(GAMBLE_COST);
      const item = gambleItem(action.slot,p.highestTorment,action.uid,rng);
      p.stash.push(item);
      recordAchievements(p,[item]);
      break;
    }
    case 'salvage': {
      const { uids } = action;
      ensure(Array.isArray(uids) && uids.length > 0 && uids.every(isScalarId) && new Set(uids).size === uids.length, '请重新选择要回收的装备');
      for (const uid of uids) {
        const item = owned(uid);
        ensure(!item.locked && !Object.values(p.loadout).includes(uid), '已穿戴或锁定的装备无法回收');
        ensure(!isSpecial(item.rarity) || (uids.length === 1 && action.confirmed === true), '传奇和神话须逐件确认回收');
        const { shardFifths, ...reward } = getSalvageYield(item);
        p.shardFifths += shardFifths;
        adjust(p.currency,{ ...reward, shards: reward.shards + Math.floor(p.shardFifths / 5) });
        p.shardFifths %= 5;
        p.stash.splice(p.stash.indexOf(item),1);
        a.salvaged++;
      }
      recordAchievements(p,[]);
      break;
    }
    default: throw new RangeError('圣所指令无效');
  }
  if (action.kind === 'equip' || action.kind === 'unequip') {
    const previous = checkStarter(save.permanent);
    if (previous.leg_mobius && !checkEquipment(p.loadout,p.stash,p.meta.soul ?? 0).rules.leg_mobius) {
      const { links, returned } = detachMobius(p.starter);
      p.starter = links;
      p.starterPool.push(...returned);
    }
  }
  checkStarter(p);
  return next;
}

export function advanceTutorial(state: TutorialState, action: 'skip' | 'replay' | number): TutorialState {
  if (action === 'replay') return newTutorial();
  if (!state.active) return state;
  if (action === 'skip') return { ...state, active: false, skipped: true };
  if (action !== state.step) return state;
  const done = action === 5;
  return { ...state, active: !done, completed: done, stepsDone: [...state.stepsDone, action],
    step: (done ? 5 : action + 1) as TutorialState['step'] };
}
