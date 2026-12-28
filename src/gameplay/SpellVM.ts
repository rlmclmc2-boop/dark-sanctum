import { DUO_BOONS } from '../data';
import {
  bindingStillValid, compileLinks, distanceSquaredXZ, duoEligible, echoSource, EventQueue,
  forkCast, retimeCooldown, rootCooldownTicks, terminateProjectile, triggerBatch, triggerTicks,
  type admitProjectile, type BoundSegment, type CombatProjectile, type Compilation, type TriggerBinding,
} from '../systems';
import type {
  CastFlags, CastIdentity, CombatEntity, CombatStats, DamageType, DuoId, ProjectileOwner,
  ReactionPacket, RenderProjectileSnapshot, RenderVfxEvent, Vec2,
} from '../types/game';
import { colorOf, CombatEngine, direction, effect, isEnemy,
  type Attack, type CombatPorts, type CombatSignal } from './CombatEngine';
import { MinionSystem, type MinionAttack, type MinionContext } from './MinionSystem';

export interface SpellVMOptions extends CombatPorts {
  researched: boolean;
  stats: () => CombatStats;
  enemies: () => readonly CombatEntity[];
  triggerRng: () => number;
  onHostileHit: (owner: ProjectileOwner, unit: CombatEntity, raw: number, type: DamageType, source: Vec2, cause?: string) => void;
  onFusion?: (unit: CombatEntity) => void;
  onCast?: (dir: Vec2) => void;
}

type ShotData = { attack: Attack; wave: Set<string>; effectId: string; card?: DuoId };
type Echo = { segment: BoundSegment; point: Vec2; attack: Attack };
type Action =
  | { kind: 'trigger'; binding: TriggerBinding; count: number; point: Vec2; dir: Vec2 }
  | { kind: 'echo'; echo: Echo }
  | { kind: 'split'; shots: { shot: CombatProjectile; data: ShotData }[] }
  | { kind: 'micro' }
  | { kind: 'duo'; id: DuoId; generation: number; point: Vec2; dir: Vec2; attack: Attack; packet?: ReactionPacket };
type Cooldown = { start: number; end: number };
type Field = {
  kind: 'pulse' | 'rain' | 'orbit' | 'gravity' | 'pool';
  attack: Attack;
  point: Vec2;
  dir: Vec2;
  radius: number;
  start: number;
  next: number;
  period: number;
  remaining: number;
  segment?: BoundSegment;
  follow?: boolean;
  locks?: Map<string, number>;
};
type Shadow = Echo & { start: number };
const turn = 2 * Math.PI;
const orbitPhase = (tick: number, rotationsPerSecond: number) => tick / 60 * turn * rotationsPerSecond;
const upward = { x: 0, z: -1 };
const rotate = (v: Vec2, angle: number): Vec2 => ({
  x: v.x * Math.cos(angle) - v.z * Math.sin(angle),
  z: v.x * Math.sin(angle) + v.z * Math.cos(angle),
});
const advance = (p: Vec2, v: Vec2, distance: number): Vec2 => ({
  x: p.x + v.x * distance, z: p.z + v.z * distance,
});
const maskOf = (id: DuoId) => 1 << DUO_BOONS.findIndex(card => card.id === id);
type HostileShot = CombatProjectile & { sourcePoint?: Vec2; cause?: string };
const scaleRadius = (radius: number, stats: CombatStats, seg: BoundSegment) =>
  radius * Math.sqrt(1 + stats.areaBonus) * Math.max(0.2, 1 + seg.radiusBonus);
const identity = (cast: CastIdentity): CastIdentity => {
  const { rootCastId, castId, ownerId, sourceId, casterId, depth, originFlags, chainId, segmentId } = cast;
  return { rootCastId, castId, ownerId, sourceId, casterId, depth, originFlags, chainId, segmentId };
};
const shotPriority = (shot: CombatProjectile) =>
  shot.owner.faction === 'enemy' ? 3 : shot.cast.originFlags.isSecondary ? 0 : shot.cast.originFlags.isEcho ? 1 : 2;

/** One instance per raid. All delays use the simulation clock; presentation has no callback into attacks. */
export class SpellVM {
  readonly minions = new MinionSystem();
  private readonly combat: CombatEngine;
  private readonly queue = new EventQueue<Action>();
  private readonly timers = new Map<string, Cooldown>();
  private readonly lost = new Map<string, number>();
  private readonly invalidBindings = new WeakSet<TriggerBinding>();
  private readonly active = new Set<DuoId>();
  private readonly generations = new Map<DuoId, number>();
  private readonly fields: Field[] = [];
  private readonly shadows: Shadow[] = [];
  private readonly shotData = new Map<string, ShotData>();
  private readonly shotUids = new Set<string>();
  private readonly shotIter: CombatProjectile[] = [];
  private readonly fieldIter: Field[] = [];
  private readonly fieldWaves = new Map<string, Set<string>>();
  private readonly pooledSet = new Set<string>();
  private readonly cachedMinionCtx: MinionContext;
  private readonly onMinionAttack = (attack: MinionAttack) => this.minionAttack(attack);
  private shots: CombatProjectile[] = [];
  private rainCast?: CastIdentity;
  private clipped = 0;
  private serial = 0;
  private shotSerial = 0;
  private eclipse = 0;
  private crownReady = 0;
  private resonanceReady = 0;
  private legion = { stacks: 0, until: 0 };
  private links: Compilation;
  private lastStep = -1;
  readonly evictions: NonNullable<ReturnType<typeof admitProjectile>['eviction']>[] = [];

