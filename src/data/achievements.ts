import type { AchievementDef } from '../types/game';

function entry(id: number, name: string, metric: AchievementDef['metric'], threshold: number,
  embers: number, crystals = 0): AchievementDef {
  return { id, name, metric, threshold, reward: { embers, crystals } };
}
export const ACHIEVEMENTS: readonly AchievementDef[] = [
  entry(1,'首次成功撤离','extractions',1,40),
  entry(2,'累计击杀 1000 名敌人','kills',1000,60),
  entry(3,'单局引发 100 次元素反应','reactions',100,80),
  entry(4,'单局引发 300 次元素反应','reactions',300,150,2),
  entry(5,'单次融化、蒸发或三相天灾伤害达 5000','peakAmplified',5000,120),
  entry(6,'单次反应伤害达 30000','peakReaction',30000,250,4),
  entry(7,'同时有 15 只仆从存活','peakMinions',15,120),
  entry(8,'单局融合出 1 尊星界巨像','fusions',1,200,3),
  entry(9,'单局融合出 2 尊星界巨像','fusions',2,350,6),
  entry(10,'单局击败四王','bosses',4,250,4),
  entry(11,'累计回收 100 件装备','salvaged',100,100),
  entry(12,'首次获得传奇','gold',1,100),
  entry(13,'首次获得神话','rainbow',1,250,3),
  entry(14,'折磨 III 撤离成功','torment',3,200,4),
  entry(15,'折磨 VI 撤离成功','torment',6,500,10),
  entry(16,'折磨 IV 及以上，四处战场各撤离一次','arenas',4,400,8),
];
