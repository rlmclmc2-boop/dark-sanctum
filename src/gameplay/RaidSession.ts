import { BOSS_DEFS, CLASS_DEFS, DUO_BOONS, ENEMY_DEFS, MODULE_BY_ID } from '../data';
import {
  bagUsed, blinkDestination, checkEquipment, collectXp, compileLinks, computeStats, createArenaLayout, createRaidPortalTracker,
  ensure, planRaidEquipmentChange, recordRaidDeathCause, resolveEntityHit, rollLevelUpOffer, type AuthorizationState,
  type Compilation, type RaidEquipmentAction, type RaidPortalProgress, type RaidSimulationFrame,
} from '../systems';
import type {
  CombatEntity, DamageType, EnemyTier, EquipmentItem, FloatingTextEvent, LevelUpOfferView, PickupNotice, ProjectileOwner, RenderEntitySnapshot,
  RenderVfxEvent, SaveDataV2, SpellLink, StatBonuses, V2EnginePorts, Vec2, VolatileRaid, WorldSnapshot,
} from '../types/game';
import { HordeDirector } from './HordeDirector';
import { equipmentNotice, RaidLoot, type GroundDrop } from './RaidLoot';
import { RandomStreams } from './RandomStreams';
import { SpatialIndex } from './SpatialIndex';
import { SpellVM } from './SpellVM';
import type { TutorialDirector } from './TutorialDirector';

const blink = CLASS_DEFS['hero-4'].blink;
const damageWindowSeconds = 5;
const statLabels = { spellPower: '法强', maxHp: '生命上限', elementalMastery: '元素精通', armor: '护甲' };
type Acquisition = Omit<PickupNotice, 'seq' | 'tick' | 'sessionId' | 'raidId' | 'bagUsed' | 'bagCapacity'>;
type Damage = NonNullable<ReturnType<typeof resolveEntityHit>>;
export type RaidPresentation = Pick<V2EnginePorts, 'emitFloatingText' | 'emitVfx'> & {
  audio?: {
    playSfx(id: string): void;
    playUi?(id: string): void;
    playCue?(cue: string, opts?: { pan?: number; intensity?: number }): void;
    setAmbientArena?(arena: string | null): void;
  };
};

function actor(uid: string, kind: 'player' | 'pet', hp: number, armor: number): CombatEntity {
  return { uid, kind, ownerId: 'hero-4', alive: true, faction: 'ally', targetable: kind === 'player',
    hp, maxHp: hp, armor, radius: kind === 'player' ? 0.38 : 0.22, shield: 0, spawnTick: 0,
    positionXZ: { x: 0, z: 0 }, targetUid: null, statuses: [], aura: {},
    resists: { physical: 0, fire: 0, ice: 0, water: 0, lightning: 0, dark: 0, poison: 0, arcane: 0 } };
}

export class RaidSession {
  readonly layout;
  readonly index;
  readonly player: CombatEntity;
  readonly loot: RaidLoot;
  readonly horde: HordeDirector;
  readonly vm: SpellVM;
  readonly streams: RandomStreams;
  readonly bonuses: StatBonuses = {};
  private readonly pet: CombatEntity;
  private readonly trackPortal;
  private readonly flashes = new Map<string, { end: number; peak: number; len: number }>();
  private readonly flashOf = (uid: string) => this.flashAmount(uid, this.run.tick);
  private readonly statsSource;
  private readonly killWindow: number[] = [];
  private lastMultikillTick = -60;
  private lastBossUid: string | null = null;
  private pendingPlayerHurt: { source?: Vec2; scale: number } | null = null;
  private direction = { x: 0, z: 0 };
  private lastMoveDir = { x: 0, z: -1 };
  private pendingBlink?: Vec2;
  private invulnerableUntil = 0;
  private veilReady = 0;
  private shieldUntil = 0;
  private rechargeAt = 0;
  private floatSerial = 0;
  private yaw = 0;
  private aimYaw = 0;
  private readonly damageLog: { tick: number; cause: string; amount: number; lethal: boolean }[] = [];
  private pickupSerial = 0;
  private pickups: PickupNotice[] = [];
  private publishedPickups?: readonly PickupNotice[];
  blinkRejectedTick?: number;
  blinkRejectReason?: 'no_charge' | 'blocked';

