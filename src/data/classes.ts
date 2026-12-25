import type { CombatStats } from '../types/game';

export const MAGE_BASE_STATS = {
  maxHp: 120, spellPower: 20, armor: 6, moveSpeed: 5.4, castSpeed: 0,
  critChance: 0.08, critDamage: 1.6, cooldownReduction: 0, lifesteal: 0, areaBonus: 0,
  projectileCount: 1, chainCount: 0, pierceCount: 0, splitCount: 0, maxMinions: 6,
  minionDamage: 0, minionHp: 0, elementalMastery: 0, triggerChance: 0, triggerCdr: 0,
} as const satisfies CombatStats;

export const CLASS_DEFS = {
  'hero-4': {
    id: 'hero-4', assetId: 'hero-4', name: '冰火法师', defaultPetId: 'pet-4',
    baseStats: MAGE_BASE_STATS, statsPerLevel: { maxHp: 14, spellPower: 3, armor: 1 },
    minionLevelInterval: 5, startLevel: 1, startXp: 0, startShield: 0,
    autoChain: { lockedRoot: 'core_ember', chainIndex: 0, slotIndex: 0, chains: 4, capacity: 3 },
    blink: {
      distance: 5.2, minDistance: 0.1, invulnerableTicks: 18, charges: 2, rechargeTicks: 240,
      serialRecharge: true, stopAt: ['wall', 'pillar'], direction: ['move', 'lastMoveDir', 'screenUp'],
    },
  },
} as const;