  constructor(private readonly opts: SpellVMOptions) {
    this.combat = new CombatEngine({
      ...opts, signal: event => this.observe(event),
      retain: root => this.queue.retain(root), release: root => this.queue.release(root),
    });
    this.cachedMinionCtx = {
      run: opts.run(),
      stats: opts.stats(),
      rules: opts.rules(),
      layout: opts.layout,
      player: opts.player,
      enemies: opts.enemies(),
      spatial: opts.index,
      onFusionConsume: unit => opts.emitVfx?.({
        ...effect('fusion_consume', unit.positionXZ, unit.radius, 'arcane'), label: unit.uid,
      }),
      onFusion: unit => {
        opts.emitVfx?.(effect('astral_colossus_fusion', unit.positionXZ, 3.6, 'arcane'));
        opts.onFusion?.(unit);
      },
      retain: root => this.queue.retain(root),
      release: root => this.queue.release(root),
      admitMicro: cast => this.admit(cast, { kind: 'micro' }),
    };
    this.links = compileLinks(opts.run().links, opts.rules());
    this.recompile();
  }

  get compiled() { return this.links; }
  get cooldowns() { return Array.from(this.timers, ([uid, timer]) => ({ uid, ...timer })); }
  get activeDuos(): readonly DuoId[] { return [...this.active]; }
  get diagnostics() {
    return { activeRoots: this.queue.activeRoots, rejected: { ...this.queue.rejected }, clipped: this.clipped };
  }
  private get tick() { return this.opts.run().tick; }
  private uid() { return 'spell:' + ++this.serial; }
  private ready(uid: string) { return this.timers.get(uid)?.end ?? 0; }

  private minionContext(): MinionContext {
    const o = this.opts, ctx = this.cachedMinionCtx;
    ctx.run = o.run();
    ctx.stats = o.stats();
    ctx.rules = o.rules();
    ctx.enemies = o.enemies();
    return ctx;
  }

  /** A changed duration rescales the remaining fraction. Detached modules retain their own absolute clocks. */
  recompile(compilation?: Compilation) {
    const stats = this.opts.stats();
    const rules = this.opts.rules();
    const next = compilation ?? compileLinks(this.opts.run().links, rules, { stats, previous: this.links });
    if (!next.ok) throw new Error(next.errors[0].reason);
    this.links.chains.forEach((chain, i) => {
      for (const binding of chain.bindings) {
        if (!bindingStillValid(next, i, binding)) this.invalidBindings.add(binding);
      }
    });
    // Preserve the exact listener token through unrelated edits. Once detached, old
    // projectiles and pending loops must never acquire a reattached listener.
    this.links = { ...next, chains: next.chains.map((chain, i) => ({
      ...chain, bindings: chain.bindings.map(binding => this.links.chains[i]?.bindings.find(old =>
        old.uid === binding.uid && !this.invalidBindings.has(old)) ?? binding),
    })) };
    const retime = (uid: string, duration: number) => {
      const timer = this.timers.get(uid);
      if (!timer || timer.end <= this.tick) return;
      const end = this.tick + retimeCooldown(timer.end - this.tick, timer.end - timer.start, duration);
      this.timers.set(uid, { start: end - duration, end });
    };
    for (const chain of next.chains) {
      const seg = chain.segments[0];
      if (seg && !chain.passive) retime(seg.uid, this.duration(seg));
      for (const binding of chain.bindings) retime(binding.uid, triggerTicks(binding.def.id, stats.triggerCdr));
    }
    for (const { id } of DUO_BOONS) {
      if (this.opts.run().duos.includes(id) && duoEligible(id, next, this.opts.researched)) this.active.add(id);
      else if (this.active.delete(id)) {
        this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
        for (const shot of this.shots.slice()) if (this.shotData.get(shot.uid)?.card === id) this.removeShot(shot);
        if (id === 'duo_permafrost') for (const field of this.fields.slice()) {
          if (field.kind === 'pool') this.removeField(field);
        }
        if (id === 'duo_stormlegion') this.legion = { stacks: 0, until: 0 };
      }
    }
    if (!rules.leg_triune) this.combat.clearHistory();
    if (!rules.leg_froststep) while (this.shadows.length) this.dropShadow();
    if (this.minions.entities.length > 0 || this.minions.fusionActive) {
      this.minions.reconcile(this.minionContext(), next);
    }
  }

  private duration(seg: BoundSegment) {
    const stats = this.opts.stats();
    return rootCooldownTicks(seg.spell.cooldown, stats.cooldownReduction, stats.castSpeed, seg.castSpeed);
  }

  private root(chain: number, segmentId: string, casterId = this.opts.player.uid): CastIdentity | null {
    const id = this.uid();
    if (!this.queue.openRoot(id)) return null;
    return { rootCastId: id, castId: id, sourceId: id, ownerId: this.opts.player.uid, casterId,
      chainId: String(chain), segmentId, depth: 0, originFlags: {} };
  }

  private admit(cast: CastIdentity, payload: Action, delay = 0, count = 1, targetId: string | null = null) {
    return this.queue.enqueue({ ...identity(cast), payload, dueTick: this.queue.tick + delay, phase: 'reaction',
      targetId }, 'cast', count);
  }