  get bodyYaw() { return this.yaw; }
  private moving = false;
  private portal: RaidPortalProgress | null = null;
  private lastPortal = false;
  private lastCanFinish?: boolean;
  private castUntil = 0;
  stats: ReturnType<typeof computeStats>;
  offer: LevelUpOfferView | null = null;
  urgent = true;

  constructor(public save: SaveDataV2, public run: VolatileRaid, private readonly tutorial: TutorialDirector,
    private readonly engine?: RaidPresentation, private readonly sessionId = run.raidId) {
    const raid = save.activeRaid!;
    this.layout = createArenaLayout(raid.arena);
    this.index = new SpatialIndex(this.layout);
    this.statsSource = { petId: raid.petId, meta: save.permanent.meta, bonuses: this.bonuses,
      bringIn: new Set(raid.bringIn.map(b => b.item.uid)) };
    this.stats = computeStats({ ...this.inputs(), level: run.level });
    this.player = actor('hero-4', 'player', run.hp, this.stats.combat.armor);
    this.player.maxHp = this.stats.combat.maxHp;
    this.player.positionXZ = { ...this.layout.spawn };
    this.index.upsert(this.player);
    this.pet = actor(raid.petId, 'pet', 1, 0);
    this.streams = new RandomStreams(raid.seed);
    this.loot = new RaidLoot(this.index, this.streams.loot());
    this.pet.positionXZ = this.loot.petPosition;
    this.trackPortal = createRaidPortalTracker(save);
    this.horde = new HordeDirector({
      layout: this.layout, torment: raid.torment, player: this.player, index: this.index, rng: this.streams.stream('map'),
      onDrop: (source, position) => {
        if (!this.loot.drop(this.save, this.run, source, position)) return;
        if (source.source === 'chest') this.engine?.audio?.playSfx('sfx_chest_open');
        const dropped = this.loot.history.at(-1)?.bundle.items;
        if (dropped?.some(item => item.rarity === 'rainbow')) {
          this.engine?.audio?.playCue?.('drop_rainbow', { pan: this.panFor(position) });
        } else if (dropped?.some(item => item.rarity === 'gold')) {
          this.engine?.audio?.playCue?.('drop_gold', { pan: this.panFor(position) });
        }
        if (source.playerKill) this.tutorial.record('kill');
      },
      onWarning: () => { this.urgent = true; },
      emitVfx: event => this.engine?.emitVfx(event),
      onBreak: (target, recipeLabel) => {
        this.flash(target.uid, 14, 1.15);
        this.text(target, 'break', 0, 0, null, false, 0, { recipeLabel });
        this.effect(target.kind === 'part' ? 'boss_part_break' : 'poise_break', target.positionXZ);
      },
      hit: (owner, target, raw, type, area, source, cause) => this.hit(owner, target, raw, type, area, source, cause),
      shoot: shot => this.vm.shootEnemy(shot), rain: (target, fieldId) => this.vm.acidRain(target, fieldId),
    });
    this.vm = new SpellVM({
      run: () => this.run, player: this.player, index: this.index, layout: this.layout,
      stats: () => this.stats.combat, rules: () => this.stats.rules, researched: !!save.permanent.meta.duo,
      enemies: () => this.horde.entities,
      tier: unit => unit.kind === 'part' ? 'boss' : (unit as CombatEntity & { tier: EnemyTier }).tier,
      critRng: this.streams.stream('critical'), triggerRng: this.streams.stream('trigger'),
      onDamage: (unit, owner, damage, critical, type, source) => this.damage(unit, owner, damage, critical, type, source),
      onHostileHit: (owner, unit, raw, type, source, cause) =>
        this.horde.ai.projectileLoss(owner, this.hit(owner, unit, raw, type, false, source, cause)),
      onPoise: (unit, amount, until) => this.horde.poise(unit, amount, this.run.tick, until),
      onHeal: amount => this.text(this.player, 'heal', 2, amount),
      onReaction: (unit, reaction, amplification, attackType) => {
        const amp = amplification.toFixed(1);
        const map: Record<string, [string, DamageType]> = {
          vaporize: ['蒸发 ×' + amp, attackType === 'fire' || attackType === 'water' ? attackType : 'water'],
          melt: ['融化 ×' + amp, 'fire'],
          melt_shatter: ['碎冰 融化 ×' + amp, 'fire'],
          freeze: [unit.kind === 'boss' || unit.kind === 'part' ? '冻结转易伤' : '冻结', 'ice'],
          shatter: ['碎冰', 'ice'],
          electro_charged: ['感电连锁', 'lightning'],
          overload: ['超载爆炸', 'fire'],
          superconduct: ['超导破甲', 'ice'],
        };
        const entry = map[reaction];
        if (entry) {
          this.text(unit, 'reaction', 1, 0, entry[1], false, 0, { recipeLabel: entry[0] }, 0.55);
          this.engine?.audio?.playCue?.('reaction_' + reaction, { pan: this.panFor(unit.positionXZ) });
        }
      },
      onElectroPulse: origin => this.engine?.audio?.playCue?.('reaction_electro', { pan: this.panFor(origin) }),
      onTriune: (unit, recipeLabel) => this.text(unit, 'triune', 0, 0, null, false, 0, { recipeLabel }),
      onFusion: unit => {
        this.text(unit, 'fusion', 0, 0);
        this.urgent = true;
      },
      onCast: dir => {
        this.castUntil = this.run.tick + 12;
        this.aimYaw = Math.atan2(dir.x, dir.z);
        this.effect('cast', this.player.positionXZ);
      },
      emitVfx: event => this.engine?.emitVfx(event),
    });
    this.engine?.audio?.setAmbientArena?.(raid.arena);
  }

