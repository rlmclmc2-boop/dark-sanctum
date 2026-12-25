import type { DuoBoonDef } from '../types/spells';

export const DUO_BOONS: readonly DuoBoonDef[] = [
  { id: 'duo_thermal', name: '冰火同调', requires: ['fire', 'ice'], event: 'melt',
    effect: { kind: 'fan', element: 'ice', axis: 'incoming', compoundMelt: true },
    params: { shots: 3, angle: 120, speed: 18, range: 8, radius: 0.2, spellRatio: 0.75, units: 1 } },
  { id: 'duo_stormlegion', name: '雷雨军团', requires: ['water', 'lightning'], event: 'chargedJump',
    effect: { kind: 'armySpeed', excludeSource: true, refreshAll: true, retimeCurrentAttack: false },
    params: { speedPerStack: 0.15, maxStacks: 5, durationTicks: 240, speedCap: 1 } },
  { id: 'duo_resonance', name: '主仆共鸣', requires: ['summon', 'trigger'], event: 'ownerCrit',
    effect: { kind: 'armyCooldown', includeOwnerReactionCrit: true, includeDetonations: false, shared: true },
    params: { icdTicks: 18, remainingTimeFactor: 0.65 } },
  { id: 'duo_shrapnel', name: '爆裂弹幕', requires: ['sum_imp', 'projectileOrMultishot'], event: 'impDetonation',
    effect: { kind: 'barrage', axis: 'worldX', element: 'summon', fallback: 'fire', inheritMinionDamage: true,
      inheritPierceAndChain: true, allowMicro: false, allowTimeout: false },
    params: { shots: 6, angle: 60, speed: 18, range: 8, radius: 0.2, spellRatio: 0.65, units: 1 } },
  { id: 'duo_aftershock', name: '过载余震', requires: ['fire', 'lightning'], event: 'overload',
    effect: { kind: 'aftershock', element: 'fire', snapshot: 'beforeMitigation', canCrit: false,
      canHitTrigger: false, canReact: false, sameRadius: true },
    params: { delayTicks: 24, damageFactor: 0.6, knockbackFactor: 0.6, units: 0 } },
  { id: 'duo_permafrost', name: '永恒冬潮', requires: ['water', 'ice'], event: 'frozenKill',
    effect: { kind: 'pool', element: 'water', preHitFrozen: true, ownerLock: true, earliestOnly: true, oncePerKill: true },
    params: { radius: 3, durationTicks: 210, pulseTicks: 42, pulses: 5, units: 1, slow: 0.35, slowTicks: 48, cap: 8 } },
];
if (new Set(DUO_BOONS.map(duo => duo.id)).size !== 6) throw new Error('双重机制目录缺失或重复');
