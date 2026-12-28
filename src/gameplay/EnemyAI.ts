import type {
  AuraElement, BossHudSnapshot, BossId, CombatEntity, DamageType, EnemyTier, ProjectileOwner,
  RenderEntitySnapshot, RenderTelegraphSnapshot, RenderVfxEvent, Vec2,
} from '../types/game';
import {
  BOSS_DEFS, BOSS_POISE, ELITE_AFFIX_DEFS as affixes, ENEMY_DEFS, WAVE_RULES,
} from '../data/enemies';
import { selectThreatTarget, type CombatProjectile } from '../systems/CombatRules';
import { distanceSquaredXZ } from '../systems/DungeonGenerator';
import { effect } from './CombatEngine';
import type { SpatialIndex } from './SpatialIndex';

export type EliteAffix = keyof typeof affixes;
export type EnemyTemplate = keyof typeof ENEMY_DEFS;
const TINT_HEX = new Map<string, number>();
for (const def of Object.values(ENEMY_DEFS)) {
  if ('tint' in def && typeof def.tint === 'string') TINT_HEX.set(def.tint, Number.parseInt(def.tint.slice(1), 16));
}
for (const def of Object.values(BOSS_DEFS)) {
  if ('tint' in def && typeof def.tint === 'string') TINT_HEX.set(def.tint, Number.parseInt(def.tint.slice(1), 16));
}
type BossPart = (typeof BOSS_DEFS)[BossId]['parts'][number];
export interface EnemyUnit extends CombatEntity {
  tier: EnemyTier | 'part';
  templateId: EnemyTemplate | BossId;
  bossSerial?: number;
  part?: BossPart;
  damage: number;
  moveSpeed: number;
  yaw: number;
  affixes: EliteAffix[];
  affixDelay?: number;
}

export interface EnemyAIOptions {
  index: SpatialIndex;
  player: CombatEntity;
  onWarning: () => void;
  onBreak?: (target: EnemyUnit, label: string) => void;
  emitVfx?: (event: RenderVfxEvent) => void;
  /** Returns health lost, excluding absorption and overkill. Mitigation is applied once by resolveEntityHit. */
  hit: (owner: ProjectileOwner, target: CombatEntity, raw: number, type: DamageType, area: boolean, source?: Vec2, cause?: string) => number;
  shoot: (shot: CombatProjectile & { sourcePoint?: Vec2; cause?: string }) => void;
}

type Shape = Omit<RenderTelegraphSnapshot, 'id' | 'progress' | 'urgent' | 'color'>;
const hazardNames = {
  affix_frozen: affixes.frozen.name,
  affix_molten: affixes.molten.name + '灼烧',
  affix_molten_death: affixes.molten.name + '爆炸',
  affix_arcane: affixes.arcane.name + '射线',
};
type Action = {
  id: string;
  name: string;
  start: number;
  due: number;
  shapes: Shape[];
  owner: ProjectileOwner;
  type: DamageType;
  raw: number;
  index: number;
  cooldown: number;
  kind: 'area' | 'contact' | 'charge' | 'projectile' | 'root';
  speed?: number;
  targetUid?: string;
  repeat?: number;
  vfxKind?: string;
};

interface Brain {
  uid: string;
  ready: number[];
  action: Action | null;
  cursor: number;
  phase: number;
  staggerUntil: number;
  shieldUntil: number;
  lastRelease: number;
  moved: boolean;
  enraged: boolean;
}

const ally = (u: CombatEntity) => u.faction === 'ally' && u.kind !== 'pet';
const aim = (from: Vec2, to: Vec2) => Math.atan2(to.x - from.x, to.z - from.z);
const direction = (yaw: number): Vec2 => ({ x: Math.sin(yaw), z: Math.cos(yaw) });
const along = (p: Vec2, yaw: number, d: number) => ({ x: p.x + d * Math.sin(yaw), z: p.z + d * Math.cos(yaw) });
const loaded = (u: CombatEntity, tick: number, status: string) =>
  u.statuses.some(s => s.kind === status && s.expiry > tick);
const circle = (p: Vec2, radius: number): Shape => ({
  shape: 'circle', x: p.x, z: p.z, yaw: 0, radius, innerRadius: 0, length: 0, angleDeg: 360,
});
const line = (p: Vec2, yaw: number, length: number, width: number): Shape =>
  ({ ...circle(p, width / 2), shape: 'line', yaw, length });
