import { isSpecial, LEGENDARIES, MODULE_BY_ID, PET_DEFS, RARITY_META } from '../data';
import { bagUsed, changeProtection, distanceSquaredXZ, rollRaidDrop, withinPickupRadius,
  type LootStreams, type RaidDropSource } from '../systems';
import type { EquipmentItem, MetaUtilityStats, ModuleInstance, RenderLootDropSnapshot, SaveDataV2, Vec2,
  VolatileRaid } from '../types/game';
import type { SpatialIndex } from './SpatialIndex';

type Money = 'gold' | 'shards' | 'crystals';
type Origin = { bundle: ReturnType<typeof rollRaidDrop>; collected: Money[] };
export type GroundDrop = {
  uid: string; position: Vec2; blocked?: boolean;
} & ({ kind: Money | 'xp'; origin: Origin } | { kind: 'module'; module: ModuleInstance }
  | { kind: 'equipment'; item: EquipmentItem });

type GroundItem = Extract<GroundDrop, { kind: 'equipment' }>;
type SnapshotCandidate = { drop: GroundDrop; distSq: number; priority: number };
const labels = { xp: '经验', gold: '金币', shards: '碎片', crystals: '结晶' };
const slots = { weapon: '武器', clothes: '护甲', shoes: '战靴', amulet: '护符', ring: '戒指' };
const legendaryNames = new Map(LEGENDARIES.map(entry => [entry.id, entry.name]));
function equipmentLabel(item: EquipmentItem) {
  return (item.legendaryId && legendaryNames.get(item.legendaryId)) ?? RARITY_META[item.rarity].label + slots[item.slot];
}

export function equipmentNotice(item: EquipmentItem) {
  return { uid: item.uid, displayId: item.legendaryId ?? item.slot, rarity: item.rarity,
    label: equipmentLabel(item), note: slots[item.slot] };
}
const LOOSE_SNAPSHOT_CAP = 64;
const SNAPSHOT_RANGE_SQ = 42 * 42;
const byDistance = (point: Vec2) => (a: GroundDrop, b: GroundDrop) =>
  distanceSquaredXZ(a.position, point) - distanceSquaredXZ(b.position, point) || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0);
const compareLoose = (a: SnapshotCandidate, b: SnapshotCandidate) =>
  a.distSq - b.distSq || b.priority - a.priority || (a.drop.uid < b.drop.uid ? -1 : a.drop.uid > b.drop.uid ? 1 : 0);
const compareMerged = (a: SnapshotCandidate, b: SnapshotCandidate) =>
  b.priority - a.priority || a.distSq - b.distSq || (a.drop.uid < b.drop.uid ? -1 : a.drop.uid > b.drop.uid ? 1 : 0);

function snapshotPriority(drop: GroundDrop): number {
  if (drop.kind === 'equipment') {
    switch (drop.item.rarity) {
      case 'rainbow': return 10;
      case 'gold': return 9;
      case 'blue': return 6;
      case 'green': return 5;
      case 'white': return 4;
    }
  }
  switch (drop.kind) {
    case 'module': return 8;
    case 'crystals': return 7;
    case 'shards': return 3;
    case 'gold': return 2;
    case 'xp': return 1;
  }
}

function isProtectedSnapshot(drop: GroundDrop): boolean {
  return drop.kind === 'equipment' || drop.kind === 'module' || drop.kind === 'crystals';
}

export class RaidLoot {
  readonly history: Origin[] = [];
  private readonly ground = new Map<string, GroundDrop>();
  private readonly issued = new Set<string>();
  readonly petPosition: Vec2 = { x: -1.15, z: 0.35 };
  petYaw = 0;
  petMoving = false;
  lastCollector: 'player' | 'pet' = 'player';
  lastCollectedOrigin: Vec2 | null = null;
  private following = false;
  private petTargetUid: string | null = null;
  private readonly protectedBuf: SnapshotCandidate[] = [];
  private readonly looseBuf: SnapshotCandidate[] = [];
  private readonly mergedBuf: SnapshotCandidate[] = [];
  candidate?: GroundItem;

  constructor(private readonly index: SpatialIndex, private readonly streams: LootStreams) {}

