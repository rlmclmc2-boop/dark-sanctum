import type {
  ArenaLayout, BossId, CombatEntity, EnemyTier, ProjectileOwner, RenderPortalSnapshot, RenderTelegraphSnapshot,
  RenderVfxEvent, Torment, Vec2, WorldSnapshot,
} from '../types/game';
import {
  ARENAS, BOSS_DEFS, BOSS_POISE, ELITE_AFFIX_DEFS, ELITE_ENEMIES, ENEMY_DEFS, TORMENTS, WAVE_RULES,
} from '../data/enemies';
import {
  distanceSquaredXZ, extractionWindow, isLegalDisk, planSpawns, sampleArenaPosition, type GroundDisk,
} from '../systems/DungeonGenerator';
import { encounterStats, normalWaveTicks } from '../systems/StatCalculator';
import type { RaidDropSource } from '../systems/RaidTransitions';
import { effect } from './CombatEngine';
import { EnemyAI, type EliteAffix, type EnemyAIOptions, type EnemyTemplate, type EnemyUnit } from './EnemyAI';

export interface HordeDirectorOptions extends EnemyAIOptions {
  layout: ArenaLayout;
  torment: Torment;
  rng: () => number;
  onDrop: (source: RaidDropSource, position: Vec2) => void;
  rain: (target: CombatEntity, fieldId: string) => void;
}

const eliteTemplates = Object.keys(ELITE_ENEMIES) as EnemyTemplate[];
const eliteAffixes = Object.keys(ELITE_AFFIX_DEFS) as EliteAffix[];
const { event: rain } = ARENAS.marsh;
const { event: magma } = ARENAS.foundry;
const zeroResists = { physical: 0, arcane: 0, fire: 0, water: 0, ice: 0, lightning: 0, poison: 0, dark: 0 };
type Drop = { source: RaidDropSource; position: Vec2 };
type Chest = { uid: string; position: Vec2 };

/** Owns transient arena events and spawn clocks. Only the raid owner can turn
 * a source into a roll or advance the validated extraction tracker. */
export class HordeDirector {
  readonly ai: EnemyAI;
  private readonly layout: ArenaLayout;
  private readonly live = new Map<string, EnemyUnit>();
  private readonly liveList: EnemyUnit[] = [];
  private liveDirty = false;
  private readonly chests: Chest[] = [];
  private readonly deaths = new Map<string, Drop>();
  private readonly removed = new Set<string>();
  private craters: Vec2[] = [];
  private eruptionTick = -1;
  private nextNormal: number = WAVE_RULES.firstTick;
  private spawnedBosses = 0;
  private lastBossDeath = -1;
  private serial = 0;
  private windowStart = -1;

  constructor(private readonly ports: HordeDirectorOptions) {
    this.layout = ports.layout;
    this.ai = new EnemyAI(ports);
    this.ports.index.upsert(ports.player);
  }

  get entities(): EnemyUnit[] {
    if (this.liveDirty) {
      this.liveList.length = 0;
      for (const e of this.live.values()) if (e.alive) this.liveList.push(e);
      this.liveDirty = false;
    }
    return this.liveList;
  }

  private pick<T>(items: readonly T[]): T { return items[Math.floor(this.ports.rng() * items.length)]; }

  private occupied(): GroundDisk[] {
    const disks = this.ports.index.all().map(u => ({ ...u.positionXZ, radius: u.radius }));
    for (const chest of this.chests) disks.push({ ...chest.position, radius: .5 });
    return disks;
  }

  private add(unit: EnemyUnit) {
    this.live.set(unit.uid, unit);
    this.liveDirty = true;
    this.ai.add(unit);
  }

  private retire(uid: string) {
    this.live.delete(uid);
    this.liveDirty = true;
    this.ai.remove(uid);
  }