const playerThreat = WAVE_RULES.returnDistance ** 2;
type BossShapeKind = (typeof BOSS_DEFS)[BossId]['actions'][number]['shape']['kind'];
const bossSkillNames: Record<BossId, Partial<Record<BossShapeKind, string>>> = {
  boss_golem: { circle: '裂地重击', line: '岩柱贯穿', ring: '地震波', circles: '落石轰击' },
  boss_hydra: { cone: '剧毒喷吐', circle: '蛇首撕咬', line: '寒霜吐息', circles: '毒液齐射' },
  boss_omega: { line: '聚能射线', circle: '熔核爆破', circles: '导弹齐射', ring: '过载脉冲' },
  boss_dragon: { cone: '双首烈焰', line: '凛冬吐息', ring: '蚀月冲击', circles: '暗星陨落' },
};
const fallbackBossNames: Record<BossShapeKind, string> = {
  circle: '重击', line: '贯穿', ring: '震荡环', cone: '吐息', circles: '连环轰击',
};

function telegraphColor(action: Action): number {
  if (action.vfxKind === 'affix_frozen') return 0xe04868;
  if (action.vfxKind === 'affix_arcane') return 0xd9468f;
  if (action.owner.kind === 'boss') {
    if (action.type === 'poison') return 0xd95b29;
    if (action.type === 'ice' && action.shapes[0]?.shape === 'line') return 0xe04868;
  }
  return 0xd93829;
}

/** The same immutable ground geometry feeds render warnings and collision at release. */
function bossPattern(boss: EnemyUnit, target: Vec2, action: (typeof BOSS_DEFS)[BossId]['actions'][number]): Shape[] {
  const p = boss.positionXZ, s = action.shape;
  switch (s.kind) {
    case 'line': return [line(p, boss.yaw, s.length, s.width)];
    case 'circle': return [circle(target, s.radius)];
    case 'cone': return [{ ...circle(p, s.radius), shape: 'cone', yaw: boss.yaw, angleDeg: s.angle }];
    case 'ring': return [{ ...circle(p, s.radius), shape: 'ring', innerRadius: s.radius - s.thickness }];
    case 'circles': {
      const shapes = [circle(target, s.radius)];
      for (let i = 0; i < s.count - 1; i++) {
        const a = Math.PI * 2 * i / (s.count - 1);
        shapes.push(circle({ x: target.x + s.orbit * Math.cos(a), z: target.z + s.orbit * Math.sin(a) }, s.radius));
      }
      return shapes;
    }
  }
}

function actionOwner(unit: EnemyUnit, id: string): ProjectileOwner {
  return { faction: 'enemy', kind: unit.kind === 'boss' ? 'boss' : 'enemy',
    ownerId: unit.uid, casterId: unit.uid, sourceId: id };
}

export class EnemyAI {
  private readonly brains = new Map<string, Brain>();
  private readonly units = new Map<string, EnemyUnit>();
  private readonly hazards: Action[] = [];
  private readonly alliesScratch: CombatEntity[] = [];
  private boss: EnemyUnit | undefined;
  private parts: EnemyUnit[] = [];
  private sequence = 0;
  private readonly index: SpatialIndex;

  constructor(private readonly ports: EnemyAIOptions) { this.index = ports.index; }

  add(unit: EnemyUnit): void {
    this.index.upsert(unit);
    this.units.set(unit.uid, unit);
    if (unit.kind === 'part') {
      this.parts.push(unit);
      return;
    }
    if (unit.kind === 'boss') this.boss = unit;
    this.brains.set(unit.uid, {
      uid: unit.uid, ready: [0, 0, 0, 0], action: null, cursor: 0, phase: 1,
      staggerUntil: 0, shieldUntil: 0, lastRelease: -100, moved: false, enraged: false,
    });
  }

  remove(uid: string): void {
    this.index.remove(uid);
    this.units.delete(uid);
    this.brains.delete(uid);
    if (this.boss?.uid === uid) {
      this.boss = undefined;
      this.parts = [];
    }
  }