  drop(save: SaveDataV2, run: VolatileRaid, source: RaidDropSource, at: Vec2) {
    const uid = run.raidId + ':' + source.uid;
    if (this.issued.has(uid)) return false;
    const bundle = rollRaidDrop(save, { ...source, uid }, this.streams, new Set(run.banned));
    this.issued.add(uid);
    const origin: Origin = { bundle, collected: [] };
    this.history.push(origin);
    if (source.playerKill) {
      const progress = run.progress;
      progress.kills++;
      if (source.bossSerial) {
        const ordinal = (source.bossSerial - 1) % 4 + 1;
        if (source.bossSerial <= 4) progress.firstCycleBosses.push(ordinal);
        if (!progress.allBossesDefeated.includes(ordinal)) progress.allBossesDefeated.push(ordinal);
      }
    }
    let n = 0;
    const place = (radius: number) => {
      const angle = n++ * 2.4;
      return this.index.project({ x: at.x + Math.cos(angle) * radius, z: at.z + Math.sin(angle) * radius }, 0.05);
    };
    let looseIndex = 0;
    for (const kind of ['xp', 'gold', 'shards', 'crystals'] as const) {
      if (!bundle[kind]) continue;
      const id = uid + ':' + kind;
      this.ground.set(id, { uid: id, kind, position: place(Math.min(1.04, 0.32 + looseIndex++ * 0.18)), origin });
    }
    bundle.items.forEach((item, index) => {
      this.ground.set(item.uid, {
        uid: item.uid, kind: 'equipment', item, position: place(Math.min(1.04, 0.32 + index * 0.36)),
      });
    });
    bundle.modules.forEach((module, index) => {
      this.ground.set(module.uid, {
        uid: module.uid, kind: 'module', module, position: place(Math.min(1.10, 0.90 + index * 0.20)),
      });
    });
    return true;
  }

  getItem(uid: string) {
    const drop = this.ground.get(uid);
    return drop?.kind === 'equipment' ? drop : undefined;
  }

  nearby(player: Vec2, utility: MetaUtilityStats) {
    const ids = new Set<string>();
    for (const d of this.ground.values()) {
      if (d.kind === 'equipment' && withinPickupRadius(player.x - d.position.x, player.z - d.position.z, utility)) ids.add(d.uid);
    }
    return ids;
  }

  /** Collect the owner's contacts first. The pet rechecks availability after every owner action. */
  contacts(player: Vec2, utility: MetaUtilityStats) {
    this.petTargetUid = null;
    if (!this.ground.size) return [];
    const contacts: GroundDrop[] = [];
    for (const d of this.ground.values()) {
      if (!withinPickupRadius(player.x - d.position.x, player.z - d.position.z, utility)) d.blocked = false;
      else if (!d.blocked) contacts.push(d);
    }
    return contacts.length > 1 ? contacts.sort(byDistance(player)) : contacts;
  }

  petGone(save: SaveDataV2) { return save.activeRaid!.protected.some(entry => entry.reason === 'escort'); }

  petContact(player: Vec2, save: SaveDataV2, run: VolatileRaid, utility: MetaUtilityStats, playerYaw = 0) {
    this.petTargetUid = null;
    if (this.petGone(save)) return;
    const raid = save.activeRaid!, pet = PET_DEFS[raid.petId], pos = this.petPosition;
    const room = bagUsed(raid, run) < utility.bagCapacity;
    const searchSq = pet.searchRadius * pet.searchRadius;
    const px = player.x, pz = player.z, posX = pos.x, posZ = pos.z;
    let closest: GroundDrop | undefined;
    let closestDistSq = Infinity;
    for (const d of this.ground.values()) {
      if (d.blocked) continue;
      const dxp = d.position.x - px, dzp = d.position.z - pz;
      if (dxp * dxp + dzp * dzp > searchSq) continue;
      if (d.kind !== 'xp' && d.kind !== 'gold' &&
        !(pet.collectCommon && room && d.kind === 'equipment' && !isSpecial(d.item.rarity))) continue;
      const dx = d.position.x - posX, dz = d.position.z - posZ;
      const distSq = dx * dx + dz * dz;
      if (!closest || distSq < closestDistSq || (distSq === closestDistSq && d.uid < closest.uid)) {
        closest = d;
        closestDistSq = distSq;
      }
    }
    const follow = raid.petId === 'pet-4';
    const sin = Math.sin(playerYaw), cos = Math.cos(playerYaw);
    const radius = 0.22;
    const anchor = follow ? this.index.project({
      x: player.x - 0.95 * sin + 0.85 * cos, z: player.z - 0.95 * cos - 0.85 * sin,
    }, radius) : player;
    const to = closest?.position ?? anchor;
    const distance = Math.sqrt(distanceSquaredXZ(to, pos));
    if (closest) this.following = false;
    else if (follow) this.following = this.following ? distance >= 0.75 : distance > 1.65;
    const shouldMove = closest ? distance > pet.contactRadius : follow ? this.following : distance > 1.25;
    const wasMoving = this.petMoving;
    this.petMoving = false;
    if (shouldMove) {
      // Ease toward the anchor while retaining full speed for pickups and long returns.
      const speed = follow && !closest ? Math.min(pet.moveSpeed, distance * 5) : pet.moveSpeed;
      const next = this.index.steer(raid.petId, pos, this.index.project(to, radius), speed / 60, radius);
      this.petMoving = distanceSquaredXZ(next, pos) > 1e-12;
      if (this.petMoving) {
        const targetYaw = Math.atan2(next.x - pos.x, next.z - pos.z);
        if (wasMoving) {
          const delta = Math.atan2(Math.sin(targetYaw - this.petYaw), Math.cos(targetYaw - this.petYaw));
          this.petYaw += delta * 0.28;
        } else {
          this.petYaw = targetYaw;
        }
      }
      Object.assign(pos, next);
    }
    const picked = closest && distanceSquaredXZ(closest.position, pos) <= pet.contactRadius ** 2 ? closest : undefined;
    if (picked) this.petTargetUid = picked.uid;
    return picked;
  }

