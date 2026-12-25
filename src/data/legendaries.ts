import type { EquipVisualSlot, LegendaryDef } from '../types/game';

export const LEGENDARIES: readonly LegendaryDef[] = [
  {
    id: 'leg_stormfork', name: '分岔雷光', rarity: 'gold', slot: 'weapon',
    baseStats: { spellPower: 18, chainCount: 1 },
    description: '主弹合法终止时额外分岔两发次级弹，各追击一名未命中目标。次级弹与双重机制弹不能再分岔。',
    params: { extraShots: 2, damageRatio: 0.6, range: 5.5 },
  },
  {
    id: 'leg_mobius', name: '莫比乌斯法杖', rarity: 'rainbow', slot: 'weapon',
    baseStats: { spellPower: 22, triggerCdr: 0.15 },
    description: '主动链末端触发器可回指本链根段，含召唤。通过触发判定后在原点延迟回放，保留触发倍率与监听，不触发复刻。卸装或绑定失效取消待执行回放。',
    params: { delayTicks: 21, depthCost: 1, maxDepth: 4 },
  },
  {
    id: 'leg_fission', name: '亡语裂变甲', rarity: 'gold', slot: 'clothes',
    baseStats: { maxHp: 75, minionHp: 0.3 },
    description: '普通召唤物被杀或自爆时生成至多两只微灵，继承最终元素，无元素时用火。微灵不占编制，贴身自爆，超时消散，不可融合、触发弹幕或再次裂变。',
    params: { count: 2, maxSpirits: 6, damageRatio: 0.55, units: 2, lifetimeTicks: 360 },
  },
  {
    id: 'leg_foundry', name: '万灵熔炉', rarity: 'rainbow', slot: 'clothes',
    baseStats: { maxHp: 90, maxMinions: 2 },
    description: '四只至少两种模板的普通召唤物引导融合为星界巨像，保留独立攻击器、剩余冷却与寿命。失去任一参与者取消引导，卸装解散巨像。',
    params: { count: 4, minTemplates: 2, channelTicks: 60, maxColossi: 2, hpRatio: 1.25, capacity: 2 },
  },
  {
    id: 'leg_froststep', name: '霜影步履', rarity: 'gold', slot: 'shoes',
    baseStats: { moveSpeed: 0.5, cooldownReduction: 0.08 },
    description: '闪现成功后起点和终点各留下冰影，按闪现时的第一链核心与紧随修饰符快照复刻。超限替换最早冰影，卸装消散。',
    params: { durationTicks: 240, replayTicks: [72, 144, 216], damageRatio: 0.65, maxShadows: 4 },
  },
  {
    id: 'leg_veil', name: '虚界行靴', rarity: 'rainbow', slot: 'shoes',
    baseStats: { moveSpeed: 0.6, maxHp: 65 },
    description: '闪现无敌期间首次挡下敌对伤害时按生命上限获得护盾，同名取较大值并刷新。环境与自伤无效，不计实损。',
    params: { windowTicks: 18, shieldRatio: 0.18, durationTicks: 180, cooldownTicks: 360 },
  },
  {
    id: 'leg_crown', name: '共生王冠', rarity: 'gold', slot: 'amulet',
    baseStats: { minionDamage: 0.25, maxMinions: 1 },
    description: '第一链主动核心成功施放时，在场骷髅和巨像各从自身位置复刻该核心与紧随修饰符一次。全军共享冷却，无复制者不耗冷却。',
    params: { damageRatio: 0.45, cooldownTicks: 48 },
  },
  {
    id: 'leg_triune', name: '三相天灾', rarity: 'rainbow', slot: 'amulet',
    baseStats: { spellPower: 14, elementalMastery: 45 },
    description: '各目标独立记录通过附着锁的两种元素，第三种独占触发三元天灾，清空历史与旧附着。卸下清除历史。',
    params: { historyTicks: 180, maxHistory: 2, combinations: 4 },
  },
  {
    id: 'leg_fracture', name: '万象裂冰', rarity: 'gold', slot: 'ring',
    baseStats: { critChance: 0.08, critDamage: 0.25 },
    description: '玩家阵营剧变伤害逐包逐目标按玩家完整暴率与暴伤判定，可发所属段暴击事件。过载余震除外。',
    params: { critChanceInheritance: 1, critDamageInheritance: 1 },
  },
  {
    id: 'leg_eclipse', name: '蚀月之环', rarity: 'rainbow', slot: 'ring',
    baseStats: { spellPower: 12, critDamage: 0.35 },
    description: '本人每第三次成功自动释放主动核心，整段直伤忽略护甲，仍计抗性。跨链共享，落空也计数，卸装冻结计数，局末归零。',
    params: { period: 3, armorMultiplier: 1 },
  },
] as const;

export function legendaryFor(slot: EquipVisualSlot, rarity: 'gold' | 'rainbow'): LegendaryDef {
  const matches = LEGENDARIES.filter(entry => entry.slot === slot && entry.rarity === rarity);
  if (matches.length !== 1) throw new Error('该部位的特殊装备规则缺失或冲突');
  return matches[0];
}
