import type {
  CoreDef, CoreId, ModifierDef, ModifierId, ModuleId, SpellModuleDef, SummonDef, SummonId, TriggerDef,
} from '../types/spells';

export const CORE_SPELLS: readonly CoreDef[] = [
  { kind: 'core', id: 'core_ember', name: '余烬火球', damageType: 'fire', units: 2, cooldown: 0.7,
    shape: 'projectile', range: 14, projectileSpeed: 18, projectileRadius: 0.2, radius: 1.8,
    flatDamage: 6, spellRatio: 1.15, heavy: false },
  { kind: 'core', id: 'core_meteor', name: '炽星陨落', damageType: 'fire', units: 2, cooldown: 4.5,
    shape: 'circle', range: 14, radius: 3.6, delayTicks: 30, targeting: 'densest',
    flatDamage: 18, spellRatio: 3.4, heavy: true },
  { kind: 'core', id: 'core_tidebolt', name: '潮汐水弹', damageType: 'water', units: 1, cooldown: 0.65,
    shape: 'projectile', range: 14, projectileSpeed: 17, projectileRadius: 0.225, pierceCount: 1,
    flatDamage: 5, spellRatio: 0.95, heavy: false },
  { kind: 'core', id: 'core_rain', name: '暴雨倾盆', damageType: 'water', units: 1, cooldown: 4.8,
    shape: 'rain', range: 13, radius: 4.5, durationTicks: 210, pulseTicks: 30, pulses: 7, batchLimit: 3,
    flatDamage: 3, spellRatio: 0.35, slow: 0.2, slowTicks: 36, heavy: false },
  { kind: 'core', id: 'core_icelance', name: '凛冬冰枪', damageType: 'ice', units: 1, cooldown: 0.9,
    shape: 'projectile', range: 16, projectileSpeed: 24, projectileRadius: 0.2, critBonus: 0.15,
    flatDamage: 8, spellRatio: 1.35, heavy: false },
  { kind: 'core', id: 'core_frostnova', name: '极寒新星', damageType: 'ice', units: 2, cooldown: 4.2,
    shape: 'nova', range: 0, radius: 4.2, slow: 0.5, slowTicks: 180,
    flatDamage: 10, spellRatio: 1.5, heavy: false },
  { kind: 'core', id: 'core_chainlightning', name: '链式雷弧', damageType: 'lightning', units: 1, cooldown: 1.3,
    shape: 'arc', range: 13, radius: 5.5, chainCount: 3, preferWater: true,
    flatDamage: 6, spellRatio: 1.1, heavy: false },
  { kind: 'core', id: 'core_thunderpillar', name: '天雷尖塔', damageType: 'lightning', units: 2, cooldown: 3.4,
    shape: 'circle', range: 14, radius: 2.8, delayTicks: 18, flatDamage: 14, spellRatio: 2.5, heavy: true },
  { kind: 'core', id: 'core_orbitblades', name: '环绕光刃', damageType: 'ice', units: 1, cooldown: 3.6,
    shape: 'orbit', range: 0, orbitRadius: 2.8, radius: 0.45, durationTicks: 240, bladeCount: 2,
    rotationsPerSecond: 1.4, contactLockTicks: 24, batchLimit: 1, flatDamage: 5, spellRatio: 0.85, heavy: false },
  { kind: 'core', id: 'core_gravity', name: '重力奇点', damageType: 'arcane', units: 0, cooldown: 5.5,
    shape: 'gravity', range: 13, radius: 4.5, durationTicks: 108, pullSpeed: 3,
    flatDamage: 12, spellRatio: 1.8, heavy: true },
];

export const TRIGGERS: readonly TriggerDef[] = [
  { kind: 'trigger', id: 'trig_hit', name: '直接命中', chance: 0.35, icd: 0.25, multiplier: 1, origin: 'hit' },
  { kind: 'trigger', id: 'trig_crit', name: '暴击', chance: 1, icd: 0.18, multiplier: 1.2, origin: 'crit' },
  { kind: 'trigger', id: 'trig_reaction', name: '创建反应', chance: 1, icd: 0.2, multiplier: 1.1, origin: 'reaction' },
  { kind: 'trigger', id: 'trig_kill', name: '击杀', chance: 1, icd: 0.15, multiplier: 1.25, origin: 'death' },
  { kind: 'trigger', id: 'trig_minion', name: '仆从攻击', chance: 1, icd: 0.25, multiplier: 1,
    origin: 'firstTarget', everyAttacks: 3, orCritical: true },
  { kind: 'trigger', id: 'trig_cwdt', name: '受伤施法', chance: 1, icd: 0.4, multiplier: 1.3,
    origin: 'player', lossFraction: 0.15, lossCap: 0.3 },
];

