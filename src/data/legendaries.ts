import type { EquipVisualSlot, LegendaryDef } from '../types/game';

export const LEGENDARIES: readonly LegendaryDef[] = [
  {
    id: 'leg_stormfork', name: '分岔雷光', rarity: 'gold', slot: 'weapon',
    baseStats: { spellPower: 18, chainCount: 1 },
    description: '主弹在终点额外分出至多两枚次级弹，分别射向未击中的敌人。次级弹和双重机制的飞弹不再分岔。',
    params: { extraShots: 2, damageRatio: 0.6, range: 5.5 },
  },
  {
    id: 'leg_mobius', name: '莫比乌斯法杖', rarity: 'rainbow', slot: 'weapon',
    baseStats: { spellPower: 22, triggerCdr: 0.15 },
    description: '主动链末尾的触发器可在触发处重施首个法术，含召唤。延迟 0.35 秒，保留倍率和后续连携，不会触发共生王冠等连带施放。卸下法杖或拆散连携即取消。',
    params: { delayTicks: 21, depthCost: 1, maxDepth: 4 },
  },
  {
    id: 'leg_fission', name: '亡语裂变甲', rarity: 'gold', slot: 'clothes',
    baseStats: { maxHp: 75, minionHp: 0.3 },
    description: '普通仆从阵亡或自爆时化作至多两只微灵，沿用原元素，无元素则用火。微灵不占军团名额，贴身自爆，到期消散，不能融合、裂变或引发爆裂弹幕。',
    params: { count: 2, maxSpirits: 6, damageRatio: 0.55, units: 2, lifetimeTicks: 360 },
  },
  {
    id: 'leg_foundry', name: '万灵熔炉', rarity: 'rainbow', slot: 'clothes',
    baseStats: { maxHp: 90, maxMinions: 2 },
    description: '四只普通仆从中至少有两种，即可融合为星界巨像，各自保留攻击、冷却和寿命。中途少一只便会中断融合。卸甲后巨像消散。',
    params: { count: 4, minTemplates: 2, channelTicks: 60, maxColossi: 2, hpRatio: 1.25, capacity: 2 },
  },
  {
    id: 'leg_froststep', name: '霜影步履', rarity: 'gold', slot: 'shoes',
    baseStats: { moveSpeed: 0.5, cooldownReduction: 0.08 },
    description: '闪现两端各留一道冰影，施放余烬火球，沿用闪现时第一链的修饰。最多 4 道，先替换最早的。脱下后消散。',
    params: { durationTicks: 240, replayTicks: [72, 144, 216], damageRatio: 0.65, maxShadows: 4 },
  },
  {
    id: 'leg_veil', name: '虚界行靴', rarity: 'rainbow', slot: 'shoes',
    baseStats: { moveSpeed: 0.6, maxHp: 65 },
    description: '闪现无敌时首次挡下敌人的攻击，获得生命上限 18% 的护盾，持续 3 秒。护盾取较高值并刷新，冷却 6 秒。',
    params: { windowTicks: 18, shieldRatio: 0.18, durationTicks: 180, cooldownTicks: 360 },
  },
  {
    id: 'leg_crown', name: '共生王冠', rarity: 'gold', slot: 'amulet',
    baseStats: { minionDamage: 0.25, maxMinions: 1 },
    description: '第一链自动施放余烬火球时，骷髅法师和星界巨像各施放一次，沿用修饰，伤害为 45%。全军共用冷却，无人响应则不进入冷却。',
    params: { damageRatio: 0.45, cooldownTicks: 48 },
  },
  {
    id: 'leg_triune', name: '三相天灾', rarity: 'rainbow', slot: 'amulet',
    baseStats: { spellPower: 14, elementalMastery: 45 },
    description: '你或仆从在 3 秒内给同一敌人附上三种元素，第三种只引发三相天灾，清除旧附着和记录。卸下后清空记录。',
    params: { historyTicks: 180, maxHistory: 2, combinations: 4 },
  },
  {
    id: 'leg_fracture', name: '万象裂冰', rarity: 'gold', slot: 'ring',
    baseStats: { critChance: 0.08, critDamage: 0.25 },
    description: '己方剧变伤害可暴击，沿用你的暴击率和暴击伤害。每个目标单独判定，可触发暴击连携。过载余震除外。',
    params: { critChanceInheritance: 1, critDamageInheritance: 1 },
  },
  {
    id: 'leg_eclipse', name: '蚀月之环', rarity: 'rainbow', slot: 'ring',
    baseStats: { spellPower: 12, critDamage: 0.35 },
    description: '你每自动施放三次核心法术，第三次直伤无视护甲，仍受抗性影响。各链合计，落空也算。卸下保留进度，本局结束清零。',
    params: { period: 3, armorMultiplier: 1 },
  },
] as const;

export function legendaryFor(slot: EquipVisualSlot, rarity: 'gold' | 'rainbow'): LegendaryDef {
  const matches = LEGENDARIES.filter(entry => entry.slot === slot && entry.rarity === rarity);
  if (matches.length !== 1) throw new Error('该部位的特殊装备规则缺失或冲突');
  return matches[0];
}