  private snapshot(seg: BoundSegment, cast: CastIdentity, multiplier: number,
    kind: Attack['kind'] = 'player', binding?: TriggerBinding): Attack {
    const stats = { ...this.opts.stats() };
    const minion = kind === 'minion' || kind === 'attacker';
    const raw = (seg.spell.flatDamage + seg.spell.spellRatio * stats.spellPower)
      * (1 + seg.damageBonus) * (minion ? 1 + stats.minionDamage : 1) * multiplier;
    const def = seg.spell;
    return { cast, stats, raw, kind, binding, rules: { ...this.opts.rules() }, attenuation: seg.damageFactor,
      critChance: stats.critChance * (minion ? 0.8 : 1) + seg.critBonus, mastery: stats.elementalMastery + seg.mastery,
      damageType: seg.element ?? def.damageType, element: seg.element, units: seg.units, heavy: def.heavy,
      ignoreArmor: false, slow: def.kind === 'core' ? def.slow : undefined,
      slowTicks: def.kind === 'core' ? def.slowTicks : undefined };
  }

  beginTick() {
    this.combat.beginTick();
    if (this.minions.entities.length > 0) this.minions.beginTick(this.minionContext());
    if (this.legion.until <= this.tick) this.legion.stacks = 0;
  }

  step() {
    if (this.tick <= this.lastStep) throw new RangeError('战斗时钟重复或倒退');
    this.lastStep = this.tick;
    if (this.rainCast) {
      this.queue.release(this.rainCast.rootCastId);
      this.rainCast = undefined;
    }
    this.combat.pulseCharges();
    this.advanceFields();
    this.advanceShadows();
    if (this.opts.player.alive) {
      this.autoCast();
      if (this.minions.entities.length > 0) {
        this.minions.attack(this.minionContext(), this.onMinionAttack, this.legion.stacks * 0.15);
      }
    }
    const shotIter = this.shotIter;
    shotIter.length = 0;
    for (let i = 0; i < this.shots.length; i++) shotIter.push(this.shots[i]);
    for (let i = 0; i < shotIter.length; i++) {
      const shot = shotIter[i];
      if (!shot.ended) this.advanceShot(shot);
    }
    shotIter.length = 0;
    if (this.opts.player.alive) this.castOnDamage();
    this.queue.step(event => this.consume(identity(event), event.payload));
  }

  finishTick() {
    if (this.minions.entities.length > 0 || this.minions.fusionActive) {
      this.minions.finishTick(this.minionContext());
    }
  }

  hurt(loss: number, maxHp: number) {
    if (!(loss > 0 && maxHp > 0)) return;
    for (const chain of this.links.chains) if (chain.passive) {
      const uid = chain.bindings[0].uid;
      this.lost.set(uid, Math.min(0.30, (this.lost.get(uid) ?? 0) + loss / maxHp));
    }
  }

  private castOnDamage() {
    this.links.chains.forEach((chain, i) => {
      if (!chain.passive) return;
      const binding = chain.bindings[0];
      const loss = this.lost.get(binding.uid) ?? 0;
      if (loss + 1e-12 < 0.15 || this.tick < this.ready(binding.uid)) return;
      const cast = this.root(i, binding.right);
      if (!cast) return;
      const duration = triggerTicks(binding.def.id, this.opts.stats().triggerCdr);
      this.timers.set(binding.uid, { start: this.tick, end: this.tick + duration });
      this.lost.set(binding.uid, Math.max(0, loss - 0.15));
      this.launch(chain.segments[0], cast, this.opts.player.positionXZ, upward, binding.def.multiplier);
      this.queue.release(cast.rootCastId);
    });
  }

  acidRain(unit: CombatEntity, fieldId: string) {
    if (!isEnemy(unit)) return;
    const cast = this.rainCast ??= this.root(-1, 'acidRain', 'marsh') ?? undefined;
    if (!cast) return;
    const attack = this.snapshot(this.links.chains[0].segments[0], { ...cast, ownerId: 'marsh' }, 0, 'environment');
    this.combat.hit({ ...attack, fieldId, element: 'water', damageType: 'water', units: 1, heavy: false, rules: {} }, unit, upward);
  }