  private stagger(boss: EnemyUnit, tick: number, duration: number, multiplier: number) {
    const brain = this.brains.get(boss.uid)!;
    brain.staggerUntil = Math.max(brain.staggerUntil, tick + duration);
    boss.statuses.push({ kind: 'vulnerable', expiry: tick + duration, amount: multiplier - 1 });
    if (brain.action) {
      brain.ready[brain.action.index] = tick + brain.action.cooldown;
      brain.action = null;
    }
    this.ports.emitVfx?.({
      ...effect('boss_stagger', boss.positionXZ, boss.radius * 1.9, 'physical'),
      y: 0.2, color: 0xf6d783, duration: 0.55,
    });
    this.ports.onWarning();
  }

  poise(target: CombatEntity, amount: number, tick: number, until?: number): void {
    const boss = this.boss;
    if (!boss?.alive || (target.uid !== boss.uid && target.bossUid !== boss.uid)) return;
    const brain = this.brains.get(boss.uid)!;
    if (until && until > tick) boss.statuses.push({ kind: 'vulnerable', expiry: until, amount: .2 });
    if (tick < brain.staggerUntil || amount <= 0) return;
    boss.poise = Math.max(0, (boss.poise ?? BOSS_POISE.max) - amount);
    if (!boss.poise) {
      this.stagger(boss, tick, BOSS_POISE.staggerTicks, BOSS_POISE.vulnerability);
      this.ports.onBreak?.(boss, '首领破韧');
    }
  }

  killed(unit: EnemyUnit, tick: number): void {
    if (unit.part && this.boss?.alive && unit.bossUid === this.boss.uid) {
      this.stagger(this.boss, tick, unit.part.staggerTicks, unit.part.vulnerability);
      this.ports.onBreak?.(unit, unit.part.name + '已破坏');
    }
    if (unit.affixes.includes('molten')) {
      const def = affixes.molten;
      this.hazard(unit, tick, def.deathDelayTicks, circle(unit.positionXZ, def.deathRadius),
        def.damageType, def.deathDamageRatio, 'area', undefined, 'affix_molten_death');
    }
  }

  private hazard(unit: EnemyUnit, tick: number, delay: number, ground: Shape, type: DamageType, ratio: number,
    kind: Action['kind'], repeat: number | undefined, vfxKind: keyof typeof hazardNames) {
    const id = 'hazard/' + ++this.sequence;
    this.hazards.push({ id, owner: actionOwner(unit, id), name: hazardNames[vfxKind], start: tick, due: tick + delay,
      raw: unit.damage * ratio, type, shapes: [ground], index: -1, cooldown: 0, kind, repeat, vfxKind });
    this.ports.onWarning();
  }

  private eliteSkills(u: EnemyUnit, brain: Brain, tick: number, target: CombatEntity | undefined) {
    const age = tick - u.spawnTick;
    if (brain.shieldUntil && tick >= brain.shieldUntil) {
      brain.shieldUntil = 0;
      u.shield = 0;
    }
    if (age <= 0) return;
    for (const name of u.affixes) {
      const def = affixes[name];
      if (!('intervalTicks' in def) || age % def.intervalTicks) continue;
      switch (def.id) {
        case 'shielded':
          u.shield = u.maxHp * def.hpRatio;
          brain.shieldUntil = tick + def.durationTicks;
          this.ports.emitVfx?.({
            ...effect('affix_shielded', u.positionXZ, u.radius * 1.4, 'water'),
            y: 0.45, duration: 0.42,
          });
          break;
        case 'frozen':
          if (target) this.hazard(u, tick, def.windupTicks, circle(target.positionXZ, def.radius),
            def.damageType, def.damageRatio, 'root', undefined, 'affix_frozen');
          break;
        case 'molten':
          this.hazard(u, tick, def.pulseTicks, circle(u.positionXZ, def.radius), def.damageType,
            def.damageRatio, 'area', def.durationTicks / def.pulseTicks - 1, 'affix_molten');
          break;
        case 'arcane':
          if (target) this.hazard(u, tick, def.windupTicks,
            line(u.positionXZ, aim(u.positionXZ, target.positionXZ), def.length, def.width),
            def.damageType, def.damageRatio, 'area', undefined, 'affix_arcane');
          break;
      }
    }
  }