  private panFor(at?: Vec2): number {
    if (!at) return 0;
    return Math.max(-0.6, Math.min(0.6, (at.x - this.player.positionXZ.x) / 14));
  }

  private flash(uid: string, len: number, peak: number) {
    const end = this.run.tick + len;
    const prev = this.flashes.get(uid);
    if (!prev || end > prev.end || peak > prev.peak) {
      this.flashes.set(uid, { end: Math.max(prev?.end ?? 0, end), peak: Math.max(prev?.peak ?? 0, peak), len });
    }
  }

  private flashAmount(uid: string, tick: number): number {
    const entry = this.flashes.get(uid);
    if (!entry || entry.end <= tick) return 0;
    return Math.min(1, entry.peak * (entry.end - tick) / entry.len);
  }

  private inputs() {
    const raid = this.save.activeRaid!;
    const { selected } = checkEquipment(this.run.equipped, [...this.run.items, ...raid.bringIn.map(e => e.item),
      ...raid.protected.filter(e => e.reason === 'soul').map(e => e.item)]);
    return { ...this.statsSource, equipment: selected };
  }

  private recalculate(compilation?: Compilation) {
    this.stats = computeStats({ ...this.inputs(), level: this.run.level });
    const { maxHp, armor } = this.stats.combat;
    this.run.hp = Math.min(maxHp, this.run.hp);
    Object.assign(this.player, { maxHp, armor, hp: this.run.hp });
    this.vm.recompile(compilation);
  }

  equipment(state: AuthorizationState, action: RaidEquipmentAction) {
    const plan = planRaidEquipmentChange(state, action);
    this.run = plan.run;
    this.recalculate(plan.compilation);
  }

  edit(links: SpellLink[]) {
    const owned = [...this.run.links.flatMap(link => link.slots), ...this.run.pool];
    const compiled = compileLinks(links, this.stats.rules, { capacities: this.run.links.map(l => l.capacity),
      owned, previous: this.vm.compiled, stats: this.stats.combat });
    ensure(compiled.ok, '法阵未更改，请检查各格搭配');
    const used = new Set(links.flatMap(l => l.slots.map(m => m.uid)));
    this.run.links = links;
    this.run.pool = owned.filter(m => !used.has(m.uid));
    this.vm.recompile(compiled);
    this.tutorial.record('links');
  }

  private acquired(event: Acquisition) {
    this.pickups.push(Object.freeze({ ...event, sessionId: this.sessionId, raidId: this.run.raidId,
      tick: this.run.tick, seq: ++this.pickupSerial, bagUsed: this.bagUsed, bagCapacity: this.stats.utility.bagCapacity }));
    this.publishedPickups = undefined;
    this.urgent = true;
  }

  get bagUsed() { return bagUsed(this.save.activeRaid!, this.run); }

