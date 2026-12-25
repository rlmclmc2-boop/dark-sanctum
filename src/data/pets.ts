import type { Cost, PetId } from '../types/game';

export interface PetDef {
  id: PetId;
  name: string;
  assetId: PetId;
  cost: Cost;
  moveSpeed: number;
  searchRadius: number;
  contactRadius: number;
  pickupRadiusBonus: number;
  xpGain: number;
  magicFind: number;
  bagBonus: number;
  collectCommon: boolean;
  secureSlots: number;
  escortSlots: number;
  escortTicks: number;
}
function pet(id: PetId, name: string, embers: number, crystals: number, bonus: Partial<PetDef>): PetDef {
  return { id, name, assetId: id, cost: { embers, crystals }, moveSpeed: 7.5, searchRadius: 9, contactRadius: 0.5,
    pickupRadiusBonus: 0, xpGain: 0, magicFind: 0, bagBonus: 0, collectCommon: false,
    secureSlots: 0, escortSlots: 0, escortTicks: 0, ...bonus };
}
export const PET_DEFS: Readonly<Record<PetId, Readonly<PetDef>>> = {
  'pet-0': pet('pet-0', '烈阳小狮', 250, 0, { searchRadius: 16, moveSpeed: 10.5, collectCommon: true }),
  'pet-1': pet('pet-1', '暗影黑猫', 400, 0, { magicFind: 0.15 }),
  'pet-2': pet('pet-2', '云绒小羊', 300, 3, { secureSlots: 1 }),
  'pet-3': pet('pet-3', '磐石熊猫', 550, 4, { bagBonus: 8 }),
  'pet-4': pet('pet-4', '星澜美西螈', 0, 0, { pickupRadiusBonus: 1.5, xpGain: 0.10 }),
  'pet-5': pet('pet-5', '灵森小鹿', 600, 6, { escortSlots: 3, escortTicks: 600 }),
};