  private spawnUnit(templateId: EnemyTemplate | BossId, tier: EnemyTier, tick: number, bossSerial?: number, replace?: string, affixDelay = 0) {
    const { player, rng, torment } = this.ports;
    const boss = tier === 'boss' ? BOSS_DEFS[templateId as BossId] : undefined;
    const def = boss ?? ENEMY_DEFS[templateId as EnemyTemplate];
    const point = sampleArenaPosition(this.layout, player.positionXZ, boss ? 'boss' : 'enemy', rng,
      this.occupied(), def.radius);
    if (!point) return false;
    const uid = 'mob/' + ++this.serial;
    const stats = encounterStats(def, tier, torment, this.layout.id, tick);
    const unit: EnemyUnit = {
      uid, kind: boss ? 'boss' : 'enemy', tier, templateId, faction: 'enemy', ownerId: uid,
      positionXZ: { x: point.x, z: point.z }, targetable: true, alive: true, radius: def.radius,
      ...stats, hp: stats.maxHp, shield: 0, resists: { ...zeroResists }, aura: {}, statuses: [],
      targetUid: null, spawnTick: tick, affixes: [], bossSerial, affixDelay,
      yaw: Math.atan2(player.positionXZ.x - point.x, player.positionXZ.z - point.z),
    };
    if (tier === 'elite') {
      const pool = [...eliteAffixes];
      while (unit.affixes.length < TORMENTS[torment].eliteAffixCount)
        unit.affixes.push(pool.splice(Math.floor(rng() * pool.length), 1)[0]);
    }
    if (boss) unit.poise = BOSS_POISE.max;
    // Reserve the replacement's legal position before evicting anyone. Never
    // register an 81st body, even briefly, or emit a death for this despawn.
    if (replace) {
      const displaced = this.live.get(replace)!;
      displaced.alive = displaced.targetable = false;
      this.retire(replace);
    }
    this.add(unit);
    if (boss) {
      boss.parts.forEach((part, i) => {
        const partUid = uid + '/part/' + i, hp = unit.maxHp * part.hpRatio;
        this.add({
          ...unit, uid: partUid, partUid, part, kind: 'part', tier: 'part', bossUid: uid, poise: undefined,
          positionXZ: { ...unit.positionXZ }, hp, maxHp: hp, radius: part.height * .35,
          resists: { ...zeroResists }, statuses: [], aura: {}, affixes: [],
        });
      });
      this.ai.moveParts(unit);
      this.ports.emitVfx?.({
        ...effect('boss_spawn', point, def.radius * 2.2, 'dark'),
        y: 0.25, color: 0xd93829, duration: 0.75, label: templateId,
      });
      this.ports.onWarning();
    } else if (tier === 'elite') {
      const tint = 'tint' in def ? Number.parseInt(def.tint.slice(1), 16) : 0xbf91ff;
      this.ports.emitVfx?.({
        ...effect('elite_spawn', point, def.radius * 1.8, 'damageType' in def ? def.damageType : 'arcane'),
        y: 0.22, color: tint, duration: 0.45,
      });
    }
    return true;
  }

  private updatePortal(tick: number) {
    const window = extractionWindow(this.layout.id, tick);
    if (!window) {
      if (this.layout.extraction) {
        const prev = this.layout.extraction;
        this.layout.extraction = null;
        this.ports.emitVfx?.({
          ...effect('portal_close', prev, prev.radius, 'arcane'),
          fieldId: this.portalFieldId, y: 0.25, color: 0x50c7ff, duration: 0.5,
        });
        this.ports.onWarning();
      }
      return;
    }
    if (this.windowStart === window.start && this.layout.extraction) return;
    this.windowStart = window.start;
    this.layout.extraction = sampleArenaPosition(this.layout, this.ports.player.positionXZ, 'extraction',
      this.ports.rng, this.occupied());
    if (this.layout.extraction) {
      this.ports.emitVfx?.({
        ...effect('portal_open', this.layout.extraction, this.layout.extraction.radius, 'arcane'),
        fieldId: this.portalFieldId, y: 0.25, color: 0xf3ba52, duration: 0.65,
      });
      this.ports.onWarning();
    }
  }

  spawn(tick: number): void {
    const { player, rng } = this.ports;
    const arena = this.layout.id, wave = ARENAS[arena];
    this.updatePortal(tick);
    const normalDue = tick >= this.nextNormal;
    if (!normalDue && tick % wave.eliteIntervalTicks && tick % WAVE_RULES.chestIntervalTicks
        && tick < (this.spawnedBosses + 1) * wave.bossIntervalTicks) return;
    const plan = planSpawns(arena, tick, player.positionXZ, this.entities, this.spawnedBosses, normalDue, this.lastBossDeath);
    if (plan.boss && this.spawnUnit(plan.boss.bossId, 'boss', tick, plan.boss.serial)) this.spawnedBosses++;
    let free = plan.elites - plan.displaced.length, replaced = 0;
    for (let i = 0; i < plan.elites; i++) {
      const replace = free ? undefined : plan.displaced[replaced];
      if (!this.spawnUnit(this.pick(eliteTemplates), 'elite', tick, undefined, replace, 0)) continue;
      if (free) free--;
      else replaced++;
    }
    if (normalDue) {
      this.nextNormal += normalWaveTicks(this.nextNormal);
      if (plan.normal) this.spawnUnit(this.pick<EnemyTemplate>(wave.pool),
        rng() < WAVE_RULES.enhancedChance ? 'enhanced' : 'normal', tick);
    }
    if (plan.chest) {
      const p = sampleArenaPosition(this.layout, player.positionXZ, 'chest', rng, this.occupied(), .5);
      if (p) {
        const position = { x: p.x, z: p.z };
        this.chests.push({ uid: 'chest/' + tick, position });
        this.layout.chests.push(position);
        this.ports.emitVfx?.({
          ...effect('chest_spawn', position, 1.1, 'physical'),
          y: 0.35, color: 0xf3ba52, duration: 0.45,
        });
      }
    }
  }