  private targets(seg: BoundSegment, origin: Vec2, stats = this.opts.stats()) {
    const def = seg.spell;
    const radius = scaleRadius(def.radius ?? 0, stats, seg);
    const range = def.kind === 'summon' ? 14 : def.shape === 'nova' ? radius
      : def.shape === 'orbit' ? def.orbitRadius! + radius : def.range;
    const visible = def.kind === 'core' && (def.shape === 'projectile' || def.shape === 'arc');
    const targets = this.combat.targets(origin, range)
      .filter(unit => !visible || this.opts.index.visible(origin, unit.positionXZ,
        def.shape === 'projectile' ? this.projectileRadius(seg, stats) : 0));
    if (def.kind === 'core' && def.targeting === 'densest') {
      const count = new Map<string, number>();
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        count.set(t.uid, this.opts.index.countInCircle(t.positionXZ, radius, isEnemy));
      }
      targets.sort((a, b) => count.get(b.uid)! - count.get(a.uid)!);
    } else if (def.kind === 'core' && def.preferWater) {
      targets.sort((a, b) => Number((b.aura.water?.expiry ?? 0) > this.tick) - Number((a.aura.water?.expiry ?? 0) > this.tick));
    }
    return targets;
  }

  private autoCast() {
    const origin = this.opts.player.positionXZ;
    this.links.chains.forEach((chain, i) => {
      const seg = chain.segments[0];
      if (!seg || chain.passive || this.ready(seg.uid) > this.tick) return;
      if (seg.spell.kind === 'summon' && this.minions.used + seg.spell.cost > this.opts.stats().maxMinions) return;
      const target = this.targets(seg, origin)[0];
      if (!target) return;
      const cast = this.root(i, seg.uid);
      if (!cast) return;
      const facing = direction(origin, target.positionXZ);
      if (this.launch(seg, cast, origin, facing, 1, target)) {
        this.opts.onCast?.(facing);
        this.timers.set(seg.uid, { start: this.tick, end: this.tick + this.duration(seg) });
        if (!i && this.opts.rules().leg_crown && this.tick >= this.crownReady && echoSource(this.links)) {
          const copies = this.minions.entities.filter(e => e.alive && (e.template === 'sum_skelmage' || e.kind === 'colossus'));
          if (copies.length) this.crownReady = this.tick + 48;
          for (const copy of copies) {
            const echo = this.snapshot(seg, { ...cast, casterId: copy.uid }, 1);
            this.echo({ segment: seg, point: { ...copy.positionXZ }, attack: echo }, 0.45);
          }
        }
      }
      this.queue.release(cast.rootCastId);
    });
  }

  blink(from: Vec2, to: Vec2) {
    const seg = echoSource(this.links);
    if (!seg || !this.opts.rules().leg_froststep) return;
    const cast = this.root(0, seg.uid);
    if (!cast) return;
    for (const point of [from, to]) {
      if (this.shadows.length >= 4) this.dropShadow();
      this.queue.retain(cast.rootCastId);
      const attack = this.snapshot(seg, { ...cast, casterId: this.uid() }, 1);
      this.shadows.push({ point: { ...point }, segment: seg, start: this.tick, attack });
    }
    this.queue.release(cast.rootCastId);
  }

  private dropShadow() { this.queue.release(this.shadows.shift()!.attack.cast.rootCastId); }

  private advanceShadows() {
    while (this.shadows.length && this.shadows[0].start + 240 <= this.tick) this.dropShadow();
    for (const shadow of this.shadows) if ([72, 144, 216].includes(this.tick - shadow.start)) this.echo(shadow, 0.65);
  }

  private echo(source: Echo, ratio: number) {
    const cast = forkCast(source.attack.cast, this.uid(), { isEcho: true });
    if (!cast || source.segment.spell.kind !== 'core') return;
    const attack = { ...source.attack, cast: { ...cast, sourceId: cast.castId },
      attenuation: source.attack.attenuation * ratio };
    this.admit(cast, { kind: 'echo', echo: { ...source, attack } });
  }


  private launch(seg: BoundSegment, cast: CastIdentity, origin: Vec2, incoming: Vec2, multiplier: number,
    autoTarget?: CombatEntity, echo?: Attack) {
    const def = seg.spell;
    const binding = this.links.chains[Number(cast.chainId)]?.bindings.find(b => b.left === seg.uid);
    if (def.kind === 'summon') {
      return this.minions.summon(this.minionContext(), seg, cast, origin, multiplier, binding) > 0;
    }
    const attack = { ...(echo ?? this.snapshot(seg, cast, multiplier, 'player', binding)), origin: { ...origin } };
    if (autoTarget && !echo && attack.rules.leg_eclipse) attack.ignoreArmor = ++this.eclipse % 3 === 0;
    const radius = scaleRadius(def.radius ?? 0, attack.stats, seg);
    const directed = def.shape === 'arc' || def.shape === 'projectile';
    const targets = directed ? this.targets(seg, origin, attack.stats) : [];
    const target = autoTarget ?? targets[0];
    const dir = target ? direction(origin, target.positionXZ, incoming) : incoming;
    if (def.shape === 'projectile') this.volley(attack, seg, origin, dir);
    else if (def.shape === 'arc') this.arc(attack, seg, origin, targets, radius);
    else if (def.shape === 'orbit') {
      const prior = this.fields.find(f => f.kind === 'orbit' && this.sameSource(f, cast));
      const locks = prior?.locks ?? new Map<string, number>();
      if (prior) this.removeField(prior);
      const field: Field = { kind: 'orbit', attack: { ...attack, fieldId: cast.sourceId },
        point: { ...origin }, dir, radius, segment: seg, start: this.tick,
        follow: !!autoTarget && !echo, next: this.tick + seg.durationTicks, period: 0, remaining: 1, locks };
      this.addField(field);
      this.orbit(field);
    } else {
      const center = autoTarget && def.shape !== 'nova' ? autoTarget.positionXZ : origin;
      const wave = new Set<string>();
      if (def.shape === 'rain') {
        const batches = this.fields.filter(f => f.kind === 'rain' && this.sameSource(f, cast));
        if (new Set(batches.map(f => f.attack.cast.castId)).size >= def.batchLimit!) {
          for (const field of batches) if (field.attack.cast.castId === batches[0].attack.cast.castId) this.removeField(field);
        }
      }
      for (let i = 0; i < seg.count; i++) {
        const point = i === 0 ? { ...center } : this.opts.index.project(advance(center,
          rotate({ x: 1, z: 0 }, turn * (i - 1) / (seg.count - 1)), 2));
        // Use the existing per-point source. A multishot batch shares one castId.
        const sourceId = this.uid();
        const source = { ...attack, cast: { ...cast, sourceId }, fieldId: sourceId };
        const base = { point, dir, attack: source, radius, segment: seg, start: this.tick };
        if (def.shape === 'rain') {
          this.addField({ ...base, kind: 'rain', next: this.tick + def.pulseTicks!,
            period: def.pulseTicks!, remaining: seg.rainPulses });
        } else if (def.shape === 'gravity') {
          this.addField({ ...base, kind: 'gravity', next: this.tick + seg.durationTicks,
            period: 24, remaining: 1 + seg.extraPulses });
          this.pull(point, radius);
        } else {
          this.opts.emitVfx?.({ ...effect(def.id, point, radius, attack.damageType, undefined, 0), fieldId: sourceId });
          const delay = def.delayTicks ?? 0;
          if (!delay) this.area(source, point, radius, dir, wave);
          const remaining = Number(delay > 0) + seg.extraPulses;
          if (remaining) this.addField({ ...base, kind: 'pulse', next: this.tick + (delay || 24), period: 24, remaining });
        }
      }
    }
    return true;
  }

  private arc(attack: Attack, segment: BoundSegment, origin: Vec2, targets: CombatEntity[], radius: number) {
    const wave = new Set<string>();
    const wet = (u: CombatEntity) => Number((u.aura.water?.expiry ?? 0) > this.tick);
    const first = targets.slice(0, segment.count);
    for (let target of first) {
      const visited = new Set<string>();
      let point = origin;
      for (let jump = 0; jump <= segment.chains && target?.alive; jump++) {
        const next = { ...target.positionXZ };
        visited.add(target.uid);
        this.opts.emitVfx?.(effect('core_chainlightning', point, radius, attack.damageType, next,
          jump === 0 && point === this.opts.player.positionXZ ? 0.92 : 0.85));
        this.combat.hit(attack, target, direction(point, next), wave);
        point = next;
        if (jump < segment.chains) target = this.combat.targets(point, radius)
          .filter(e => !visited.has(e.uid) && this.opts.index.visible(point, e.positionXZ))
          .sort((a, b) => wet(b) - wet(a))[0];
      }
    }
  }

  private minionAttack(info: MinionAttack) {
    const { segment, cast, origin, target, multiplier, kind, attacks, micro } = info;
    const attack = { ...this.snapshot(segment, cast, multiplier, kind, micro ? undefined : info.binding), origin };
    attack.minionStrike = { ordinal: attacks, listened: false };
    const dir = direction(origin, target.positionXZ);
    if (segment.spell.projectileSpeed) this.volley(attack, segment, origin, dir);
    else {
      const radius = segment.spell.radius!;
      this.opts.emitVfx?.(effect(segment.spell.id === 'sum_imp' ? 'core_ember' : 'core_frostnova',
        origin, radius, attack.damageType, undefined, segment.spell.id === 'sum_imp' ? 0.85 : 0));
      this.area(attack, origin, radius, dir, new Set());
      if (!micro && segment.spell.id === 'sum_imp') this.duo('duo_shrapnel', attack, origin, { x: 1, z: 0 });
    }
  }

  private area(attack: Attack, point: Vec2, radius: number, dir: Vec2, wave: Set<string>, contact?: CombatEntity) {
    const units = this.combat.targets(point, radius);
    // Contact is guaranteed even if a very large body extends beyond the explosion's centre test.
    if (contact && !units.includes(contact)) units.push(contact);
    for (const unit of units) this.combat.hit(attack, unit, dir, wave, unit === contact ? point : undefined);
  }

  private sameSource(field: Field, cast: CastIdentity) {
    const source = field.attack.cast;
    return source.casterId === cast.casterId && source.segmentId === cast.segmentId;
  }

  private addField(field: Field) {
    this.queue.retain(field.attack.cast.rootCastId);
    this.fields.push(field);
  }

  private removeField(field: Field) {
    const i = this.fields.indexOf(field);
    if (i < 0) return;
    this.fields.splice(i, 1);
    this.queue.release(field.attack.cast.rootCastId);
  }

  private fieldEffect(field: Field, phase: '' | '_pulse' | '_collapse' = ''): RenderVfxEvent {
    const kind = field.kind === 'pool' ? 'duo_permafrost' : field.segment!.spell.id;
    return { ...effect(kind + phase, field.point, field.radius, field.attack.damageType, undefined, phase ? 0 : 0.85),
      fieldId: field.attack.fieldId };
  }

  private orbit(field: Field) {
    if (field.next <= this.tick) return this.removeField(field);
    const seg = field.segment!;
    const def = seg.spell;
    if (def.kind !== 'core') return;
    if (field.follow) field.point = { ...this.opts.player.positionXZ };
    const locks = field.locks!;
    for (const [uid, end] of locks) if (end <= this.tick) locks.delete(uid);
    const phase = orbitPhase(this.tick, def.rotationsPerSecond!);
    for (let i = 0; i < seg.count; i++) {
      const dir = rotate({ x: 1, z: 0 }, phase + turn * i / seg.count);
      const point = advance(field.point, dir, def.orbitRadius!);
      for (const unit of this.combat.targets(point, field.radius)) {
        if (locks.has(unit.uid)) continue;
        locks.set(unit.uid, this.tick + def.contactLockTicks!);
        this.combat.hit(field.attack, unit, dir);
      }
    }
  }

  private gravity(field: Field, wave: Set<string>) {
    const { point, radius, attack, dir } = field;
    const sample = this.combat.sample(point, radius);
    this.area(attack, point, radius, dir, wave);
    this.opts.emitVfx?.(this.fieldEffect(field, '_collapse'));
    if (!sample || attack.cast.originFlags.isSpread) return;
    const cast = { ...attack.cast, sourceId: this.uid(), originFlags: { ...attack.cast.originFlags, isSpread: true as const } };
    for (const unit of this.combat.targets(point, radius)) {
      if (unit.uid === sample.sampleUid) continue;
      for (const input of sample.inputs) this.combat.hit({ ...attack, cast, ...input, heavy: false, raw: 0,
        applicationOnly: true }, unit, dir);
    }
  }

  private pull(point: Vec2, radius: number) {
    for (const unit of this.combat.targets(point, radius)) {
      const distance = Math.sqrt(distanceSquaredXZ(point, unit.positionXZ));
      this.combat.displace(unit, direction(unit.positionXZ, point), Math.min(distance, 3 / 60));
    }
  }

  private advanceFields() {
    if (!this.fields.length) return;
    const waves = this.fieldWaves;
    const pooled = this.pooledSet;
    const iter = this.fieldIter;
    waves.clear();
    pooled.clear();
    iter.length = 0;
    for (let i = 0; i < this.fields.length; i++) iter.push(this.fields[i]);
    try {
      for (let i = 0; i < iter.length; i++) {
        const field = iter[i];
        const { point, radius, attack, dir } = field;
        if (field.kind === 'orbit') { this.orbit(field); continue; }
        if (this.tick < field.next) {
          if (field.kind === 'gravity') this.pull(point, radius);
          continue;
        }
        let wave = waves.get(attack.cast.castId);
        if (!wave) {
          wave = new Set<string>();
          waves.set(attack.cast.castId, wave);
        }
        if (field.kind === 'gravity') {
          this.gravity(field, wave);
          field.kind = 'pulse';
        } else if (field.kind === 'pool') {
          this.opts.emitVfx?.(this.fieldEffect(field, '_pulse'));
          for (const unit of this.combat.targets(point, radius)) {
            if (pooled.has(unit.uid)) continue;
            pooled.add(unit.uid);
            this.combat.hit(attack, unit, dir);
          }
        } else {
          this.area(attack, point, radius, dir, wave);
          // A delayed first impact already has its cast event. Repeat only the extra pulses.
          const spell = field.segment!.spell;
          if (field.kind === 'rain' || (spell.kind === 'core' && field.next > field.start + (spell.delayTicks ?? 0)))
            this.opts.emitVfx?.(this.fieldEffect(field, '_pulse'));
        }
        field.next += field.period;
        if (--field.remaining <= 0) this.removeField(field);
      }
    } finally {
      iter.length = 0;
      waves.clear();
      pooled.clear();
    }
  }

  get activeEffects(): RenderVfxEvent[] {
    const result: RenderVfxEvent[] = [];
    for (const field of this.fields) {
      if (field.kind === 'pulse') continue;
      const seg = field.segment;
      if (field.kind === 'orbit' && seg?.spell.kind === 'core') {
        // Phase starts at +X and turns toward +Z, exactly as in the collision loop.
        result.push({ ...effect(seg.spell.id, field.point, seg.spell.orbitRadius!, field.attack.damageType),
          fieldId: field.attack.fieldId, yaw: orbitPhase(this.tick, seg.spell.rotationsPerSecond!),
          label: String(seg.count), scale: field.radius });
        continue;
      }
      result.push(this.fieldEffect(field));
    }
    for (const shadow of this.shadows) result.push({ ...effect('leg_froststep', shadow.point, 0.75, 'ice'),
      fieldId: shadow.attack.cast.casterId });
    const points = this.minions.fusionPoints;
    if (points.length === 4) {
      const center = points.reduce((p, q) => ({ x: p.x + q.x / 4, z: p.z + q.z / 4 }), { x: 0, z: 0 });
      for (const point of points) result.push(effect('fusion_channel', center, 1, 'arcane', point));
    }
    return result;
  }


  private observe(signal: CombatSignal) {
    const { attack, kind, targetId, point, direction: dir, reaction } = signal;
    const { cast, binding, minionStrike } = attack;
    const flags = cast.originFlags;
    if (flags.isEcho) return;
    if (kind === 'jump' && this.enabled('duo_stormlegion', cast)) {
      this.legion = { stacks: Math.min(5, this.legion.stacks + 1), until: this.tick + 240 };
    }
    if (kind === 'crit' && attack.kind === 'player' && !flags.derived
      && this.enabled('duo_resonance', cast) && this.tick >= this.resonanceReady) {
      this.resonanceReady = this.tick + 18;
      this.minions.resonate(this.tick);
    }
    if (kind === 'kill' && signal.wasFrozen) this.duo('duo_permafrost', attack, point, dir);
    if (reaction?.tags.includes('melt')) this.duo('duo_thermal', attack, point, dir);
    if (reaction?.reaction === 'overload') this.duo('duo_aftershock', attack, point, dir, reaction.packets[0]);

    if (!binding || flags.derived || cast.depth >= 4 || this.invalidBindings.has(binding)
      || !bindingStillValid(this.links, Number(cast.chainId), binding)) return;
    const id = binding.def.id;
    if (id === 'trig_minion') {
      if (!minionStrike || minionStrike.listened || (kind !== 'hit' && kind !== 'crit')
        || !(kind === 'crit' || signal.critical || minionStrike.ordinal % 3 === 0)) return;
      minionStrike.listened = true;
    } else if (id !== 'trig_' + kind || (kind === 'hit' && flags.isSpread)) return;
    const batch = triggerBatch(id, this.tick, this.ready(binding.uid), cast.depth, this.opts.stats(), this.opts.triggerRng);
    if (!batch.count) return;
    const child = forkCast(cast, this.uid(), binding.loop ? { isLoop: true } : {})!;
    const payload: Action = { kind: 'trigger', count: batch.count, binding, point: { ...point }, dir: { ...dir } };
    if (this.admit(child, payload, binding.loop ? 21 : 0, batch.count, targetId)) {
      this.timers.set(binding.uid, { start: this.tick, end: batch.ready });
    }
  }

  private enabled(id: DuoId, cast: CastIdentity) {
    return this.active.has(id) && !cast.originFlags.isEcho && !((cast.originFlags.duoMask ?? 0) & maskOf(id));
  }

  private duo(id: DuoId, attack: Attack, point: Vec2, dir: Vec2, packet?: ReactionPacket) {
    if (!this.enabled(id, attack.cast)) return;
    const flags: CastFlags = { derived: true, duoMask: maskOf(id) };
    const child = forkCast(attack.cast, this.uid(), flags);
    if (!child) return;
    this.admit(child, { kind: 'duo', id, attack, packet, point: { ...point }, dir: { ...dir },
      generation: this.generations.get(id) ?? 0 }, id === 'duo_aftershock' ? 24 : 0);
  }

  private consume(cast: CastIdentity, action: Action) {
    switch (action.kind) {
      case 'micro': return; // The minion owner committed the birth with the successful budget reservation.
      case 'split':
        for (const { shot, data } of action.shots) this.insertShot(shot, data);
        return;
      case 'echo': {
        const { segment, attack, point } = action.echo;
        const target = this.targets(segment, point, attack.stats)[0];
        if (target) this.launch(segment, attack.cast, point, direction(point, target.positionXZ), 1, target, attack);
        return;
      }
      case 'trigger': {
        const { binding, count, point, dir } = action;
        const chain = Number(cast.chainId);
        if (this.invalidBindings.has(binding) || !bindingStillValid(this.links, chain, binding)
          || (binding.loop && !this.opts.rules().leg_mobius)) return;
        const segment = this.links.chains[chain].segments.find(s => s.uid === binding.right)!;
        for (let i = 0; i < count; i++) {
          const id = i ? this.uid() : cast.castId;
          this.launch(segment, { ...cast, castId: id, sourceId: id, segmentId: segment.uid,
            casterId: this.opts.player.uid }, point, dir, binding.def.multiplier);
        }
        return;
      }
      case 'duo': {
        const { id, attack, generation, packet, point, dir } = action;
        if (!this.active.has(id) || generation !== (this.generations.get(id) ?? 0)) return;
        const source = { ...cast, sourceId: cast.castId };
        const base: Attack = { ...attack, cast: source, fieldId: undefined, attenuation: 1, heavy: false, ignoreArmor: false,
          binding: undefined, slow: undefined, slowTicks: undefined, minionStrike: undefined, applicationOnly: false };
        if (id === 'duo_aftershock' && packet) {
          this.combat.aftershock(base, { ...packet, ...source, damage: packet.damage * 0.6,
            knockback: (packet.knockback ?? 0) * 0.6, canCrit: false }, point);
        } else if (id === 'duo_permafrost') {
          const pools = this.fields.filter(field => field.kind === 'pool');
          if (pools.length >= 8) this.removeField(pools[0]);
          const pool: Attack = { ...base, fieldId: source.sourceId, raw: 0, element: 'water', damageType: 'water',
            units: 1, slow: 0.35, slowTicks: 48,
            applicationOnly: true,
            cast: { ...source, casterId: this.opts.player.uid, originFlags: { ...source.originFlags, isSpread: true } } };
          this.addField({ kind: 'pool', attack: pool, point, dir, radius: 3, start: this.tick,
            next: this.tick + 42, period: 42, remaining: 5 });
        } else if (id === 'duo_thermal' || id === 'duo_shrapnel') {
          const barrage = id === 'duo_shrapnel';
          const stats = attack.stats;
          const element = barrage ? attack.element ?? 'fire' : 'ice';
          const count = barrage ? 6 : 3;
          const blade = { ...base, damageType: element, element, units: 1,
            raw: stats.spellPower * (barrage ? 0.65 * (1 + stats.minionDamage) : 0.75) };
          const wave = new Set<string>();
          for (let i = 0; i < count; i++) this.projectile({ attack: blade, wave,
            effectId: barrage ? 'core_ember' : 'core_icelance', card: id }, point, rotate(dir, turn * i / count),
            18, 0.2, 8, barrage ? stats.pierceCount : 0, barrage ? stats.chainCount : 0, 0, 0);
        }
        return;
      }
    }
  }

  private projectileRadius(seg: BoundSegment, stats: CombatStats) {
    const def = seg.spell;
    return def.kind === 'summon' ? def.projectileRadius!
      : def.radius ? def.projectileRadius! * Math.sqrt(1 + stats.areaBonus)
      : scaleRadius(def.projectileRadius!, stats, seg);
  }

  private volley(attack: Attack, seg: BoundSegment, origin: Vec2, dir: Vec2) {
    const def = seg.spell;
    const radius = this.projectileRadius(seg, attack.stats);
    const explosion = def.id === 'core_ember' ? scaleRadius(def.radius!, attack.stats, seg) : 0;
    const wave = new Set<string>();
    for (let i = 0; i < seg.count; i++) {
      const vector = rotate(dir, (i - (seg.count - 1) / 2) * Math.PI / 15);
      this.projectile({ attack, wave, effectId: def.id }, origin, vector, def.projectileSpeed!, radius,
        def.range, seg.pierces, seg.chains, seg.splits, explosion);
    }
  }

  private projectile(data: ShotData, origin: Vec2, dir: Vec2, speed: number, radius: number, range: number,
    pierces: number, chains: number, splits: number, explosionRadius: number) {
    const uid = this.uid();
    const attack = { ...data.attack, cast: { ...data.attack.cast, sourceId: uid } };
    const { cast, kind, raw, damageType, rules } = attack;
    const owner: ProjectileOwner = { kind, sourceId: uid, ownerId: cast.ownerId, casterId: cast.casterId, faction: 'ally' };
    this.insertShot({ uid, serial: 0, owner, cast, positionXZ: { ...origin }, direction: dir, speed, radius,
      remaining: range, pierceCount: pierces, chainCount: chains, splitCount: splits,
      stormfork: !!rules.leg_stormfork && !cast.originFlags.derived, visited: [], ended: false,
      impact: { rawDamage: raw * attack.attenuation, damageType, explosionRadius } }, { ...data, attack });
  }

  shootEnemy(shot: HostileShot) {
    if (shot.owner.faction !== 'enemy' || shot.ended || !this.queue.openRoot(shot.cast.rootCastId)) return false;
    const ok = this.insertShot(shot);
    this.queue.release(shot.cast.rootCastId);
    return ok;
  }

  private insertShot(shot: CombatProjectile, data?: ShotData) {
    shot.serial = ++this.shotSerial;
    const len = this.shots.length;
    if (len > 240 || this.shotUids.has(shot.uid)) throw new RangeError('弹体池状态无效');
    if (len < 240) {
      this.shots.push(shot);
      this.shotUids.add(shot.uid);
      this.queue.retain(shot.cast.rootCastId);
      if (data) this.shotData.set(shot.uid, data);
      return true;
    }
    let victim = this.shots[0];
    let victimPri = shotPriority(victim);
    for (let i = 1; i < len; i++) {
      const cand = this.shots[i];
      const pri = shotPriority(cand);
      if (pri < victimPri || (pri === victimPri && cand.serial > victim.serial)) {
        victim = cand;
        victimPri = pri;
      }
    }
    const newPri = shotPriority(shot);
    if (newPri < victimPri || (newPri === victimPri && shot.serial > victim.serial)) {
      victim = shot;
      victimPri = newPri;
    }
    this.clipped++;
    this.evictions.push({
      uid: victim.uid, tick: this.tick, rootCastId: victim.cast.rootCastId,
      type: victim.owner.kind, priority: victimPri, count: 1, reason: 'capacity',
    });
    if (this.evictions.length > 256) this.evictions.shift();
    if (victim === shot) return false;
    this.removeShot(victim);
    this.shots.push(shot);
    this.shotUids.add(shot.uid);
    this.queue.retain(shot.cast.rootCastId);
    if (data) this.shotData.set(shot.uid, data);
    return true;
  }

  private removeShot(shot: CombatProjectile) {
    const i = this.shots.indexOf(shot);
    if (i < 0) return;
    this.shots.splice(i, 1);
    this.shotUids.delete(shot.uid);
    this.shotData.delete(shot.uid);
    shot.ended = true;
    this.queue.release(shot.cast.rootCastId);
  }

  private terminate(shot: CombatProjectile) {
    const data = this.shotData.get(shot.uid);
    if (data && (shot.splitCount || shot.stormfork)) {
      const { children } = terminateProjectile(this.opts.layout, shot, this.opts.enemies());
      if (children.length) {
        const shots = children.map(child => ({
          shot: child.shot,
          data: { ...data, attack: { ...data.attack, cast: child.shot.cast,
            attenuation: data.attack.attenuation * child.multiplier } },
        }));
        this.admit(children[0].shot.cast, { kind: 'split', shots });
      }
    }
    this.removeShot(shot);
  }

  private advanceShot(shot: CombatProjectile) {
    const data = this.shotData.get(shot.uid);
    const hostile = shot.owner.faction === 'enemy';
    let travel = Math.min(shot.remaining, shot.speed / 60);
    while (travel > 0) {
      const from = shot.positionXZ;
      const end = advance(from, shot.direction, travel);
      const hit = this.opts.index.sweepFirst(from, end, shot.radius, unit =>
        unit.faction === (hostile ? 'ally' : 'enemy') && unit.kind !== 'pet' && !shot.visited.includes(unit.uid));
      const distance = (hit?.t ?? 1) * travel;
      shot.positionXZ = hit?.point ?? end;
      shot.remaining = Math.max(0, shot.remaining - distance);
      travel -= distance;
      if (!hit?.entity) {
        if (hit?.hard || shot.remaining < 1e-10) this.terminate(shot);
        return;
      }
      const target = hit.entity;
      shot.visited.push(target.uid);
      if (hostile) {
        this.opts.onHostileHit(shot.owner, target, shot.impact.rawDamage, shot.impact.damageType, (shot as HostileShot).sourcePoint ?? from,
          (shot as HostileShot).cause);
      } else if (data) {
        const { attack, wave, effectId } = data;
        const radius = shot.impact.explosionRadius ?? 0;
        if (radius) this.area(attack, shot.positionXZ, radius, shot.direction, wave, target);
        else this.combat.hit(attack, target, shot.direction, wave, shot.positionXZ);
        this.opts.emitVfx?.(effect(effectId, shot.positionXZ, radius || shot.radius, attack.damageType, undefined, 0.85));
      }
      if (shot.remaining < 1e-10 || hostile) return this.terminate(shot);
      if (shot.pierceCount > 0) shot.pierceCount--;
      else if (shot.chainCount > 0) {
        const next = this.combat.targets(shot.positionXZ, 5.5).find(unit => !shot.visited.includes(unit.uid)
          && this.opts.index.visible(shot.positionXZ, unit.positionXZ, shot.radius));
        if (!next) return this.terminate(shot);
        shot.chainCount--;
        shot.direction = direction(shot.positionXZ, next.positionXZ, shot.direction);
      } else return this.terminate(shot);
    }
  }

  get projectiles(): RenderProjectileSnapshot[] {
    return this.shots.map(shot => ({
      uid: shot.uid, kind: shot.owner.kind, ...shot.positionXZ, y: shot.owner.faction === 'ally' ? 0.95 : 0.78,
      vx: shot.direction.x * shot.speed, vz: shot.direction.z * shot.speed, radius: shot.radius,
      scale: 1, element: shot.impact.damageType, color: colorOf(shot.impact.damageType),
    }));
  }
}