export const MODIFIERS: readonly ModifierDef[] = [
  { kind: 'modifier', id: 'mod_pyro', name: '火焰转化', convert: 'fire', params: { damageBonus: 0.15 } },
  { kind: 'modifier', id: 'mod_hydro', name: '水流转化', convert: 'water', params: { radiusBonus: 0.15 } },
  { kind: 'modifier', id: 'mod_cryo', name: '寒冰转化', convert: 'ice', params: { critBonus: 0.08 } },
  { kind: 'modifier', id: 'mod_electro', name: '雷电转化', convert: 'lightning', params: { speedBonus: 0.15 } },
  { kind: 'modifier', id: 'mod_multishot', name: '多重', params: { damageFactor: 0.75, angle: 12, pointRadius: 2 } },
  { kind: 'modifier', id: 'mod_pierce_chain', name: '穿链', params: { pulseDelayTicks: 24, rainTicks: 30 } },
  { kind: 'modifier', id: 'mod_expand', name: '扩张', params: { radiusBonus: 0.4, durationBonus: 0.3, hpBonus: 0.25 } },
  { kind: 'modifier', id: 'mod_focus', name: '聚焦', params: { damageBonus: 0.45, mastery: 40, radiusBonus: -0.2 } },
];

export const SUMMONS: readonly SummonDef[] = [
  { kind: 'summon', id: 'sum_skelmage', name: '骷髅法师', damageType: 'lightning', units: 1, cost: 1,
    cooldown: 3.5, lifespanTicks: null, hpFactor: 0.8, moveSpeed: 4.6, attackTicks: 60, range: 11,
    flatDamage: 4, spellRatio: 0.85, projectileSpeed: 16, projectileRadius: 0.18, heavy: false, threat: 30 },
  { kind: 'summon', id: 'sum_golem', name: '符文魔像', damageType: 'physical', units: 0, cost: 2,
    cooldown: 6, lifespanTicks: null, hpFactor: 3.6, moveSpeed: 3.8, attackTicks: 108, range: 2.4, radius: 2.4,
    flatDamage: 10, spellRatio: 1.5, heavy: true, threat: 300,
    taunt: { periodTicks: 360, radius: 6, bonus: 500, durationTicks: 180 } },
  { kind: 'summon', id: 'sum_turret', name: '魔导炮台', damageType: 'lightning', units: 1, cost: 2,
    cooldown: 5, lifespanTicks: 1320, hpFactor: 1.4, moveSpeed: 0, attackTicks: 30, range: 13,
    flatDamage: 3, spellRatio: 0.48, projectileSpeed: 20, projectileRadius: 0.18, heavy: false, threat: 30 },
  { kind: 'summon', id: 'sum_imp', name: '影蚀自爆灵', damageType: 'fire', units: 2, cost: 1,
    cooldown: 3, lifespanTicks: 720, hpFactor: 0.5, moveSpeed: 7.2, attackTicks: null, range: 0, radius: 3,
    flatDamage: 14, spellRatio: 2.4, heavy: false, detonateOnContact: true, threat: 30 },
];

export const MAGE_MODULES: readonly SpellModuleDef[] = Object.freeze([...CORE_SPELLS, ...TRIGGERS, ...MODIFIERS, ...SUMMONS]);
export const MODULE_BY_ID = Object.freeze(Object.fromEntries(MAGE_MODULES.map(m => [m.id, m]))) as
  Readonly<Record<ModuleId, SpellModuleDef>>;

type MatrixRow = readonly ['火', '水', '冰', '雷' | '雷仆', '弹+2' | '点+1' | '弧+1' | '刃+1' | '只+1',
  '穿跳' | '脉+1' | '雨+1' | '跳+2' | '禁配', '域' | '时域' | '仆域', '焦' | '仆焦'];
export const MODIFIER_MATRIX: Readonly<Record<CoreId | SummonId, MatrixRow>> = {
  core_ember:          ['火','水','冰','雷','弹+2','穿跳','域','焦'],
  core_meteor:         ['火','水','冰','雷','点+1','脉+1','域','焦'],
  core_tidebolt:       ['火','水','冰','雷','弹+2','穿跳','域','焦'],
  core_rain:           ['火','水','冰','雷','点+1','雨+1','时域','焦'],
  core_icelance:       ['火','水','冰','雷','弹+2','穿跳','域','焦'],
  core_frostnova:      ['火','水','冰','雷','点+1','脉+1','域','焦'],
  core_chainlightning: ['火','水','冰','雷','弧+1','跳+2','域','焦'],
  core_thunderpillar:  ['火','水','冰','雷','点+1','脉+1','域','焦'],
  core_orbitblades:    ['火','水','冰','雷','刃+1','禁配','时域','焦'],
  core_gravity:        ['火','水','冰','雷','点+1','脉+1','时域','焦'],
  sum_skelmage:        ['火','水','冰','雷仆','只+1','穿跳','仆域','仆焦'],
  sum_golem:           ['火','水','冰','雷仆','只+1','禁配','仆域','仆焦'],
  sum_turret:          ['火','水','冰','雷仆','只+1','穿跳','仆域','仆焦'],
  sum_imp:             ['火','水','冰','雷仆','只+1','禁配','仆域','仆焦'],
};
export function modifierEffect(id: CoreId | SummonId, modifier: ModifierId) {
  return MODIFIER_MATRIX[id][MODIFIERS.findIndex(m => m.id === modifier)];
}
if (Object.keys(MODULE_BY_ID).length !== 28 || Object.keys(MODIFIER_MATRIX).length !== 14 ||
    [...CORE_SPELLS, ...SUMMONS].some(def => MODIFIER_MATRIX[def.id]?.length !== MODIFIERS.length)) {
  throw new Error('法阵目录或修饰矩阵不完整');
}