  private startEruption(tick: number) {
    const { player, rng } = this.ports;
    const points: Vec2[] = [];
    const attempt = (angle: number, distance: number, minGapSq = 1.8 * 1.8) => {
      const x = player.positionXZ.x + Math.cos(angle) * distance;
      const z = player.positionXZ.z + Math.sin(angle) * distance;
      const point = { x, z };
      if (points.some(p => distanceSquaredXZ(p, point) < minGapSq)) return;
      if (isLegalDisk(this.layout, { ...point, radius: magma.radius })) points.push(point);
    };
    for (let i = 0; i < 32 && points.length < magma.points; i++) attempt(rng() * Math.PI * 2, rng() * magma.range);
    for (let d = 0; d <= magma.range && points.length < magma.points; d += .5)
      for (let n = 0; n < 72 && points.length < magma.points; n++) attempt(n * Math.PI / 36, d);
    for (let d = 0; d <= magma.range && points.length < magma.points; d += .5)
      for (let n = 0; n < 72 && points.length < magma.points; n++) attempt(n * Math.PI / 36, d, 1e-8);
    this.craters = points;
    this.eruptionTick = tick + magma.windupTicks;
    this.ports.onWarning();
  }

  private environment(tick: number) {
    if (this.layout.id === 'marsh' && tick >= rain.intervalTicks
        && rain.pulseOffsets.some(offset => tick % rain.intervalTicks === offset)) {
      const fieldId = 'acidRain:' + (tick - tick % rain.intervalTicks);
      this.ports.emitVfx?.({
        ...effect('acid_rain_pulse', this.ports.player.positionXZ, 6, 'water'),
        fieldId, y: 0.35, duration: 0.5,
      });
      for (const u of this.ports.index.all()) {
        if (!u.alive || u.faction === 'neutral') continue;
        u.statuses.push({ kind: 'slow', amount: rain.slow, expiry: tick + rain.slowTicks });
        if (u.faction === 'enemy') this.ports.rain(u, fieldId);
      }
    }
    if (this.layout.id !== 'foundry') return;
    if (tick > 0 && tick % magma.intervalTicks === 0) this.startEruption(tick);
    if (this.eruptionTick !== tick) return;
    this.craters.forEach((p, i) => {
      const owner: ProjectileOwner = {
        faction: 'neutral', kind: 'environment', casterId: 'foundry', ownerId: 'foundry',
        sourceId: 'eruption/' + tick + '/' + i,
      };
      this.ports.emitVfx?.({ ...effect('magma_erupt', p, magma.radius, magma.damageType),
        fieldId: owner.sourceId, duration: 0.20 });
      for (const u of this.ports.index.circle(p, magma.radius, target => target.faction !== 'neutral')) {
        if (!u.alive) continue;
        const ratio = u.kind === 'boss' || u.kind === 'part' ? magma.bossHpRatio : magma.hpRatio;
        this.ports.hit(owner, u, u.maxHp * ratio, magma.damageType, true, p, '熔岩喷发');
      }
    });
    this.craters = [];
    this.ports.onWarning();
  }

  step(tick: number): void {
    for (const u of this.live.values()) {
      const statuses = u.statuses;
      if (!statuses.length) continue;
      let w = 0;
      for (let i = 0; i < statuses.length; i++) {
        if (statuses[i].expiry > tick) {
          if (w !== i) statuses[w] = statuses[i];
          w++;
        }
      }
      if (w !== statuses.length) statuses.length = w;
    }
    this.environment(tick);
    this.ai.step(tick);
  }

  poise(target: CombatEntity, amount: number, tick: number, until?: number): void {
    this.ai.poise(target, amount, tick, until);
  }