  private windup(u: EnemyUnit, b: Brain, target: CombatEntity, tick: number, berserk: boolean) {
    const id = 'attack/' + ++this.sequence;
    const owner = actionOwner(u, id);
    const p = u.positionXZ;
    const common = { id, owner, start: tick, targetUid: target.uid };
    if (u.kind === 'boss') {
      const bossId = u.templateId as BossId;
      const def = BOSS_DEFS[bossId];
      const prevPhase = b.phase;
      while (b.phase < 3 && u.hp / u.maxHp <= def.thresholds[b.phase - 1]) b.phase++;
      if (b.phase > prevPhase) {
        this.ports.emitVfx?.({
          ...effect('boss_phase_shift', u.positionXZ, u.radius * 2.5, 'arcane'),
          y: 0.25, duration: 0.6, label: String(b.phase),
        });
      }
      for (let i = 0; i < def.actions.length; i++) {
        const index = (i + b.cursor) % def.actions.length;
        const move = def.actions[index];
        if (move.phase > b.phase || b.ready[index] > tick) continue;
        b.action = {
          ...common, name: bossSkillNames[bossId][move.shape.kind] ?? fallbackBossNames[move.shape.kind],
          kind: 'area', index, cooldown: move.cooldownTicks,
          due: tick + move.windupTicks, type: move.damageType, raw: u.damage * move.damageRatio,
          shapes: bossPattern(u, target.positionXZ, move),
        };
        b.cursor = (index + 1) % def.actions.length;
        break;
      }
    } else if (tick >= b.ready[0]) {
      const def = ENEMY_DEFS[u.templateId as EnemyTemplate], pattern = def.behavior;
      const faceYaw = aim(p, target.positionXZ);
      const base: Action = {
        ...common, name: def.name, index: 0, type: def.damageType, raw: u.damage,
        cooldown: berserk ? Math.ceil(def.cooldownTicks / (1 + affixes.berserk.attackSpeedBonus)) : def.cooldownTicks,
        due: tick + def.windupTicks, kind: 'contact', shapes: [{ ...circle(p, def.attackRange), yaw: faceYaw }],
      };
      if (pattern.kind === 'charge') {
        const end = this.index.clip(p, along(p, u.yaw, pattern.distance), u.radius);
        base.shapes = [line(p, u.yaw, Math.sqrt(distanceSquaredXZ(p, end)), pattern.width)];
        base.kind = 'charge';
      } else if (pattern.kind === 'projectile') {
        base.kind = 'projectile';
        base.speed = pattern.speed;
        base.shapes = [line(p, u.yaw, def.attackRange, .36)];
      } else if (pattern.kind === 'slam') base.kind = 'area';
      b.action = base;
    }
    if (b.action) this.ports.onWarning();
  }

  private targets(shape: Shape) {
    switch (shape.shape) {
      case 'line': return this.index.line(shape, along(shape, shape.yaw, shape.length), 2 * shape.radius, ally);
      case 'cone': return this.index.sector(shape, direction(shape.yaw), shape.radius, shape.angleDeg, ally);
      case 'ring': return this.index.circle(shape, shape.radius, ally)
        .filter(u => distanceSquaredXZ(shape, u.positionXZ) >= shape.innerRadius ** 2);
      case 'circle': return this.index.circle(shape, shape.radius, ally);
    }
  }

