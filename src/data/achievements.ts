import type { AchievementDef } from '../types/game';

function entry(id: number, name: string, metric: AchievementDef['metric'], threshold: number,
  embers: number, crystals = 0): AchievementDef {
  return { id, name, metric, threshold, reward: { embers, crystals } };
}
export const ACHIEVEMENTS: readonly AchievementDef[] = [
  entry(1,'首次成功撤离','extractions',1,40),
  entry(2,'累计击杀 1000 名敌人','kills',1000,60),
  entry(3,'单局创建 100 次反应','reactions',100,80),
  entry(4,'单局创建 300 次反应','reactions',300,150,2),
  entry(5,'单次融化、蒸发或三元伤害达到 5000','peakAmplified',5000,120),
  entry(6,'单次反应伤害达到 30000','peakReaction',30000,250,4),
  entry(7,'同时存活 15 只战斗仆从','peakMinions',15,120),
  entry(8,'单局完成 1 次融合','fusions',1,200,3),
  entry(9,'单局完成 2 次融合','fusions',2,350,6),
  entry(10,'单局击败四种首领','bosses',4,250,4),
  entry(11,'累计回收 100 件装备','salvaged',100,100),
  entry(12,'首次获得传奇','gold',1,100),
  entry(13,'首次获得神话','rainbow',1,250,3),
  entry(14,'折磨三成功撤离','torment',3,200,4),
  entry(15,'折磨六成功撤离','torment',6,500,10),
  entry(16,'四张图各在折磨四及以上成功撤离一次','arenas',4,400,8),
];
