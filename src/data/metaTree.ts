import type { Cost, MetaNodeDef, MetaNodeId } from '../types/game';

function node(id: MetaNodeId, name: string, tier: MetaNodeDef['tier'], costs: (number | [number, number])[],
  bonus: MetaNodeDef['bonus']): MetaNodeDef {
  return { id, name, tier, bonus, costs: costs.map(c => typeof c === 'number'
    ? { embers: c, crystals: 0 } : { embers: c[0], crystals: c[1] }) };
}
export const META_TREE: readonly MetaNodeDef[] = [
  node('bag','战利品行囊','beginner',[80,140,240,400,650,1000],{ bagCapacity: 3 }),
  node('magicFind','装备寻获率','beginner',[100,180,300,500,800,1250],{ magicFind: 0.1 }),
  node('xp','升级经验加成','beginner',[90,160,280,460,720],{ xpGain: 0.08 }),
  node('magnet','磁吸拾取半径','beginner',[70,130,220,360,580,900],{ pickupRadius: 0.5 }),
  node('extraction','撤离阵列加速','beginner',[120,240,450,800],{ extractionTicks: -24 }),
  node('reroll','命运重随','beginner',[100,220,420,750],{ rerolls: 1 }),
  node('blessing','圣所庇佑','beginner',[90,180,340,600,1000],{ maxHp: 15, spellPower: 3 }),
  node('duo','双重机制研习','forbidden',[[600,6]],{ duo: 1 }),
  node('fourth','命运第四页','forbidden',[[900,10]],{ choices: 1 }),
  node('ban','禁忌禁用','forbidden',[[250,3],[500,6],[900,12]],{ bans: 1 }),
  node('links','法阵扩容','forbidden',[[650,8],[1500,20]],{ firstCapacity: 4, secondChainCount: 5 }),
  node('soul','魂契携行扩容','forbidden',[[800,10],[1800,25]],{ souls: 1, maxItems: 2 }),
  node('reforge','铁匠锁词条重铸','forbidden',[[700,12]],{ lockedAffixes: 1 }),
  node('starter','开局自选模块带入','forbidden',[[500,5],[1200,18]],{ starterModules: 1 }),
  node('paragonHp','巅峰生命','paragon',[],{ maxHp: 8 }),
  node('paragonPower','巅峰法强','paragon',[],{ spellPower: 2 }),
  node('paragonMastery','巅峰精通','paragon',[],{ elementalMastery: 5 }),
  node('paragonMinion','巅峰仆从','paragon',[],{ minionDamage: 0.02 }),
];
export const META_NODES = Object.fromEntries(META_TREE.map(n => [n.id,n])) as Readonly<Record<MetaNodeId,MetaNodeDef>>;
export function nodeCost(id: MetaNodeId, current: number): Cost | undefined {
  if (!Object.hasOwn(META_NODES,id) || !Number.isSafeInteger(current) || current < 0) return;
  const def = META_NODES[id];
  if (def.tier !== 'paragon') return def.costs[current];
  const embers = 50 + 25 * current;
  return Number.isSafeInteger(embers) ? { embers, crystals: 0 } : undefined;
}