  get pickupFeed(): readonly PickupNotice[] {
    if (!this.publishedPickups) {
      // Keep protected items for this whole raid and never split a frame's batch (at most five ticks).
      const cutoff = this.pickups.length - 64;
      if (cutoff > 0) this.pickups = this.pickups.filter((entry, index) =>
        index >= cutoff || entry.protection === 'soul' || entry.tick >= this.run.tick - 5);
      this.publishedPickups = Object.freeze(this.pickups.slice());
    }
    return this.publishedPickups;
  }

  equipmentAcquired(item: EquipmentItem, protection: 'soul' | 'volatile', swapped: boolean, requestId?: string) {
    this.acquired({ kind: 'equipment', ...equipmentNotice(item), protection,
      source: swapped ? 'swap' : this.loot.lastCollector, requestId });
  }

  collectLoose(drop: Exclude<GroundDrop, { kind: 'equipment' }>) {
    if (!this.loot.collectLoose(this.run, drop, base => this.addXp(base))) return false;
    if (drop.kind === 'module') this.acquired({ kind: 'module', source: this.loot.lastCollector,
      uid: drop.module.uid, displayId: drop.module.id, label: MODULE_BY_ID[drop.module.id].name });
    const colorMap: Record<typeof drop.kind, number> = {
      xp: 0x63e3db, gold: 0xf6d783, shards: 0x50c7ff, crystals: 0xc96dff, module: 0x5cd68d,
    };
    const color = colorMap[drop.kind];
    if (this.loot.lastCollector === 'pet') {
      this.engine?.emitVfx({
        kind: 'loot_magnet', x: drop.position.x, y: 0.25, z: drop.position.z, yaw: 0, radius: 0.35,
        endX: this.pet.positionXZ.x, endZ: this.pet.positionXZ.z, element: null, color,
        scale: 0.85, duration: 0.16, label: drop.kind,
      });
      this.engine?.emitVfx({
        kind: 'loot_magnet', x: this.pet.positionXZ.x, y: 0.55, z: this.pet.positionXZ.z, yaw: 0, radius: 0.4,
        endX: this.player.positionXZ.x, endZ: this.player.positionXZ.z, element: null, color,
        scale: 1, duration: 0.24, label: drop.kind,
      });
    } else {
      this.engine?.emitVfx({
        kind: 'loot_magnet', x: drop.position.x, y: 0.25, z: drop.position.z, yaw: 0, radius: 0.4,
        endX: this.player.positionXZ.x, endZ: this.player.positionXZ.z, element: null, color,
        scale: 1, duration: 0.24, label: drop.kind,
      });
    }
    const pan = this.panFor(drop.position);
    if (drop.kind === 'gold') this.engine?.audio?.playSfx('sfx_gold_collect');
    else if (drop.kind === 'xp') this.engine?.audio?.playCue?.('xp_pickup', { pan });
    else if (drop.kind === 'shards') this.engine?.audio?.playCue?.('shard_pickup', { pan });
    else if (drop.kind === 'crystals') this.engine?.audio?.playCue?.('crystal_pickup', { pan });
    else if (drop.kind === 'module') this.engine?.audio?.playCue?.('module_pickup', { pan });
    return true;
  }

  addXp(base: number) {
    const { run, choices } = collectXp(this.run, base, this.stats.utility.xpGain, this.inputs());
    this.run = run;
    if (choices.length) this.recalculate();
  }

  roll(refresh?: 'ban' | 'reroll', index = 0) {
    const page = rollLevelUpOffer(this.run, this.save.permanent.meta, this.vm.compiled, this.streams.stream('upgrade'),
      refresh ? { kind: refresh, index, offer: this.offer! } : undefined);
    this.run = page.run;
    this.offer = page.offer;
  }