  collectLoose(run: VolatileRaid, drop: Exclude<GroundDrop, GroundItem>, xp: (base: number) => void) {
    if (!this.ground.delete(drop.uid)) return false;
    this.recordCollector(drop);
    if (drop.kind === 'module') run.pool.push({ ...drop.module });
    else if (drop.kind === 'xp') xp(drop.origin.bundle.xp);
    else {
      run.currency[drop.kind] += drop.origin.bundle[drop.kind];
      drop.origin.collected.push(drop.kind);
    }
    return true;
  }

  acceptOrdinary(save: SaveDataV2, run: VolatileRaid, drop: GroundItem, replaceUid?: string) {
    const result = changeProtection({ save, run }, { kind: 'pickup', item: drop.item, replaceUid });
    if (result.persistent) throw new Error('装备需要先确认魂绑');
    this.confirm(drop, result.displaced);
    return result.run;
  }

  private recordCollector(drop: GroundDrop) {
    this.lastCollector = this.petTargetUid === drop.uid ? 'pet' : 'player';
    this.lastCollectedOrigin = { ...drop.position };
    if (this.lastCollector === 'pet') this.petTargetUid = null;
  }

  confirm(drop: GroundItem, displaced?: EquipmentItem) {
    this.recordCollector(drop);
    this.ground.delete(drop.uid);
    if (this.candidate === drop) this.candidate = undefined;
    if (displaced) this.ground.set(displaced.uid, {
      uid: displaced.uid, position: { ...drop.position }, kind: 'equipment', item: displaced, blocked: true,
    });
  }

  decline() {
    if (this.candidate) this.candidate.blocked = true;
    this.candidate = undefined;
  }

  offer(run: VolatileRaid) {
    if (!this.candidate) return null;
    const equipped = new Set(Object.values(run.equipped));
    return { candidate: structuredClone(this.candidate.item), replaceableUids: run.items
      .filter(i => !i.locked && !equipped.has(i.uid) && !run.escort?.uids.includes(i.uid)).map(i => i.uid) };
  }

  snapshots(player: Vec2): RenderLootDropSnapshot[] {
    if (!this.ground.size) return [];
    const protectedDrops = this.protectedBuf;
    const looseDrops = this.looseBuf;
    const merged = this.mergedBuf;
    protectedDrops.length = 0;
    looseDrops.length = 0;
    merged.length = 0;
    const px = player.x, pz = player.z;
    for (const drop of this.ground.values()) {
      const dx = px - drop.position.x, dz = pz - drop.position.z;
      const distSq = dx * dx + dz * dz;
      if (distSq > SNAPSHOT_RANGE_SQ) continue;
      const entry: SnapshotCandidate = { drop, distSq, priority: snapshotPriority(drop) };
      if (isProtectedSnapshot(drop)) protectedDrops.push(entry);
      else looseDrops.push(entry);
    }
    if (looseDrops.length > LOOSE_SNAPSHOT_CAP) {
      looseDrops.sort(compareLoose);
      looseDrops.length = LOOSE_SNAPSHOT_CAP;
    }
    for (let i = 0; i < protectedDrops.length; i++) merged.push(protectedDrops[i]);
    for (let i = 0; i < looseDrops.length; i++) merged.push(looseDrops[i]);
    if (merged.length > 1) merged.sort(compareMerged);
    const out: RenderLootDropSnapshot[] = new Array(merged.length);
    for (let i = 0; i < merged.length; i++) {
      const drop = merged[i].drop;
      out[i] = {
        uid: drop.uid,
        kind: drop.kind,
        x: drop.position.x,
        z: drop.position.z,
        rarity: drop.kind === 'equipment' ? drop.item.rarity : null,
        unextracted: drop.kind === 'equipment' && (drop.item.unextracted || isSpecial(drop.item.rarity)),
        label: drop.kind === 'module'
          ? MODULE_BY_ID[drop.module.id].name
          : drop.kind === 'equipment'
            ? equipmentLabel(drop.item)
            : labels[drop.kind],
      };
    }
    protectedDrops.length = 0;
    looseDrops.length = 0;
    merged.length = 0;
    return out;
  }
}
