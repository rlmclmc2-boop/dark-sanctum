import { isSpecial, MODULE_BY_ID, PET_DEFS } from '../data';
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
const labels = { xp: '经验', gold: '金币', shards: '碎片', crystals: '结晶', equipment: '装备' };
const byDistance = (point: Vec2) => (a: GroundDrop, b: GroundDrop) =>
  distanceSquaredXZ(a.position, point) - distanceSquaredXZ(b.position, point) || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0);

export class RaidLoot {
  readonly history: Origin[] = [];
  private readonly ground = new Map<string, GroundDrop>();
  private readonly issued = new Set<string>();
  readonly petPosition: Vec2 = { x: -1.15, z: 0.35 };
  petYaw = 0;
  petMoving = false;
  private following = false;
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
    const place = () => {
      const angle = n++ * 2.4;
      return this.index.project({ x: at.x + Math.cos(angle) * 0.32, z: at.z + Math.sin(angle) * 0.32 }, 0.05);
    };
    for (const kind of ['xp', 'gold', 'shards', 'crystals'] as const) {
      if (!bundle[kind]) continue;
      const id = uid + ':' + kind;
      this.ground.set(id, { uid: id, kind, position: place(), origin });
    }
    for (const item of bundle.items) this.ground.set(item.uid, { uid: item.uid, kind: 'equipment', item, position: place() });
    for (const module of bundle.modules)
      this.ground.set(module.uid, { uid: module.uid, kind: 'module', module, position: place() });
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
    const contacts: GroundDrop[] = [];
    for (const d of this.ground.values()) {
      if (!withinPickupRadius(player.x - d.position.x, player.z - d.position.z, utility)) d.blocked = false;
      else if (!d.blocked) contacts.push(d);
    }
    return contacts.sort(byDistance(player));
  }

  petGone(save: SaveDataV2) { return save.activeRaid!.protected.some(entry => entry.reason === 'escort'); }

  petContact(player: Vec2, save: SaveDataV2, run: VolatileRaid, utility: MetaUtilityStats, playerYaw = 0) {
    if (this.petGone(save)) return;
    const raid = save.activeRaid!, pet = PET_DEFS[raid.petId], pos = this.petPosition;
    const room = bagUsed(raid, run) < utility.bagCapacity;
    const byPet = byDistance(pos);
    let closest: GroundDrop | undefined;
    for (const d of this.ground.values()) {
      if (d.blocked || distanceSquaredXZ(d.position, player) > pet.searchRadius ** 2) continue;
      if (d.kind !== 'xp' && d.kind !== 'gold' &&
        !(pet.collectCommon && room && d.kind === 'equipment' && !isSpecial(d.item.rarity))) continue;
      if (!closest || byPet(d, closest) < 0) closest = d;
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
    this.petMoving = false;
    if (shouldMove) {
      // Ease toward the anchor while retaining full speed for pickups and long returns.
      const speed = follow && !closest ? Math.min(pet.moveSpeed, distance * 5) : pet.moveSpeed;
      const next = this.index.steer(raid.petId, pos, this.index.project(to, radius), speed / 60, radius);
      this.petMoving = distanceSquaredXZ(next, pos) > 1e-12;
      if (this.petMoving) this.petYaw = Math.atan2(next.x - pos.x, next.z - pos.z);
      Object.assign(pos, next);
    }
    return closest && distanceSquaredXZ(closest.position, pos) <= pet.contactRadius ** 2 ? closest : undefined;
  }

  collectLoose(run: VolatileRaid, drop: Exclude<GroundDrop, GroundItem>, xp: (base: number) => void) {
    if (!this.ground.delete(drop.uid)) return false;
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

  confirm(drop: GroundItem, displaced?: EquipmentItem) {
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
    const list: RenderLootDropSnapshot[] = [];
    for (const d of this.ground.values()) {
      if (distanceSquaredXZ(player, d.position) > 42 ** 2) continue;
      list.push({ uid: d.uid, kind: d.kind, x: d.position.x, z: d.position.z,
        rarity: d.kind === 'equipment' ? d.item.rarity : null, unextracted: false,
        label: d.kind === 'module' ? MODULE_BY_ID[d.module.id].name : labels[d.kind] });
    }
    return list;
  }
}