  choose(index: number, requestId: string) {
    const offer = this.offer!, choice = offer.choices[index];
    const uid = 'upgrade:' + offer.offerId;
    const before = this.stats.combat;
    let displayId: string, label: string;
    switch (choice.kind) {
      case 'stat':
        displayId = choice.stat;
        label = statLabels[choice.stat];
        this.bonuses[choice.stat] = (this.bonuses[choice.stat] ?? 0) + choice.value;
        if (choice.stat === 'maxHp') this.run.hp += choice.value;
        break;
      case 'duo':
        this.run.duos.push(choice.id);
        displayId = choice.id;
        label = DUO_BOONS.find(duo => duo.id === choice.id)!.name;
        break;
      case 'expand':
        displayId = 'chain:' + choice.chain;
        this.run.links[choice.chain].capacity++;
        label = `第 ${choice.chain + 1} 链已扩至 ${this.run.links[choice.chain].capacity} 格`;
        break;
      case 'module':
        this.run.pool.push({ id: choice.id, uid });
        displayId = choice.id;
        label = MODULE_BY_ID[choice.id].name;
        break;
    }
    this.run.pendingChoices.shift();
    this.offer = null;
    this.recalculate();
    if (choice.kind === 'stat') label += ` ${Math.round(before[choice.stat])} → ${Math.round(this.stats.combat[choice.stat])}`;
    this.acquired({ kind: choice.kind, uid, displayId, label, requestId, source: 'levelUp' });
  }

  private text(target: CombatEntity, kind: FloatingTextEvent['kind'], tier: FloatingTextEvent['tier'],
    amount: number, type: DamageType | null = null, critical = false, absorbed = 0,
    metadata?: Pick<FloatingTextEvent, 'recipeLabel' | 'sourceX' | 'sourceZ'>, yOffset = 0) {
    this.engine?.emitFloatingText({ id: this.run.raidId + ':' + ++this.floatSerial, targetUid: target.uid,
      kind, tier, damageType: type, amount, ...target.positionXZ, y: (target.kind === 'boss' ? 4.3 : 1.9) + yOffset,
      isCrit: critical, isKill: !target.alive, absorbed, ...metadata });
  }

  private effect(kind: string, at: Vec2, end?: Vec2) {
    const isCast = kind === 'cast';
    const event: RenderVfxEvent = { kind, ...at, y: 0.1, yaw: isCast ? this.aimYaw : this.yaw, radius: 1.4,
      endX: end?.x ?? null, endZ: end?.z ?? null, element: isCast ? null : 'arcane', color: isCast ? 0xe8a848 : 0xb897ff,
      scale: 1, duration: 0.32, label: null };
    this.engine?.emitVfx(event);
  }

  private damage(unit: CombatEntity, owner: ProjectileOwner, hit: Damage, critical: boolean, type: DamageType,
    source?: Vec2, cause?: string) {
    if (hit.absorbed) this.text(unit, 'shield', 2, hit.absorbed, type, false, hit.absorbed);
    if (hit.loss) this.text(unit, 'damage', critical ? 1 : 3, hit.loss, type, critical, 0,
      source && { sourceX: source.x, sourceZ: source.z });
    if (hit.loss || hit.absorbed) {
      const heavy = critical || hit.loss >= unit.maxHp * 0.25;
      this.flash(unit.uid, heavy ? 9 : 5, heavy ? 1.0 : 0.72);
      if (unit === this.player || unit.kind === 'boss' || unit.kind === 'part') {
        this.urgent = true;
      }
    }
    if (hit.killed && unit.faction === 'enemy') {
      this.horde.killed(unit, owner.faction === 'ally', this.run.tick);
      if (unit.kind === 'boss') {
        this.text(unit, 'break', 0, 0, null, false, 0, { recipeLabel: owner.faction === 'ally' ? '击败首领' : '首领倒下' });
        this.engine?.audio?.playCue?.('boss_defeat', { pan: this.panFor(unit.positionXZ) });
      }
      this.killWindow.push(this.run.tick);
      while (this.killWindow.length && this.killWindow[0] <= this.run.tick - 30) this.killWindow.shift();
      if (this.killWindow.length >= 5 && this.run.tick - this.lastMultikillTick >= 30) {
        this.lastMultikillTick = this.run.tick;
        this.engine?.audio?.playCue?.('multikill_burst', { pan: this.panFor(unit.positionXZ) });
      }
    }
    if (unit === this.player) {
      if (hit.loss) {
        const caster = this.horde.entities.find(enemy => enemy.uid === owner.casterId);
        const def = caster && (caster.kind === 'boss' ? BOSS_DEFS[caster.templateId as keyof typeof BOSS_DEFS]
          : ENEMY_DEFS[caster.templateId as keyof typeof ENEMY_DEFS]);
        this.damageLog.push({ tick: this.run.tick, cause: cause || def?.name || '未知来源', amount: hit.loss, lethal: hit.killed });
        const scale = Math.min(1, (hit.loss / Math.max(1, unit.maxHp)) * 3);
        this.pendingPlayerHurt = { source, scale: Math.max(this.pendingPlayerHurt?.scale ?? 0, scale) };
        this.engine?.audio?.playCue?.('player_hurt', { pan: this.panFor(source), intensity: scale });
      }
      this.run.hp = unit.hp;
      this.run.shield = unit.shield;
      if (!hit.killed && hit.loss) this.vm.hurt(hit.loss, unit.maxHp);
    }
  }

