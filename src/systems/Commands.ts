import type {
  Command, CommandKind, ElementalState, EquipmentItem, EquipSlot, GameSettings, LevelUpOfferView,
  ModuleInstance, Receipt, RecoveryMode, SaveDataV2, SessionPhase, SpellLink, StatBonuses, VolatileRaid,
} from '../types/game';
import { EQUIP_SLOTS, VISUAL_SLOTS, GAMBLE_COST, REFORGE_COSTS } from '../data/items';
import { ARENAS } from '../data/enemies';
import { changeProtection, validateRun } from './ExtractionSystem';
import { checkEquipment, checkStarter, ensure, sanctuaryAction, sanctuaryCommand, type SanctuaryRequest } from './Sanctuary';
import { compileLinks, detachMobius, FIXED_STARTER, type Compilation } from './RuleCompiler';
import { raidLedger } from './RaidLedger';
import { computeStats } from './StatCalculator';
import { clearTriune } from './ElementalSystem';
import { count, plain, textId, validSettings } from './SaveValidation';

const inspect: readonly CommandKind[] = ['inspect','previewVolume'];
const paused = [...inspect,'equip','unequip','editLinks','bagStore','bagTake','escort','settings','resume','abandon','lock'] as const;
const permissions: Record<SessionPhase,readonly CommandKind[]> = {
  boot: [...inspect,'recover','newSave'],
  fault: [...inspect,'recover','newSave'],
  readonly: inspect,
  sanctuary: [...inspect,'equip','unequip','pet','unlockPet','editLinks','lock','claimPending','buyNode',
    'enhance','salvage','reforge','gamble','claim','depart','settings','tutorial'],
  combat: ['move','blink','pause','tutorial'],
  paused: [...paused,'retryPickup','tutorial'],
  fullBag: [...paused,'swap','decline','tutorial'],
  levelUp: ['inspect','choose','ban','reroll','tutorial'],
  committing: ['retry'],
  result: ['inspect','return'],
};
export interface AuthorizationState {
  sessionId: string;
  phase: SessionPhase;
  save: SaveDataV2 | null;
  run?: VolatileRaid;
  pendingRequestId?: string | null;
  processed?: ReadonlySet<string>;
  canRecover?: boolean;
  recoveryMode?: RecoveryMode | null;
  isSecondaryTabReadOnly?: boolean;
  readOnly?: boolean;
  levelUpOffer?: LevelUpOfferView | null;
  candidate?: EquipmentItem;
  nearbyUids?: ReadonlySet<string>;
  modules?: readonly ModuleInstance[];
  links?: readonly SpellLink[];
  stats?: StatBonuses;
  bonuses?: StatBonuses;
  previousCompilation?: Compilation;
  fusionActive?: boolean;
  colossusCount?: number;
  elementalStates?: ReadonlyMap<string, ElementalState>;
}

function raidLoadout(state: AuthorizationState) {
  const { save, run } = state;
  ensure(save && run && run.hp > 0 && (state.phase === 'paused' || state.phase === 'fullBag'), '当前不能调整装备或法阵');
  const { raid } = validateRun(save,run);
  const items = [...run.items, ...raid.bringIn.map(b => b.item),
    ...raid.protected.filter(b => b.reason === 'soul').map(b => b.item)];
  const { rules, selected } = checkEquipment(run.equipped,items);
  const statsFor = (equipment: EquipmentItem[]) => computeStats({
    level: run.level, meta: save.permanent.meta, petId: raid.petId, equipment, bonuses: state.bonuses,
    bringIn: new Set(raid.bringIn.map(b => b.item.uid)),
  }).combat;
  const links = state.links ?? run.links;
  const options = { lockedRootUid: FIXED_STARTER.uid, capacities: links.map(l => l.capacity),
    owned: state.modules ?? [...links.flatMap(l => l.slots), ...run.pool] };
  // Existing bindings may have become saturated since the last gear change.
  const previous = state.previousCompilation ?? compileLinks(links,rules,options);
  ensure(previous.ok, '请先检查当前法阵');
  return { items, rules, run, statsFor, links, options: { ...options, previous },
    stats: { ...statsFor(selected), ...state.stats } };
}

export type RaidEquipmentAction = { slot: EquipSlot; confirmed?: boolean }
  & ({ kind: 'equip'; uid: string } | { kind: 'unequip' });