  private release(action: Action, tick: number) {
    const { owner, raw, type, shapes, kind, id } = action;
    const caster = this.units.get(owner.casterId);
    const start = shapes[0], from = { x: start.x, z: start.z };
    if (kind === 'projectile') {
      const shotId = 'enemy/' + id;
      this.ports.shoot({
        uid: shotId, sourcePoint: from, cause: action.name, owner: { ...owner, sourceId: shotId }, serial: 0,
        cast: { rootCastId: id, castId: id, ownerId: owner.ownerId, casterId: owner.casterId,
          sourceId: shotId, chainId: owner.casterId, segmentId: id, depth: 0, originFlags: {} },
        impact: { rawDamage: raw, damageType: type }, direction: direction(start.yaw),
        positionXZ: from, speed: action.speed!, radius: .18, remaining: start.length,
        pierceCount: 0, chainCount: 0, splitCount: 0, stormfork: false, visited: [], ended: false,
      });
      return;
    }
    if (kind === 'charge' && caster?.alive) {
      caster.positionXZ = this.index.clip(from, along(from, start.yaw, start.length), caster.radius);
      this.index.upsert(caster);
      this.index.movement.set(caster.uid, 'dash');
      this.ports.emitVfx?.({
        ...effect('boar_charge', from, start.radius, type, caster.positionXZ),
        yaw: start.yaw, y: 0.25, duration: 0.36,
      });
    }
    if (owner.kind === 'boss') {
      if (start.shape === 'cone') {
        this.ports.emitVfx?.({ ...effect('boss_breath', from, start.radius, type,
          along(from, start.yaw, start.radius)), yaw: start.yaw });
      } else if (start.shape === 'circle') {
        for (const s of shapes) {
          this.ports.emitVfx?.({
            ...effect('boss_slam', { x: s.x, z: s.z }, s.radius, type),
            y: 0.2, duration: 0.45,
          });
        }
      } else if (start.shape === 'line') {
        this.ports.emitVfx?.({
          ...effect('boss_beam', from, start.radius, type, along(from, start.yaw, start.length)),
          yaw: start.yaw, y: 0.75, duration: 0.42,
        });
      } else if (start.shape === 'ring') {
        this.ports.emitVfx?.({
          ...effect('boss_ring', from, start.radius, type),
          y: 0.2, duration: 0.5,
        });
      }
    } else if (action.vfxKind) {
      if (action.vfxKind === 'affix_arcane') {
        this.ports.emitVfx?.({
          ...effect('affix_arcane', from, start.radius, type, along(from, start.yaw, start.length)),
          yaw: start.yaw, y: 0.75, duration: 0.4,
        });
      } else {
        this.ports.emitVfx?.({
          ...effect(action.vfxKind, from, start.radius, type),
          fieldId: action.id, y: 0.2, duration: action.vfxKind === 'affix_molten_death' ? 0.55 : 0.4,
        });
      }
    } else if (kind === 'area') {
      this.ports.emitVfx?.({
        ...effect('troll_slam', from, start.radius, type),
        y: 0.18, duration: 0.4,
      });
    }
    const seen = new Set<string>();
    let vampiricFrom: Vec2 | undefined;
    for (const shape of shapes) {
      for (const unit of this.targets(shape)) {
        if (seen.has(unit.uid) || (kind === 'contact' && unit.uid !== action.targetUid)) continue;
        if (kind === 'contact' && !this.index.visible(from, unit.positionXZ)) continue;
        seen.add(unit.uid);
        const loss = this.ports.hit(owner, unit, raw, type, kind !== 'contact', from, action.name);
        if (kind === 'root' && unit.alive && loss > 0)
          unit.statuses.push({ kind: 'root', amount: 1, expiry: tick + affixes.frozen.rootTicks });
        if (caster?.alive && caster.affixes.includes('vampiric') && loss > 0) {
          caster.hp = Math.min(caster.maxHp, caster.hp + loss * affixes.vampiric.healFromLoss);
          vampiricFrom ??= unit.positionXZ;
        }
      }
    }
    if (vampiricFrom && caster?.alive) {
      this.ports.emitVfx?.({
        ...effect('affix_vampiric', vampiricFrom, 0.55, 'dark', caster.positionXZ),
        y: 0.7, color: 0xd93858, duration: 0.34,
      });
    }
  }

  /** An already flying bolt can still land after its source has died. */
  projectileLoss(owner: ProjectileOwner, loss: number): void {
    const caster = this.units.get(owner.casterId);
    if (loss > 0 && caster?.alive && caster.affixes.includes('vampiric')) {
      caster.hp = Math.min(caster.maxHp, caster.hp + loss * affixes.vampiric.healFromLoss);
      this.ports.emitVfx?.({
        ...effect('affix_vampiric', caster.positionXZ, 0.55, 'dark', caster.positionXZ),
        y: 0.7, color: 0xd93858, duration: 0.34,
      });
    }
  }