  private hit(owner: ProjectileOwner, target: CombatEntity, raw: number, type: DamageType, area: boolean, source?: Vec2, cause?: string) {
    const tick = this.run.tick;
    if (target === this.player && tick < this.invulnerableUntil) {
      if (owner.faction === 'enemy' && owner.kind !== 'environment' && raw > 0 &&
        this.stats.rules.leg_veil && tick >= this.veilReady) {
        this.run.shield = target.shield = Math.max(target.shield, target.maxHp * 0.18);
        this.shieldUntil = tick + 180;
        this.veilReady = tick + 360;
        this.effect('shield', target.positionXZ);
        this.urgent = true;
      }
      return 0;
    }
    const hit = resolveEntityHit(owner, target, raw, type, { area });
    if (!hit) return 0;
    Object.assign(target, hit.target);
    this.damage(target, owner, hit, false, type, source ?? this.index.get(owner.casterId)?.positionXZ, cause);
    return hit.loss;
  }

  move(x: number, z: number) {
    const scale = Math.max(1, Math.hypot(x, z));
    this.direction = { x: x / scale, z: z / scale };
    if (x || z) this.lastMoveDir = this.direction;
  }

  rejectBlink(reason: NonNullable<RaidSession['blinkRejectReason']>) {
    this.blinkRejectedTick = this.run.tick;
    this.blinkRejectReason = reason;
    this.urgent = true;
    this.engine?.audio?.playCue?.('blink_reject');
  }

  queueBlink() {
    if (!this.run.blinkCharges) {
      this.rejectBlink('no_charge');
      throw new RangeError('闪现正在充能');
    }
    const to = blinkDestination(this.layout, this.player.positionXZ, this.player.radius, this.direction, this.lastMoveDir);
    if (!to) this.rejectBlink('blocked');
    ensure(!this.pendingBlink && to, '前方受阻或上次闪现尚未结束');
    this.pendingBlink = to;
  }

  clearInput() {
    this.direction = { x: 0, z: 0 };
    this.pendingBlink = undefined;
  }

  private movement(tick: number) {
    const p = this.player;
    const statuses = p.statuses;
    if (statuses.length) {
      let w = 0;
      for (let i = 0; i < statuses.length; i++) {
        if (statuses[i].expiry > tick) {
          if (w !== i) statuses[w] = statuses[i];
          w++;
        }
      }
      if (w !== statuses.length) statuses.length = w;
    }
    if (this.shieldUntil && tick >= this.shieldUntil) this.run.shield = p.shield = this.shieldUntil = 0;
    if (this.rechargeAt && tick >= this.rechargeAt) {
      this.rechargeAt = ++this.run.blinkCharges < blink.charges ? tick + blink.rechargeTicks : 0;
      this.urgent = true;
      this.engine?.emitVfx({
        kind: 'blink_ready', x: p.positionXZ.x, y: 0.2, z: p.positionXZ.z, yaw: this.yaw, radius: 0.9,
        endX: null, endZ: null, element: 'arcane', color: 0xc69c58, scale: 1, duration: 0.26, label: null,
      });
      this.engine?.audio?.playCue?.('blink_ready');
    }
    this.moving = false;
    if (this.pendingBlink) {
      const start = p.positionXZ;
      p.positionXZ = this.pendingBlink;
      this.index.movement.set(p.uid, 'blink');
      this.pendingBlink = undefined;
      this.index.upsert(p);
      this.invulnerableUntil = tick + blink.invulnerableTicks;
      if (!this.rechargeAt) this.rechargeAt = tick + blink.rechargeTicks;
      this.run.blinkCharges--;
      this.vm.blink(start, p.positionXZ);
      this.effect('blink', start, p.positionXZ);
      this.tutorial.record('blink');
      this.urgent = true;
    }
    const { x, z } = this.direction;
    if ((!x && !z) || p.statuses.some(s => s.kind === 'root' || s.kind === 'frozen')) return;
    const slow = p.statuses.reduce((v, s) => s.kind === 'slow' ? Math.max(s.amount, v) : v, 0);
    const step = this.stats.combat.moveSpeed * Math.max(0, 1 - slow) / 60;
    const from = p.positionXZ;
    const intended = { x: from.x + x * step, z: from.z + z * step };
    const to = this.index.movement.get(p.uid) === 'blink'
      ? this.index.clip(from, intended, p.radius) : this.index.slide(from, intended, p.radius);
    this.moving = from.x !== to.x || from.z !== to.z;
    if (this.moving) {
      if (!this.index.movement.has(p.uid)) this.index.movement.set(p.uid, 'walk');
      this.tutorial.record('move');
    }
    p.positionXZ = to;
    this.yaw = Math.atan2(x, z);
    this.index.upsert(p);
  }

