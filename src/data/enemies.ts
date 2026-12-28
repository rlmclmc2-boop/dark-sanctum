import type { ArenaId, BossId, DamageType, Torment } from '../types/game';

type Behavior = { kind: 'contact' | 'slam' } | { kind: 'projectile'; speed: number }
  | { kind: 'charge'; distance: number; width: number; stopsAtPillars: true };

function regular<const Id extends string>(
  id: Id, name: string, assetId: string, height: number, radius: number,
  baseHp: number, baseDamage: number, baseArmor: number, moveSpeed: number,
  attackRange: number, cooldownTicks: number, windupTicks: number, damageType: DamageType,
  behavior: Behavior = { kind: 'contact' },
) {
  return { id, name, assetId, height, radius, baseHp, baseDamage, baseArmor, moveSpeed,
    attackRange, cooldownTicks, windupTicks, damageType, behavior, isEliteVariant: false } as const;
}

// Windups are rounded up once to the first legal tick at 60 Hz.
export const REGULAR_ENEMIES = {
  slime: regular('slime', '软泥', 'enemy-0_slime', 0.96, 0.41, 32, 6, 0, 2.1, 1.1, 99, 23, 'poison'),
  boar: regular('boar', '野猪', 'enemy-1_boar', 1.44, 0.59, 78, 15, 5, 3.6, 4.8, 159, 51, 'physical',
    { kind: 'charge', distance: 4.8, width: 1.2, stopsAtPillars: true }),
  ghost: regular('ghost', '怨魂', 'enemy-2_ghost', 1.47, 0.43, 46, 12, 1, 2.3, 7.5, 135, 41, 'dark',
    { kind: 'projectile', speed: 6.8 }),
  goblin: regular('goblin', '地精', 'enemy-3_goblin', 1.18, 0.44, 42, 9, 3, 2.9, 6, 99, 29, 'physical',
    { kind: 'projectile', speed: 9.5 }),
  troll: regular('troll', '巨魔', 'enemy-4_troll', 2.35, 0.84, 142, 22, 10, 1.95, 2.1, 144, 59, 'physical',
    { kind: 'slam' }),
  feather_flock: regular('feather_flock', '鸦群', 'enemy-feather-flock', 1.12, 0.39, 29, 7, 0, 4.2, 1.2, 66, 15, 'physical'),
  spore_cluster: regular('spore_cluster', '孢群', 'enemy-spore-cluster', 1.56, 0.62, 64, 16, 4, 1.35, 7, 150, 54, 'poison',
    { kind: 'projectile', speed: 5.6 }),
  stone_beetles: regular('stone_beetles', '甲虫', 'enemy-stone-beetles', 1.55, 0.66, 115, 11, 20, 1.65, 1.45, 114, 32, 'physical'),
  wind_hound: regular('wind_hound', '猎犬', 'enemy-wind-hound', 1.52, 0.53, 56, 14, 4, 4.65, 1.5, 81, 21, 'physical'),
} as const;

export const ELITE_ENEMIES = {
  frost_ghost: {
    ...REGULAR_ENEMIES.ghost, id: 'frost_ghost', name: '霜棺怨魂', tint: '#9ddfff', isEliteVariant: true,
    damageType: 'ice', baseDamage: 15, behavior: { kind: 'projectile', speed: 8 },
  },
  molten_troll: {
    ...REGULAR_ENEMIES.troll, id: 'molten_troll', name: '熔心巨魔', tint: '#ff8a55', isEliteVariant: true,
    damageType: 'fire', baseDamage: 26, baseArmor: 14,
  },
  void_hound: {
    ...REGULAR_ENEMIES.wind_hound, id: 'void_hound', name: '蚀月猎犬', tint: '#bf91ff', isEliteVariant: true,
    damageType: 'dark', baseDamage: 17, moveSpeed: 5.1,
  },
} as const;
export const ENEMY_DEFS = { ...REGULAR_ENEMIES, ...ELITE_ENEMIES } as const;

export const ELITE_AFFIX_DEFS = {
  vampiric: { id: 'vampiric', name: '嗜血', healFromLoss: 0.15 },
  shielded: { id: 'shielded', name: '护壁', intervalTicks: 600, durationTicks: 240, hpRatio: 0.1 },
  berserk: { id: 'berserk', name: '狂暴', belowHp: 0.3, moveBonus: 0.2, attackSpeedBonus: 0.2 },
  frozen: { id: 'frozen', name: '霜缚', intervalTicks: 480, windupTicks: 60, radius: 2,
    damageType: 'ice', damageRatio: 0.6, units: 0, rootTicks: 30 },
  molten: { id: 'molten', name: '熔火', intervalTicks: 300, radius: 1.5, durationTicks: 120,
    pulseTicks: 60, damageType: 'fire', units: 0, damageRatio: 0.3, deathDelayTicks: 60, deathRadius: 2, deathDamageRatio: 0.8 },
  arcane: { id: 'arcane', name: '秘法', intervalTicks: 540, windupTicks: 60, length: 8, width: 1,
    damageType: 'arcane', units: 0, damageRatio: 0.9 },
} as const;