  step(tick: number): void {
    const allies = this.index.allies(this.alliesScratch);
    for (const b of this.brains.values()) {
      const u = this.units.get(b.uid)!;
      if (!u.alive) continue;
      b.moved = false;
      if (u.poise === 0 && tick >= b.staggerUntil) {
        u.poise = BOSS_POISE.max;
        this.ports.emitVfx?.({
          ...effect('boss_poise_recover', u.positionXZ, u.radius * 1.8, 'physical'),
          y: 0.2, duration: 0.45,
        });
      }
      u.targetUid = selectThreatTarget(u, allies, tick, candidate =>
        distanceSquaredXZ(u.positionXZ, candidate.positionXZ) <= playerThreat
          || this.index.visible(u.positionXZ, candidate.positionXZ));
      const target = u.targetUid ? this.index.get(u.targetUid) : undefined;
      if (u.tier === 'elite') this.eliteSkills(u, b, tick, target);
      const berserk = u.affixes.includes('berserk') && u.hp < u.maxHp * affixes.berserk.belowHp;
      if (berserk && !b.enraged) {
        b.enraged = true;
        this.ports.emitVfx?.({
          ...effect('affix_berserk', u.positionXZ, u.radius * 1.5, 'fire'),
          y: 0.55, color: 0xff4433, duration: 0.45,
        });
      } else if (!berserk && b.enraged) {
        b.enraged = false;
      }
      if (tick < b.staggerUntil) continue;
      if (loaded(u, tick, 'frozen')) {
        b.action = null;
        continue;
      }
      if (b.action) {
        if (tick >= b.action.due) {
          const action = b.action;
          b.ready[action.index] = tick + action.cooldown;
          b.lastRelease = tick;
          b.action = null;
          this.release(action, tick);
          this.ports.onWarning();
        }
        continue;
      }

      const dest = (target ?? this.ports.player).positionXZ;
      const def = u.kind === 'boss' ? BOSS_DEFS[u.templateId as BossId] : ENEMY_DEFS[u.templateId as EnemyTemplate];
      u.yaw = aim(u.positionXZ, dest);
      const sightRadius = 'behavior' in def && def.behavior.kind === 'projectile' ? .18 : 0;
      if (target && distanceSquaredXZ(u.positionXZ, dest) <= def.attackRange ** 2
          && this.index.visible(u.positionXZ, dest, sightRadius)) {
        this.windup(u, b, target, tick, berserk);
      } else if (!loaded(u, tick, 'root')) {
        let slow = 0;
        for (const s of u.statuses) if (s.kind === 'slow' && s.expiry > tick) slow = Math.max(slow, s.amount);
        const before = u.positionXZ;
        this.index.moveToward(u, dest, u.moveSpeed * (1 - slow) * (berserk ? 1 + affixes.berserk.moveBonus : 1) / 60);
        if (distanceSquaredXZ(before, u.positionXZ) > 1e-12) {
          u.yaw = aim(before, u.positionXZ);
          b.moved = true;
        }
      }
      if (u.kind === 'boss') this.moveParts(u);
    }
    this.index.separateEnemies();
    for (let i = 0; i < this.hazards.length;) {
      const hazard = this.hazards[i];
      if (tick < hazard.due) { i++; continue; }
      this.release(hazard, tick);
      if (hazard.repeat) {
        hazard.repeat--;
        hazard.start = tick;
        hazard.due = tick + affixes.molten.pulseTicks;
        i++;
      } else this.hazards.splice(i, 1);
    }
  }

  moveParts(boss: EnemyUnit): void {
    const c = Math.cos(boss.yaw), s = Math.sin(boss.yaw);
    for (const part of this.parts) {
      if (!part.alive || !part.part || part.bossUid !== boss.uid) continue;
      const { x, z } = part.part.offset;
      part.yaw = boss.yaw;
      part.positionXZ = this.index.project({
        x: boss.positionXZ.x + c * x + s * z, z: boss.positionXZ.z + c * z - s * x,
      }, part.radius);
      this.index.upsert(part);
    }
  }

  activeBossInfo(): { uid: string; bossId: BossId } | null {
    const u = this.boss;
    return u?.alive ? { uid: u.uid, bossId: u.templateId as BossId } : null;
  }