  combatTick() {
    const tick = ++this.run.tick;
    for (const [id, entry] of this.flashes) if (entry.end <= tick) this.flashes.delete(id);
    this.index.movement.clear();
    while (this.damageLog[0]?.tick <= tick - damageWindowSeconds * 60) this.damageLog.shift();
    this.vm.beginTick();
    this.movement(tick);
    this.horde.spawn(tick);
    const boss = this.horde.activeBossInfo();
    if (boss && boss.uid !== this.lastBossUid) {
      this.lastBossUid = boss.uid;
      this.engine?.audio?.playCue?.('boss_spawn_' + boss.bossId);
    }
    this.horde.step(tick);
    this.vm.step();
    this.horde.finish(tick);
    if (this.pendingPlayerHurt) {
      const hurt = this.pendingPlayerHurt;
      this.pendingPlayerHurt = null;
      this.engine?.emitVfx({
        kind: 'player_hurt', x: this.player.positionXZ.x, y: 0.9, z: this.player.positionXZ.z, yaw: this.yaw,
        radius: 1.2, endX: hurt.source?.x ?? null, endZ: hurt.source?.z ?? null, element: null,
        color: 0xd93829, scale: hurt.scale, duration: 0.26, label: null,
      });
    }
    this.run.hp = this.player.hp;
    this.run.shield = this.player.shield;
    if (!this.player.alive || this.run.hp <= 0) {
      recordRaidDeathCause(this.run, this.damageLog.find(entry => entry.lethal)?.cause ?? '未知来源');
      return false;
    }
    if (this.player.hp / Math.max(1, this.player.maxHp) <= 0.25 && tick % 54 === 0) {
      this.engine?.audio?.playCue?.('low_hp_pulse');
    }
    this.vm.finishTick();
    if (this.run.progress.reactions) this.tutorial.record('reaction');
    return true;
  }

  combatRecap() {
    const { reactions, peakReaction, allBossesDefeated } = this.run.progress;
    const totals = new Map<string, number>();
    if (!this.player.alive) for (const { cause, amount } of this.damageLog)
      totals.set(cause, (totals.get(cause) ?? 0) + amount);
    const recentDamage = Array.from(totals, ([source, amount]) => ({ source, amount })).sort((a, b) => b.amount - a.amount);
    return { reactions, peakReaction, allBossesDefeated: [...allBossesDefeated], recentDamage, damageWindowSeconds };
  }

  get defendingPortal() { return (this.portal?.heldTicks ?? 0) > 0; }

  advancePortal() {
    const wasDefending = this.defendingPortal;
    this.portal = this.trackPortal(this.run.tick, this.player.positionXZ, this.layout.extraction, !this.player.alive);
    const active = !!this.layout.extraction;
    if (!this.lastPortal && active && this.layout.extraction) {
      this.engine?.audio?.playCue?.('portal_open', { pan: this.panFor(this.layout.extraction) });
    }
    if (active && this.layout.extraction && this.portal && this.portal.heldTicks > 0 && this.portal.heldTicks % 30 === 0) {
      const progress = Math.min(1, this.portal.heldTicks / Math.max(1, this.stats.utility.extractionTicks));
      this.engine?.emitVfx({
        kind: 'portal_tick', fieldId: this.horde.portalFieldId,
        x: this.layout.extraction.x, y: 0.2, z: this.layout.extraction.z, yaw: 0,
        radius: this.layout.extraction.radius, endX: null, endZ: null, element: 'arcane',
        color: 0x63e3db, scale: progress, duration: 0.28, label: null,
      });
      this.engine?.audio?.playCue?.('portal_tick', { intensity: progress, pan: this.panFor(this.layout.extraction) });
    }
    const canFinish = active ? this.portalView.canFinish : undefined;
    if (active !== this.lastPortal || canFinish !== this.lastCanFinish || wasDefending !== this.defendingPortal) this.urgent = true;
    this.lastCanFinish = canFinish;
    this.lastPortal = active;
    return this.portal?.complete ?? false;
  }

