import type { CombatEntity, DamageType, ProjectileOwner, ReactionPacket, VolatileRaid } from '../types/game';
import type { FusionChannel, SummonBody } from './CombatRules';
import type { ElementHit, ReactionResult } from './ElementalSystem';
import { raidLedger, type RaidLedger } from './RaidLedger';

// Event producers write the private totals. The run's counters are a projection,
// never an input to a total or a source of achievement credit.
function newCombatRecord() {
  return {
    tick: -1, seen: new Set<string>(), fused: new Set<string>(),
    channel: null as { source: FusionChannel; members: string[]; finishTick: number } | null,
    totals: { reactions:0, peakReaction:0, peakAmplified:0, peakMinions:0, fusions:0 },
  };
}
const records = new WeakMap<RaidLedger,ReturnType<typeof newCombatRecord>>();
function combatRecord(run: VolatileRaid) {
  const ledger = raidLedger(run);
  let record = records.get(ledger);
  if (!record) {
    record = newCombatRecord();
    records.set(ledger,record);
  }
  return record;
}
function atTick(run: VolatileRaid, tick: number) {
  const record = combatRecord(run);
  if (!Number.isSafeInteger(tick) || tick < 0 || tick !== run.tick || tick < record.tick)
    throw new RangeError('战斗事件时刻无效');
  if (tick > record.tick) {
    record.seen.clear();
    record.tick = tick;
  }
  return record;
}

export function verifyRaidCombat(run: VolatileRaid) {
  const { tick,totals } = combatRecord(run);
  for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
    if (tick > run.tick || totals[key] !== run.progress[key]) throw new RangeError('战果与战斗记录不符');
  }
  return { ...totals };
}

type ReactionEvent = {
  ledger: RaidLedger; tick: number; targetId: string; ownerId: string; sourceId: string; casterId: string;
  qualifies: boolean; direct: boolean; packets: readonly ReactionPacket[];
  targets: Map<string,{ damage: number; hits: Set<ReactionPacket | undefined> }>;
};
const reactions = new WeakMap<ReactionResult,ReactionEvent>();
export function reactionCreated(run: VolatileRaid, targetId: string, input: ElementHit, result: ReactionResult) {
  if (!result.reaction || input.environment) return;
  const { tick,ownerId,sourceId,casterId,castId } = input;
  const record = atTick(run,tick);
  const key = JSON.stringify([casterId,castId,sourceId,targetId]);
  if (typeof targetId !== 'string' || !targetId.trim() || record.seen.has(key)) throw new RangeError('反应记录重复或无效');
  record.seen.add(key);
  const qualifies = ['melt','melt_shatter','vaporize','thermal_burst','plasma_storm','absolute_zero',
    'prismatic_annihilation'].includes(result.reaction);
  reactions.set(result,{ ledger:raidLedger(run),tick,targetId,ownerId,sourceId,casterId,qualifies,
    direct:result.hit && result.amplification > 1, packets:result.packets.slice(), targets:new Map() });
  run.progress.reactions = ++record.totals.reactions;
}

export interface ReactionCredit {
  run: VolatileRaid;
  reaction: ReactionResult;
  /** Omit only for the amplified original hit. Delayed pulses are not creation packets. */
  packet?: ReactionPacket;
}
export function reactionHit({run,reaction,packet}: ReactionCredit, owner: ProjectileOwner, target: CombatEntity,
  type: DamageType, damage: number) {
  const event = reactions.get(reaction);
  if (!event || event.ledger !== raidLedger(run) || owner.faction !== 'ally' || owner.kind === 'environment' || target.faction !== 'enemy'
      || owner.ownerId !== event.ownerId || owner.sourceId !== event.sourceId || owner.casterId !== event.casterId
      || !Number.isFinite(damage) || damage < 0 || (packet !== undefined ? !event.packets.includes(packet) || packet.damageType !== type
        : !event.direct || target.uid !== event.targetId)) throw new RangeError('反应伤害来源无效');
  const { totals } = atTick(run,event.tick);
  const bucket = event.targets.get(target.uid) ?? { damage:0,hits:new Set<ReactionPacket | undefined>() };
  if (bucket.hits.has(packet) || !Number.isFinite(bucket.damage + damage)) throw new RangeError('反应伤害重复或无效');
  bucket.hits.add(packet);
  bucket.damage += damage;
  event.targets.set(target.uid,bucket);
  run.progress.peakReaction = totals.peakReaction = Math.max(totals.peakReaction,bucket.damage);
  if (event.qualifies) run.progress.peakAmplified = totals.peakAmplified = Math.max(totals.peakAmplified,bucket.damage);
}

/** Sample bodies after expiry and deaths. A colossus is one body regardless of its attackers. */
export function recordRaidMinions(run: VolatileRaid, units: readonly CombatEntity[]) {
  const { totals } = atTick(run,run.tick);
  const alive = new Set<string>();
  let colossi = 0;
  for (const unit of units) {
    if (unit.faction !== 'ally' || (unit.kind !== 'minion' && unit.kind !== 'colossus') || unit.alive !== true
        || !Number.isFinite(unit.hp) || unit.hp <= 0 || unit.hp > unit.maxHp || !Number.isFinite(unit.maxHp)
        || !Number.isSafeInteger(unit.spawnTick) || unit.spawnTick < 0 || unit.spawnTick > run.tick
        || typeof unit.uid !== 'string' || !unit.uid.trim() || alive.has(unit.uid)) continue;
    alive.add(unit.uid);
    if (unit.kind === 'colossus') colossi++;
  }
  if (colossi > 2 || alive.size + colossi > 26) throw new RangeError('仆从数量超限');
  run.progress.peakMinions = totals.peakMinions = Math.max(totals.peakMinions,alive.size);
}

export function fusionStarted(run: VolatileRaid, tick: number, source: FusionChannel) {
  const record = atTick(run,tick);
  if (record.channel || new Set(source.members).size !== 4 || source.members.some(id => record.fused.has(id)))
    throw new RangeError('融合名单重复或无效');
  record.channel = { source, members:source.members.slice(), finishTick:tick + 60 };
}
export function fusionResolved(run: VolatileRaid, tick: number, source: FusionChannel, selected: readonly SummonBody[],
  state: 'cancelled' | 'channeling' | 'fused') {
  const record = atTick(run,tick);
  const channel = record.channel;
  if (!channel || channel.source !== source || source.finishTick !== channel.finishTick
      || source.members.length !== 4 || channel.members.some((id,i) => source.members[i] !== id))
    throw new RangeError('融合引导无效');
  if (state === 'channeling') return;
  if (state === 'fused') {
    if (tick !== channel.finishTick || new Set(selected.map(unit => unit.uid)).size !== 4
        || new Set(selected.map(unit => unit.template)).size < 2) throw new RangeError('融合结果无效');
    channel.members.forEach(id => record.fused.add(id));
    run.progress.fusions = ++record.totals.fusions;
  }
  record.channel = null;
}