  bossHud(): BossHudSnapshot | null {
    const u = this.boss;
    if (!u?.alive) return null;
    const bossId = u.templateId as BossId, action = this.brains.get(u.uid)?.action;
    return {
      uid: u.uid, bossId, name: BOSS_DEFS[bossId].name, hpRatio: u.hp / u.maxHp,
      thresholds: [...BOSS_DEFS[bossId].thresholds],
      poiseRatio: (u.poise ?? BOSS_POISE.max) / BOSS_POISE.max,
      parts: this.parts.map(p => ({ uid: p.uid, name: p.part!.name, hpRatio: p.alive ? p.hp / p.maxHp : 0 })),
      windup: action ? { name: action.name, startTick: action.start, endTick: action.due } : null,
    };
  }

  telegraphs(tick: number): RenderTelegraphSnapshot[] {
    const result: RenderTelegraphSnapshot[] = [];
    const append = (a: Action, sourceKind: RenderTelegraphSnapshot['sourceKind']) => {
      const color = telegraphColor(a);
      a.shapes.forEach((shape, i) => result.push({
        ...shape, sourceKind, id: a.id + '/' + i, progress: Math.min(1, Math.max(0, (tick - a.start) / (a.due - a.start))),
        color, urgent: a.owner.kind === 'boss' || a.due - tick <= 18,
      }));
    };
    for (const brain of this.brains.values()) {
      const action = brain.action;
      if (!action || !this.units.get(brain.uid)?.alive) continue;
      append(action, action.owner.kind === 'boss' ? 'boss' : action.kind === 'area' ? 'slam' :
        action.kind === 'root' ? 'affix' : action.kind);
    }
    for (const hazard of this.hazards) append(hazard, 'affix');
    return result;
  }

  renderEntities(tick: number, flashOf?: (uid: string) => number): RenderEntitySnapshot[] {
    const result: RenderEntitySnapshot[] = [];
    for (const u of this.units.values()) {
      if (!u.alive) continue;
      const b = this.brains.get(u.bossUid ?? u.uid)!;
      const def = u.part ?? (u.kind === 'boss' ? BOSS_DEFS[u.templateId as BossId] : ENEMY_DEFS[u.templateId as EnemyTemplate]);
      const isElite = u.tier === 'elite';
      const frozen = loaded(u, tick, 'frozen');
      let auras: NonNullable<AuraElement>[] | undefined;
      const ua = u.aura;
      if (ua.fire && ua.fire.expiry > tick && ua.fire.units100 > 0) (auras ??= []).push('fire');
      if (ua.water && ua.water.expiry > tick && ua.water.units100 > 0) (auras ??= []).push('water');
      if (ua.ice && ua.ice.expiry > tick && ua.ice.units100 > 0) (auras ??= []).push('ice');
      if (ua.lightning && ua.lightning.expiry > tick && ua.lightning.units100 > 0) (auras ??= []).push('lightning');
      const extFlash = flashOf ? flashOf(u.uid) : 0;
      const hitFlash = extFlash > 0 ? extFlash : (loaded(u, tick, 'hit') ? 1 : 0);
      const eliteTint = 'tint' in def ? (TINT_HEX.get(def.tint) ?? Number.parseInt(def.tint.slice(1), 16)) : null;
      const snap: RenderEntitySnapshot = {
        uid: u.uid, kind: u.kind, faction: u.faction, assetId: def.assetId, height: def.height,
        x: u.positionXZ.x, z: u.positionXZ.z, yaw: u.yaw, radius: u.radius,
        hpRatio: u.hp / u.maxHp, shieldRatio: u.shield / u.maxHp,
        animState: tick < b.staggerUntil || frozen ? 'stagger' : b.action ? 'windup'
          : tick - b.lastRelease < 8 ? 'attack' : b.moved ? 'move' : 'idle',
        animPhase: b.action ? (tick - b.action.start) / (b.action.due - b.action.start) : ((tick - u.spawnTick) % 60) / 60,
        hitFlash, freezeTint: frozen ? 1 : 0, ditherFade: 0, isElite,
        eliteTint,
        eliteAffixes: isElite ? [...u.affixes] : undefined,
        moveReason: u.spawnTick === tick ? 'spawn' : this.index.movement.get(u.bossUid ?? u.uid),
        bossUid: u.bossUid ?? null, partUid: u.partUid ?? null,
        poiseRatio: u.poise === undefined ? null : u.poise / BOSS_POISE.max,
        ...(auras ? { auras } : {}),
      };
      result.push(snap);
    }
    return result;
  }
}