  killed(target: CombatEntity, playerKill: boolean, tick: number): void {
    const u = this.live.get(target.uid);
    if (!u || this.removed.has(u.uid)) return;
    this.removed.add(u.uid);
    u.hp = 0;
    u.alive = u.targetable = false;
    this.liveDirty = true;
    this.ai.killed(u, tick);
    if (u.tier === 'part') return;
    if (u.tier === 'boss') {
      this.lastBossDeath = tick;
      for (const part of this.live.values()) if (part.bossUid === u.uid) {
        part.alive = part.targetable = false;
        this.removed.add(part.uid);
      }
    }
    this.deaths.set(u.uid, {
      source: { uid: u.uid, tick, source: u.tier, playerKill, bossSerial: u.bossSerial },
      position: { ...u.positionXZ },
    });
  }

  finish(tick: number): void {
    for (const uid of this.removed) this.retire(uid);
    this.removed.clear();
    for (const { source, position } of this.deaths.values()) this.ports.onDrop(source, position);
    this.deaths.clear();
    const player = this.ports.player;
    if (!player.alive || player.hp <= 0) return;
    for (let i = 0; i < this.chests.length;) {
      const chest = this.chests[i];
      if (distanceSquaredXZ(player.positionXZ, chest.position) > WAVE_RULES.chestOpenRadius ** 2) { i++; continue; }
      this.chests.splice(i, 1);
      this.layout.chests.splice(i, 1);
      this.ports.emitVfx?.({
        ...effect('chest_open', chest.position, 1.8, 'physical'),
        y: 0.45, color: 0xf6d783, duration: 0.55,
      });
      this.ports.onDrop({ uid: chest.uid, tick, source: 'chest', playerKill: false }, chest.position);
    }
  }

  get portalFieldId() { return 'portal:' + this.windowStart; }

  portal(tick: number, heldTicks: number, requiredTicks: number): RenderPortalSnapshot {
    const window = extractionWindow(this.layout.id, tick), p = this.layout.extraction;
    const first = ARENAS[this.layout.id].bossIntervalTicks;
    const nextOpenTick = tick < first ? first : first + (1 + Math.floor((tick - first) / 7200)) * 7200;
    const active = !!window && !!p;
    const held = active ? heldTicks : 0;
    const windowEndExclusive = window?.end ?? 0;
    // The tracker has already counted this tick. The last usable tick is end - 1.
    const canFinish = active && Math.max(0, windowEndExclusive - 1 - tick) >= Math.max(0, requiredTicks - held);
    return {
      active, x: p?.x ?? 0, z: p?.z ?? 0, radius: p?.radius ?? 3.2,
      heldTicks: held, requiredTicks, windowEndExclusive, nextOpenTick, canFinish,
      progress: Math.min(1, held / requiredTicks),
      remainingSeconds: window ? (window.end - tick) / 60 : 0, nextWindowSeconds: (nextOpenTick - tick) / 60,
    };
  }

  ambientEvent(tick: number): WorldSnapshot['ambientEvent'] {
    if (this.layout.id === 'marsh' && tick >= rain.intervalTicks && tick % rain.intervalTicks < rain.durationTicks) {
      const startTick = tick - tick % rain.intervalTicks;
      return { kind: 'acidRain', startTick, endTick: startTick + rain.durationTicks };
    }
    if (this.craters.length) return {
      kind: 'eruption', startTick: this.eruptionTick - magma.windupTicks, endTick: this.eruptionTick,
    };
    return null;
  }

  telegraphs(tick: number): RenderTelegraphSnapshot[] {
    const result = this.ai.telegraphs(tick);
    this.craters.forEach((p, i) => result.push({
      id: 'magma/' + this.eruptionTick + '/' + i, shape: 'circle', sourceKind: 'eruption', x: p.x, z: p.z, radius: magma.radius,
      innerRadius: 0, angleDeg: 360, length: 0, yaw: 0, color: 0xd93829, urgent: true,
      progress: 1 - (this.eruptionTick - tick) / magma.windupTicks,
    }));
    return result;
  }

  chestEffects(): RenderVfxEvent[] {
    return this.chests.map(({ position, uid }) => ({
      kind: 'chest', fieldId: uid, ...position, y: .5, radius: .65, yaw: 0, endX: null, endZ: null,
      element: null, color: 0xf3ba52, scale: 1, duration: 1, label: '宝箱',
    }));
  }

  renderEntities(tick: number, flashOf?: (uid: string) => number) { return this.ai.renderEntities(tick, flashOf); }
  activeBossInfo() { return this.ai.activeBossInfo(); }
  bossHud() { return this.ai.bossHud(); }
}