  simulation(phase: RaidSimulationFrame['phase'], pickup?: Extract<GroundDrop, { kind: 'equipment' }>): RaidSimulationFrame {
    return { phase, run: this.run, playerDead: !this.player.alive, player: this.player.positionXZ,
      portal: this.portal, pickup: pickup ?? null, drops: this.loot.history };
  }

  get cooldowns() {
    const list = [...this.vm.cooldowns];
    if (this.rechargeAt) list.push({ uid: 'blink', start: this.rechargeAt - blink.rechargeTicks, end: this.rechargeAt });
    return list;
  }

  get portalView() {
    return this.horde.portal(this.run.tick, this.portal?.heldTicks ?? 0, this.stats.utility.extractionTicks);
  }

  private ally(unit: CombatEntity, assetId: string, height: number, yaw: number,
    animState: RenderEntitySnapshot['animState']): RenderEntitySnapshot {
    const tick = this.run.tick;
    const flash = this.flashAmount(unit.uid, tick);
    return { uid: unit.uid, kind: unit.kind, faction: unit.faction, assetId, height, yaw, radius: unit.radius,
      x: unit.positionXZ.x, z: unit.positionXZ.z, hpRatio: unit.hp / unit.maxHp, shieldRatio: unit.shield / unit.maxHp,
      animState: flash && !(unit === this.player && this.moving) ? 'hit' : animState,
      animPhase: (tick - unit.spawnTick) % 60 / 60,
      hitFlash: flash, freezeTint: 0, ditherFade: 0, isElite: false, eliteTint: null,
      bossUid: null, partUid: null, poiseRatio: null,
      moveReason: unit.spawnTick === tick ? 'spawn' : this.index.movement.get(unit.uid) };
  }

  world(): WorldSnapshot {
    const { tick } = this.run;
    const entities = this.horde.renderEntities(tick, this.flashOf);
    if (!this.loot.petGone(this.save)) {
      const pet = this.ally(this.pet, this.pet.uid, 0.9, this.loot.petYaw, this.loot.petMoving ? 'move' : 'idle');
      entities.push(this.loot.petMoving ? { ...pet, moveReason: 'walk' } : pet);
    }
    for (const m of this.vm.minions.entities) if (m.alive) entities.push({
      ...this.ally(m, m.assetId, m.height, m.yaw, m.animState),
      attackEventId: m.attackEventId,
      attackerAims: m.kind === 'colossus' ? m.attackers.map(a => {
        const target = a.targetUid ? this.index.get(a.targetUid) : undefined;
        const firing = tick < (a.firingUntil ?? 0);
        const yaw = target && !firing ? Math.atan2(target.positionXZ.x - m.positionXZ.x, target.positionXZ.z - m.positionXZ.z)
          : a.aimYaw ?? m.yaw;
        return { uid: a.uid, yaw, firing };
      }) : undefined,
    });
    const chests = this.horde.chestEffects();
    const vmEffects = this.vm.activeEffects;
    return {
      tick, arena: this.layout.id, torment: this.save.activeRaid!.torment,
      player: { ...this.ally(this.player, 'hero-4', 1.85, this.yaw,
        this.moving ? 'move' : tick < this.castUntil ? 'attack' : 'idle'), aimYaw: this.aimYaw },
      entities, projectiles: this.vm.projectiles, telegraphs: this.horde.telegraphs(tick),
      lootDrops: this.loot.snapshots(this.player.positionXZ), portal: this.portalView, bossHud: this.horde.bossHud(),
      activeEffects: chests.length ? [...vmEffects, ...chests] : vmEffects, ambientEvent: this.horde.ambientEvent(tick),
    };
  }
}