/** Dry-run and application share the same detached candidate and removal consequences. */
export function planRaidEquipmentChange(state: AuthorizationState, action: RaidEquipmentAction) {
  const { items, rules: before, run, statsFor, links, options } = raidLoadout(state);
  const { slot } = action;
  ensure(EQUIP_SLOTS.includes(slot), '请重新选择装备部位');
  const equipped = { ...run.equipped };
  if (action.kind === 'unequip') {
    ensure(equipped[slot], '此处尚未穿戴装备');
    delete equipped[slot];
  } else {
    ensure(textId(action.uid) && !run.escort?.uids.includes(action.uid), '装备正在护送或无法穿戴');
    equipped[slot] = action.uid;
  }
  const { selected, rules } = checkEquipment(equipped,items);
  const removeFoundry = !!before.leg_foundry && !rules.leg_foundry;
  if (removeFoundry && (state.fusionActive !== false || (state.colossusCount ?? 0) > 0)) {
    ensure(action.confirmed === true, '请确认卸下万灵熔炉。融合会中止，现有巨像将解散');
  }
  const removeMobius = !!before.leg_mobius && !rules.leg_mobius;
  const detached = removeMobius ? detachMobius(links) : { links: links.slice(), returned: [] };
  const stats = statsFor(selected);
  const compilation = compileLinks(detached.links,rules,{ ...options, stats });
  ensure(compilation.ok, '换装后法阵无法生效，请先调整法阵');
  const clearTriuneHistory = !!before.leg_triune && !rules.leg_triune;
  const elementalStates = clearTriuneHistory && state.elementalStates
    ? new Map(Array.from(state.elementalStates, ([uid, value]) => [uid, clearTriune(value)] as const))
    : state.elementalStates;
  const next = { ...run, equipped, links: detached.links, pool: [...run.pool, ...detached.returned],
    hp: Math.min(run.hp, stats.maxHp) };
  return { run: next, stats, rules, compilation, cancelLoops: removeMobius, cancelFusion: removeFoundry,
    dismissColossi: removeFoundry, clearTriuneHistory, elementalStates };
}