export const WAVE_RULES = {
  firstTick: 30, normalIntervalTicks: 38, minNormalIntervalTicks: 33, intervalStepTicks: 3600,
  enhancedChance: 0.1, eliteWaveSize: 2, largerEliteWaveTick: 21600, largerEliteWaveSize: 3,
  returnDistance: 28, enemyLimit: 80, bossReserve: 1, chestIntervalTicks: 5400, chestRing: [6, 12],
  enemyRing: [12, 18], bossRing: [14, 18], chestOpenRadius: 1.2,
} as const;

const common = { eliteIntervalTicks: 3600, bossIntervalTicks: 10800, armorBonus: 0, qualityMultiplier: 1 } as const;
export const ARENAS = {
  crypt: { ...common, id: 'crypt', name: '无名王陵', pool: ['slime','goblin','ghost','stone_beetles'], event: null },
  marsh: {
    ...common, id: 'marsh', name: '沉钟腐沼', pool: ['slime','boar','feather_flock','spore_cluster','troll'],
    event: { id: 'acidRain', intervalTicks: 1200, durationTicks: 360, pulseOffsets: [0,90,180,270],
      slow: 0.1, slowTicks: 90, enemyElement: 'water', units: 1, spellPower: 20, elementalMastery: 0 },
    allyReactionBonusMultiplier: 1.15,
  },
  foundry: {
    ...common, id: 'foundry', name: '铸魂熔炉', pool: ['goblin','stone_beetles','troll','wind_hound'], armorBonus: 20,
    event: { id: 'magma', intervalTicks: 1080, points: 3, range: 10, radius: 2.4, windupTicks: 72,
      damageType: 'fire', units: 0, hpRatio: 0.08, bossHpRatio: 0.005 },
    salvageShardBonus: 0.2,
  },
  citadel: {
    ...common, id: 'citadel', name: '蚀日王庭', pool: ['feather_flock','ghost','wind_hound'], event: null,
    eliteIntervalTicks: 3240, bossIntervalTicks: 9000, qualityMultiplier: 1.1,
  },
} as const satisfies Record<ArenaId, {
  id: ArenaId; pool: readonly (keyof typeof REGULAR_ENEMIES)[]; [key: string]: unknown;
}>;

function torment(id: Torment, requiredBoss: number, hp: number, damage: number, minLevel: number, maxLevel: number,
  dropMultiplier: number, eliteCrystal: number, bossCrystal: number, bossHp: number) {
  return { id, requiredBoss, hp, damage, minLevel, maxLevel, dropMultiplier, eliteCrystal, bossCrystal,
    bossHp, eliteAffixCount: id >= 5 ? 3 : 2 } as const;
}
export const TORMENTS = {
  1: torment(1, 0, 1,    1,    1,  8, 1,    0,     0,   1),
  2: torment(2, 1, 1.65, 1.25, 5, 12, 1.25, 0,     0,   1),
  3: torment(3, 2, 2.7,  1.55,10, 16, 1.6,  0.03,  0.4, 1),
  4: torment(4, 2, 4.4,  1.95,13, 19, 1.95, 0.05,  0.6, 0.6),
  5: torment(5, 3, 7.2,  2.45,18, 23, 2.35, 0.065, 0.8, 0.65),
  6: torment(6, 4,12,    3.1, 20, 25, 2.8,  0.075, 1,   0.65),
} as const satisfies Record<Torment, ReturnType<typeof torment>>;

export const BOSS_ORDER = ['boss_golem', 'boss_hydra', 'boss_omega', 'boss_dragon'] as const;
export const BOSS_POISE = { max: 100, regen: 0, staggerTicks: 120, vulnerability: 1.2 } as const;
export const ASTRAL_COLOSSUS = {
  name: '星界巨像', assetId: 'enemy-10_golem_large', height: 3.6, moveSpeed: 3.8, capacity: 2,
  threat: 450, tauntBonus: 600, tauntRadius: 8, tauntIntervalTicks: 300, tauntTicks: 180,
} as const;

type BossShape = { kind: 'circle'; radius: number } | { kind: 'line'; length: number; width: number }
  | { kind: 'ring'; radius: number; thickness: 1.5 } | { kind: 'cone'; radius: number; angle: number }
  | { kind: 'circles'; radius: number; count: number; orbit: 4 };