function eligible(state: AuthorizationState, cmd: Command): boolean {
  const { phase, save, run } = state;
  const { kind, payload: data, requestId } = cmd;
  if (!Object.hasOwn(permissions,phase) || !permissions[phase].includes(kind) || !plain(data)
    || !textId(requestId) || !textId(cmd.sessionId) || state.sessionId !== cmd.sessionId
    || cmd.raidId !== (save?.activeRaid?.raidId ?? null) || cmd.revision !== (save?.revision ?? 0)) return false;
  const fields = (...keys: string[]) => keys.length === Object.keys(data).length && keys.every(k=>Object.hasOwn(data,k));
  const { uid, index, id, slot } = data;
  if (phase === 'committing') return !state.isSecondaryTabReadOnly && !state.readOnly && requestId === state.pendingRequestId && fields();
  if (kind === 'inspect') return fields();
  if (kind === 'previewVolume') return fields('volume') && typeof data.volume === 'number' && data.volume >= 0 && data.volume <= 1;
  if (state.processed?.has(requestId)) return false;
  if (state.isSecondaryTabReadOnly || state.pendingRequestId) return false;
  if (kind === 'recover' || kind === 'newSave') {
    if (save || state.isSecondaryTabReadOnly !== false || !fields('confirmed') || data.confirmed !== true) return false;
    const damaged = state.recoveryMode === 'corrupt' || state.recoveryMode === 'recovery';
    return kind === 'recover' ? damaged && state.canRecover === true : state.recoveryMode === 'missing' && !state.canRecover;
  }
  if (state.readOnly || state.recoveryMode || !save) return false;
  const p = save.permanent;
  const raid = save.activeRaid;
  if (phase === 'result') return !!save.lastSettlement && !raid && fields();
  if (phase === 'sanctuary' ? !!raid : !raid || !run || run.raidId !== raid.raidId || run.seq !== raid.seq || !(run.hp > 0)) return false;
  if (kind === 'settings') return fields('settings') && validSettings(data.settings as GameSettings);
  if (kind === 'tutorial') {
    return fields('action') && ((data.action === 'replay' && phase === 'sanctuary')
      || (data.action === 'skip' && save.tutorial.active));
  }
  if (phase === 'sanctuary') {
    switch (kind) {
      case 'depart':
        checkStarter(p);
        return fields('arena','torment') && textId(data.arena) && Object.hasOwn(ARENAS,data.arena)
          && count(data.torment) && data.torment >= 1 && data.torment <= p.highestTorment && !p.pending.length
          && p.unlockedPets.includes(p.selectedPetId);
      case 'gamble':
        return fields('slot') && VISUAL_SLOTS.some(s=>s===slot) && p.stash.length < 120
          && p.currency.gold >= GAMBLE_COST.gold && p.currency.embers >= GAMBLE_COST.embers;
      case 'reforge': {
        const item = p.stash.find(i=>i.uid === uid);
        if (!fields('uid','index') || !p.meta.reforge || !item || item.locked || !count(index) || index >= item.affixes.length
          || item.rarity === 'white' || item.rarity === 'green') return false;
        const price = REFORGE_COSTS[item.rarity];
        return Object.entries(price).every(([k,n])=>p.currency[k as keyof typeof price] >= n);
      }
      case 'equip': if (!fields('uid','slot') || !EQUIP_SLOTS.some(s=>s===slot)) return false; break;
      case 'unequip': if (!fields('slot') || !EQUIP_SLOTS.some(s=>s===slot)) return false; break;
      case 'editLinks': if (!fields('links','pool')) return false; break;
      case 'lock': if (!fields('uid','locked')) return false; break;
      case 'claimPending': case 'enhance': if (!fields('uid')) return false; break;
      case 'salvage': if (!(fields('uids') || fields('uids','confirmed'))) return false; break;
      case 'claim': case 'unlockPet': case 'buyNode': case 'pet':
        if (!fields('id') || (!textId(id) && !(kind === 'claim' && count(id)))) return false;
        break;
      default: return false;
    }
    // Dry-run the very same deterministic price, ownership and eligibility checks.
    sanctuaryAction(save,sanctuaryCommand({ ...data, kind } as SanctuaryRequest));
    return true;
  }
  if (!raid || !run) return false;
  switch (kind) {
    case 'move':
      return fields('x','z') && typeof data.x === 'number' && typeof data.z === 'number'
        && Math.abs(data.x) <= 1 && Math.abs(data.z) <= 1;
    case 'blink': return fields() && run.blinkCharges > 0;
    case 'pause': case 'resume': return fields();
    case 'abandon': return fields('confirmed') && data.confirmed === true;
    case 'decline': return fields('uid') && textId(uid) && state.candidate?.uid === uid;
    case 'retryPickup': return fields('uid') && textId(uid) && state.nearbyUids?.has(uid) === true;
    case 'reroll': case 'choose': case 'ban': {
      const offer = state.levelUpOffer;
      if (!offer || offer !== raidLedger(run).offer || !textId(data.offerId) || data.offerId !== offer.offerId || !count(data.generation)
        || data.generation !== offer.generation || offer.level !== run.pendingChoices[0]
        || offer.remainingLevelUps !== run.pendingChoices.length || !offer.choices.length
        || !count(run.rerolls) || !count(run.bans) || offer.rerollsLeft !== run.rerolls || offer.bansLeft !== run.bans) return false;
      if (kind === 'reroll') return fields('offerId','generation') && run.rerolls > 0;
      if (!fields('offerId','generation','index') || !count(index)) return false;
      const choice = offer.choices[index];
      return !!choice && (kind === 'choose' || (choice.kind === 'module' && choice.id !== FIXED_STARTER.id
        && !run.banned.includes(choice.id) && run.bans > 0));
    }
    case 'swap':
      if (!state.candidate || !fields('uid','replaceUid') || state.candidate.uid !== uid || !textId(data.replaceUid)) return false;
      changeProtection({ save, run },{ kind:'pickup', item: state.candidate, replaceUid:data.replaceUid });
      return true;
    case 'bagStore': case 'bagTake':
      if (!fields('uid') || !textId(uid)) return false;
      changeProtection({ save,run },{ kind,uid });
      return true;
    case 'escort':
      if (!fields('uids') || !Array.isArray(data.uids) || !data.uids.every(textId)) return false;
      changeProtection({ save,run },{ kind,uids:data.uids });
      return true;
    case 'lock':
      return fields('uid','locked') && typeof data.locked === 'boolean' && textId(uid)
        && run.items.some(i=>i.uid===uid) && !run.escort?.uids.includes(uid);
    case 'equip': case 'unequip': {
      if (!EQUIP_SLOTS.some(s=>s===slot)) return false;
      const keys = kind === 'equip' ? ['uid','slot'] : ['slot'];
      if (!fields(...keys) && !(fields(...keys,'confirmed') && data.confirmed === true)) return false;
      planRaidEquipmentChange(state,{ ...data, kind } as RaidEquipmentAction);
      return true;
    }
    case 'editLinks': {
      const { rules, options, stats } = raidLoadout(state);
      return fields('links') && compileLinks(data.links as SpellLink[],rules,{ ...options, stats }).ok;
    }
    default: return false;
  }
}
export function authorizeCommand(state: AuthorizationState, cmd: Command): boolean {
  try { return eligible(state,cmd); } catch { return false; }
}

/** Older requests still have to match the current session, raid and revision. */
export class RecentRequestIds extends Set<string> {
  override add(id: string) {
    super.add(id);
    if (this.size > 64) this.delete(this.values().next().value!);
    return this;
  }
}

/** The simulation supplies the current state and the sole trusted apply port. */
export class CommandGate {
  private readonly applied = new RecentRequestIds();
  private lastSettlementId?: string;
  get retainedRequestCount() { return this.applied.size; }
  constructor(private readonly read: () => AuthorizationState, private readonly apply: (cmd: Command) => Receipt) {}
  dispatch(cmd: Command): Receipt {
    const state = this.read();
    const rejected = { requestId: cmd?.requestId ?? '', revision: state.save?.revision ?? 0, ok: false, reason: '请求已过期或当前状态不允许' };
    if (!authorizeCommand(state,cmd)) return rejected;
    const settled = state.save?.lastSettlement?.raidId;
    if (this.lastSettlementId !== settled) {
      this.applied.clear();
      this.lastSettlementId = settled;
    }
    if (!inspect.includes(cmd.kind)) {
      if (cmd.kind !== 'retry' && this.applied.has(cmd.requestId)) return rejected;
      this.applied.add(cmd.requestId);
    }
    return this.apply(structuredClone(cmd));
  }
}