function action(phase: 1 | 2 | 3, shape: BossShape, damageType: DamageType,
  windupTicks: number, damageRatio: number, cooldownTicks: number) {
  return { phase, shape, damageType, windupTicks, damageRatio, cooldownTicks } as const;
}
function part(assetId: string, name: string, hpRatio: number, staggerTicks: number, vulnerability: number,
  height: number, x: number, y: number, z: number) {
  return { assetId, name, hpRatio, staggerTicks, vulnerability, height, offset: { x, y, z } } as const;
}

export const BOSS_DEFS = {
  boss_golem: {
    id: 'boss_golem', name: '巨型魔像', assetId: 'enemy-10_golem_large', height: 4.25, radius: 1.52,
    baseHp: 2064, baseDamage: 17, baseArmor: 14, moveSpeed: 1.8, attackRange: 3.8, thresholds: [0.7, 0.35],
    parts: [part('part-golem-small', '封印石卫', 0.18, 192, 1.5, 1.65, 2.3, 0, 0.6)],
    actions: [
      action(1, { kind: 'circle', radius: 3.5 }, 'physical', 69, 1.5, 240),
      action(1, { kind: 'line', length: 12, width: 2.4 }, 'physical', 78, 1.25, 360),
      action(2, { kind: 'ring', radius: 7, thickness: 1.5 }, 'physical', 93, 1.75, 480),
      action(3, { kind: 'circles', count: 4, radius: 1.9, orbit: 4 }, 'physical', 99, 1.35, 540),
    ],
  },
  boss_hydra: {
    id: 'boss_hydra', name: '九头蛇', assetId: 'enemy-7_hydra', height: 3.85, radius: 1.58,
    baseHp: 3200, baseDamage: 23, baseArmor: 19, moveSpeed: 2.05, attackRange: 7.5, thresholds: [0.72, 0.38],
    parts: [part('part-hydra-left', '左颈', 0.13, 126, 1.35, 2.6, -2.08, 0, 0.65),
      part('part-hydra-right', '右颈', 0.13, 126, 1.35, 2.6, 2.08, 0, 0.65)],
    actions: [
      action(1, { kind: 'cone', radius: 8, angle: 85 }, 'poison', 69, 1.25, 300),
      action(1, { kind: 'circle', radius: 2.3 }, 'physical', 48, 1.3, 216),
      action(2, { kind: 'line', length: 13, width: 2.9 }, 'ice', 63, 1.4, 360),
      action(3, { kind: 'circles', count: 6, radius: 1.7, orbit: 4 }, 'poison', 90, 1.2, 480),
    ],
  },
  boss_omega: {
    id: 'boss_omega', name: '欧米茄机甲', assetId: 'enemy-8_omega', height: 4.55, radius: 1.65,
    baseHp: 4900, baseDamage: 30, baseArmor: 30, moveSpeed: 2.3, attackRange: 8.5, thresholds: [0.65, 0.30],
    parts: [part('part-omega-robot', '供能副机', 0.2, 210, 1.6, 1.55, -2.35, 0.45, 0.4)],
    actions: [
      action(1, { kind: 'line', length: 16, width: 2.1 }, 'lightning', 69, 1.65, 300),
      action(1, { kind: 'circle', radius: 4.2 }, 'fire', 60, 1.25, 240),
      action(2, { kind: 'circles', count: 5, radius: 1.65, orbit: 4 }, 'fire', 81, 1.3, 420),
      action(3, { kind: 'ring', radius: 8.5, thickness: 1.5 }, 'lightning', 90, 1.8, 510),
    ],
  },
  boss_dragon: {
    id: 'boss_dragon', name: '双头龙', assetId: 'enemy-9_twin_dragon', height: 4.65, radius: 1.92,
    baseHp: 7200, baseDamage: 39, baseArmor: 36, moveSpeed: 2.55, attackRange: 9, thresholds: [0.75, 0.4],
    parts: [part('part-dragon-left', '左首', 0.15, 150, 1.45, 2.55, -2.35, 0.35, 1.15),
      part('part-dragon-right', '右首', 0.15, 150, 1.45, 2.55, 2.35, 0.35, 1.15)],
    actions: [
      action(1, { kind: 'cone', radius: 10.5, angle: 100 }, 'fire', 84, 1.45, 300),
      action(1, { kind: 'line', length: 15, width: 2.5 }, 'ice', 63, 1.3, 270),
      action(2, { kind: 'ring', radius: 9, thickness: 1.5 }, 'dark', 87, 1.5, 450),
      action(3, { kind: 'circles', count: 7, radius: 2.1, orbit: 4 }, 'dark', 102, 1.65, 540),
    ],
  },
} as const satisfies Record<BossId, { id: BossId; [key: string]: unknown }>;
