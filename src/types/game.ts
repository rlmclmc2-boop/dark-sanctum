import type { DuoId, ModuleId, ModuleInstance, SpellLink } from './spells';
export type * from './spells';

export type ClassId = 'hero-4';
export type PetId = 'pet-0' | 'pet-1' | 'pet-2' | 'pet-3' | 'pet-4' | 'pet-5';
export type ArenaId = 'crypt' | 'marsh' | 'foundry' | 'citadel';
export type Torment = 1 | 2 | 3 | 4 | 5 | 6;
export type EnemyTier = 'normal' | 'enhanced' | 'elite' | 'boss';
export type BossId = 'boss_golem' | 'boss_hydra' | 'boss_omega' | 'boss_dragon';
export type Vec2 = { x: number; z: number };
export type Faction = 'ally' | 'enemy' | 'neutral';
export type AuraElement = 'fire' | 'water' | 'ice' | 'lightning' | null;
export type DamageType = NonNullable<AuraElement> | 'physical' | 'arcane' | 'poison' | 'dark';
export interface CombatStats {
  maxHp: number;
  spellPower: number;
  armor: number;
  moveSpeed: number;
  castSpeed: number;
  critChance: number;
  critDamage: number;
  cooldownReduction: number;
  lifesteal: number;
  areaBonus: number;
  projectileCount: number;
  chainCount: number;
  pierceCount: number;
  splitCount: number;
  maxMinions: number;
  minionDamage: number;
  minionHp: number;
  elementalMastery: number;
  triggerChance: number;
  triggerCdr: number;
}
export type StatKey = keyof CombatStats;
export type StatBonuses = Partial<CombatStats>;
export interface MetaUtilityStats {
  pickupRadius: number;
  xpGain: number;
  magicFind: number;
  bagCapacity: number;
  extractionTicks: number;
  rerolls: number;
  bans: number;
}
export type RuleOverrides = Partial<Record<LegendaryId, boolean>>;
export interface CombatEntity {
  uid: string;
  kind: 'player' | 'minion' | 'colossus' | 'enemy' | 'boss' | 'part' | 'pet';
  faction: Faction;
  ownerId: string;
  positionXZ: Vec2;
  radius: number;
  alive: boolean;
  targetable: boolean;
  hp: number;
  maxHp: number;
  shield: number;
  armor: number;
  resists: Record<DamageType, number>;
  aura: Partial<Record<NonNullable<AuraElement>, { units100: number; expiry: number }>>;
  statuses: { kind: string; expiry: number; amount: number }[];
  targetUid: string | null;
  spawnTick: number;
  bossUid?: string;
  partUid?: string;
  poise?: number;
}
export interface ProjectileOwner {
  faction: Faction;
  ownerId: string;
  sourceId: string;
  casterId: string;
  kind: 'player' | 'minion' | 'attacker' | 'enemy' | 'boss' | 'environment';
}
export interface ArenaLayout {
  id: ArenaId;
  min: number;
  max: number;
  spawn: Vec2;
  pillars: (Vec2 & { radius: number })[];
  chests: Vec2[];
  extraction: (Vec2 & { radius: number }) | null;
  enemyRing: [number, number];
  bossRing: [number, number];
}

export type Rarity = 'white' | 'green' | 'blue' | 'gold' | 'rainbow';
export type EquipSlot = 'weapon' | 'clothes' | 'shoes' | 'amulet' | 'ring1' | 'ring2';
export type EquipVisualSlot = Exclude<EquipSlot, 'ring1' | 'ring2'> | 'ring';
export type LegendaryId = 'leg_stormfork' | 'leg_mobius' | 'leg_fission' | 'leg_foundry'
  | 'leg_froststep' | 'leg_veil' | 'leg_crown' | 'leg_triune' | 'leg_fracture' | 'leg_eclipse';
export interface LegendaryDef {
  id: LegendaryId;
  name: string;
  slot: EquipVisualSlot;
  rarity: 'gold' | 'rainbow';
  baseStats: StatBonuses;
  description: string;
  params: Readonly<Record<string, number | readonly number[]>>;
}
export interface Affix { stat: StatKey; value: number }
export interface EquipmentItem {
  uid: string;
  slot: EquipVisualSlot;
  rarity: Rarity;
  iLvl: number;
  rank: number;
  locked: boolean;
  unextracted: boolean;
  foundry: boolean;
  affixes: Affix[];
  baseStats: StatBonuses;
  legendaryId?: LegendaryId;
}
export type Equipment = Partial<Record<EquipSlot, string>>;
export type Currency = { gold: number; shards: number; embers: number; crystals: number };
export type Cost = Pick<Currency, 'embers' | 'crystals'>;
export type MetaNodeId = 'bag' | 'magicFind' | 'xp' | 'magnet' | 'extraction' | 'reroll' | 'blessing'
  | 'duo' | 'fourth' | 'ban' | 'links' | 'soul' | 'reforge' | 'starter'
  | 'paragonHp' | 'paragonPower' | 'paragonMastery' | 'paragonMinion';
export type MetaLevels = Partial<Record<MetaNodeId, number>>;
export interface MetaNodeDef {
  id: MetaNodeId;
  name: string;
  tier: 'beginner' | 'forbidden' | 'paragon';
  costs: readonly Cost[];
  bonus: Readonly<Record<string, number>>;
}
export interface AchievementDef {
  id: number;
  name: string;
  reward: Cost;
  metric: 'extractions' | 'kills' | 'reactions' | 'peakAmplified' | 'peakReaction' | 'peakMinions'
    | 'fusions' | 'bosses' | 'salvaged' | 'gold' | 'rainbow' | 'torment' | 'arenas';
  threshold: number;
}
export interface AchievementState {
  kills: number;
  salvaged: number;
  extracted: { arena: ArenaId; torment: Torment }[];
  earned: number[];
  claimed: number[];
}
export interface TutorialState {
  active: boolean;
  step: 1 | 2 | 3 | 4 | 5;
  completed: boolean;
  skipped: boolean;
  stepsDone: number[];
}
export interface GameSettings {
  masterVolume: number;
  bgmVolume: number;
  sfxVolume: number;
  ambientVolume: number;
  uiVolume: number;
  muted: boolean;
  cameraShake: boolean;
  damageNumbers: boolean;
  showFps: boolean;
  graphicsQuality: 'low' | 'medium' | 'high';
  reducedMotion: boolean;
}
export interface PermanentState {
  classId: ClassId;
  currency: Currency;
  stash: EquipmentItem[];
  pending: EquipmentItem[];
  shardFifths: number;
  selectedPetId: PetId;
  unlockedPets: PetId[];
  highestTorment: Torment;
  meta: MetaLevels;
  starter: SpellLink[];
  starterPool: { uid: string; id: ModuleId }[];
  loadout: Equipment;
  achievements: AchievementState;
}
export interface RaidProgress {
  kills: number;
  reactions: number;
  peakReaction: number;
  peakAmplified: number;
  peakMinions: number;
  fusions: number;
  /** First-cycle ordinals killed by the player's faction in this raid. */
  firstCycleBosses: number[];
  /** Distinct boss ordinals across every cycle, for the four-boss achievement. */
  allBossesDefeated: number[];
}
export interface ActiveRaidState {
  raidId: string;
  startRevision: number;
  arena: ArenaId;
  torment: Torment;
  petId: PetId;
  seed: number;
  bringIn: { slot: EquipSlot; item: EquipmentItem }[];
  protected: ({ reason: 'soul' | 'bag'; item: EquipmentItem }
    | { reason: 'escort'; item: EquipmentItem; completedTick: number })[];
  volatileCheckpoint: { tick: number; carried: number; escortUids: string[] };
  seq: number;
}
/** Ephemeral only. No reload path can reconstruct a win from the checkpoint. */
export interface VolatileRaid {
  raidId: string;
  seq: number;
  tick: number;
  level: number;
  xp: number;
  hp: number;
  shield: number;
  blinkCharges: number;
  links: SpellLink[];
  pool: ModuleInstance[];
  duos: DuoId[];
  rerolls: number;
  bans: number;
  banned: ModuleId[];
  pendingChoices: number[];
  currency: Currency;
  items: EquipmentItem[];
  equipped: Equipment;
  escort: { uids: string[]; dueTick: number } | null;
  progress: RaidProgress;
}
export type RaidOutcome = 'extracted' | 'death' | 'abandoned' | 'interrupted';
export type RaidRecap = DeepReadonly<{
  durationSeconds: number;
  kills: number;
  causeOfDeath: string | null;
  secondsToFirstWindow: number;
  unslottedModules: number;
  newlyEarnedAchievements: { id: number; name: string; embers: number }[];
}>;
export interface Settlement {
  raidId: string;
  outcome: RaidOutcome;
  arena: ArenaId;
  torment: Torment;
  returned: string[];
  lost: string[];
  currency: Currency;
  unlocked: Torment;
  recap?: RaidRecap;
}
export type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
export type LegacyHistory = DeepReadonly<{
  selectedClassId: string;
  classProgress: Record<string, { level: number; xp: number; paragonLevel: number }>;
  unlockedZones: string[];
  highestRiftCleared: number;
  statsSummary: object;
  deprecated: unknown;
  migrationConflicts: { key: string; index: number; uid: string; evidence: unknown }[];
  excessRanks: { uid: string; excess: number }[];
}>;
export interface SaveDataV2 {
  version: 2;
  revision: number;
  migrationSourceHash: string | null;
  permanent: PermanentState;
  activeRaid: ActiveRaidState | null;
  lastSettlement: Settlement | null;
  settings: GameSettings;
  legacyHistory: LegacyHistory | null;
  tutorial: TutorialState;
}
export type SessionPhase = 'boot' | 'fault' | 'readonly' | 'sanctuary' | 'combat' | 'paused' | 'fullBag'
  | 'levelUp' | 'committing' | 'result';
export type CommandKind = 'inspect' | 'previewVolume' | 'recover' | 'newSave' | 'equip' | 'unequip' | 'pet' | 'unlockPet'
  | 'editLinks' | 'lock' | 'claimPending' | 'buyNode' | 'enhance' | 'salvage' | 'reforge' | 'gamble'
  | 'claim' | 'depart' | 'move' | 'blink' | 'pause' | 'bagStore' | 'bagTake' | 'escort' | 'swap'
  | 'decline' | 'retryPickup' | 'settings' | 'resume' | 'abandon' | 'choose' | 'reroll' | 'ban'
  | 'retry' | 'return' | 'tutorial';
export interface Command {
  sessionId: string;
  raidId: string | null;
  revision: number;
  requestId: string;
  kind: CommandKind;
  payload: Readonly<Record<string, unknown>>;
}
export interface Receipt<T = unknown> {
  requestId: string;
  revision: number;
  ok: boolean;
  reason: string;
  value?: T;
}
export type UpgradeChoice = { kind: 'module'; id: ModuleId } | { kind: 'expand'; chain: number }
  | { kind: 'stat'; stat: 'spellPower' | 'maxHp' | 'elementalMastery' | 'armor'; value: number }
  | { kind: 'duo'; id: DuoId };
export type LevelUpOfferView = DeepReadonly<{
  offerId: string; generation: number; level: number; choices: UpgradeChoice[];
  rerollsLeft: number; bansLeft: number; remainingLevelUps: number;
}>;
export type FullBagOfferView = DeepReadonly<{ candidate: EquipmentItem; replaceableUids: string[] }>;
export type RecoveryMode = 'missing' | 'corrupt' | 'recovery';
export type RecoveryState = DeepReadonly<{
  mode: RecoveryMode | 'future' | 'inaccessible'; canRecover: boolean; canCreate: boolean;
}>;
export type PendingConfirmation = DeepReadonly<{
  requestId: string; revision: number; kind: CommandKind; targetUids: string[];
  consequence: string; cost: Currency; balanceBefore: Currency; balanceAfter: Currency;
}>;

/** XZ ground positions in metres, yaw in radians, colours in packed RGB. */
export type RenderEntitySnapshot = DeepReadonly<{
  uid: string; kind: CombatEntity['kind']; faction: Faction; assetId: string; height: number;
  x: number; z: number; yaw: number; radius: number; hpRatio: number; shieldRatio: number;
  animState: 'idle' | 'move' | 'windup' | 'attack' | 'hit' | 'stagger' | 'death';
  animPhase: number; hitFlash: number; freezeTint: number; ditherFade: number;
  isElite: boolean; eliteTint: number | null; bossUid: string | null; partUid: string | null; poiseRatio: number | null;
  aimYaw?: number;
  moveReason?: 'walk' | 'blink' | 'dash' | 'knockback' | 'spawn' | 'teleport';
  eliteAffixes?: readonly string[];
  attackEventId?: number;
  attackerAims?: readonly { uid: string; yaw: number; firing: boolean }[];
  auras?: readonly NonNullable<AuraElement>[];
}>;
export type RenderProjectileSnapshot = DeepReadonly<{
  uid: string; kind: ProjectileOwner['kind']; element: DamageType | null;
  x: number; z: number; y: number; vx: number; vz: number; radius: number; scale: number; color: number;
}>;
export type RenderTelegraphSnapshot = DeepReadonly<{
  id: string; shape: 'circle' | 'ring' | 'line' | 'cone'; x: number; z: number; yaw: number;
  radius: number; innerRadius: number; length: number; angleDeg: number; progress: number; color: number; urgent: boolean;
  sourceKind?: 'contact' | 'projectile' | 'charge' | 'slam' | 'eruption' | 'boss' | 'affix';
}>;
export type RenderLootDropSnapshot = DeepReadonly<{
  uid: string; x: number; z: number; rarity: Rarity | null;
  kind: 'equipment' | 'module' | 'xp' | 'gold' | 'shards' | 'crystals'; label: string; unextracted: boolean;
}>;
export type RenderPortalSnapshot = DeepReadonly<{
  active: boolean; x: number; z: number; radius: number; progress: number; remainingSeconds: number;
  nextWindowSeconds: number;
  /** The current tick has already been counted. The closing tick is excluded. */
  heldTicks?: number; requiredTicks?: number; windowEndExclusive?: number; nextOpenTick?: number;
  canFinish?: boolean;
}>;
export type RenderVfxEvent = DeepReadonly<{
  kind: string; x: number; y: number; z: number; yaw: number; radius: number;
  endX: number | null; endZ: number | null; element: DamageType | null; color: number;
  scale: number; duration: number; label: string | null;
  targetUids?: readonly string[];
  /** Stable for one field instance, including overlapping casts at the same position. */
  fieldId?: string;
}>;
export type FloatingTextEvent = DeepReadonly<{
  id: string; tier: 0 | 1 | 2 | 3; kind: 'damage' | 'heal' | 'shield' | 'break' | 'fusion' | 'triune' | 'reaction';
  damageType: DamageType | null; amount: number; x: number; y: number; z: number; targetUid: string;
  isCrit: boolean; isKill: boolean; absorbed: number;
  recipeLabel?: string;
  sourceX?: number;
  sourceZ?: number;
}>;
export type BossPartHud = DeepReadonly<{
  /** Use the part's catalog name, including its side. */
  uid: string; name: string; hpRatio: number;
}>;
export type BossHudSnapshot = DeepReadonly<{
  uid: string; bossId: BossId; name: string; hpRatio: number; poiseRatio: number;
  /** Remaining HP ratios for entry into phases two and three, in that order. */
  thresholds?: readonly [number, number];
  parts: readonly BossPartHud[];
  windup: { name: string; startTick: number; endTick: number } | null;
}>;
/** The player is projected separately and is excluded from entities. */
export type WorldSnapshot = DeepReadonly<{
  tick: number; arena: ArenaId; torment: Torment; player: RenderEntitySnapshot;
  entities: RenderEntitySnapshot[]; projectiles: RenderProjectileSnapshot[];
  telegraphs: RenderTelegraphSnapshot[]; lootDrops: RenderLootDropSnapshot[];
  portal: RenderPortalSnapshot; bossHud: BossHudSnapshot | null; activeEffects: RenderVfxEvent[];
  ambientEvent: { kind: 'acidRain' | 'eruption'; startTick: number; endTick: number } | null;
}>;
/** One confirmed acquisition. Deduplicate by sessionId, raidId and seq, never by uid alone. */
export interface PickupNotice {
  readonly sessionId: string;
  readonly raidId: string;
  readonly tick: number;
  readonly seq: number;
  readonly kind: RenderLootDropSnapshot['kind'] | UpgradeChoice['kind'];
  readonly source: 'player' | 'pet' | 'swap' | 'levelUp';
  readonly uid: string;
  readonly requestId?: string;
  readonly displayId: string;
  readonly label: string;
  readonly rarity?: Rarity;
  readonly protection?: 'volatile' | ActiveRaidState['protected'][number]['reason'];
  readonly bagUsed?: number;
  readonly bagCapacity?: number;
  readonly note?: string;
}
export type HudSnapshot = DeepReadonly<{
  sessionId: string; raidId: string | null; revision: number; phase: SessionPhase;
  tick: number; hp: number; shield: number; level: number; xp: number; xpNext: number;
  blinkCharges: number; stats: CombatStats; utility: MetaUtilityStats; currency: Currency;
  equipped: Equipment; links: SpellLink[]; tutorial: TutorialState;
  cooldowns: { uid: string; start: number; end: number }[];
  arena: ArenaId; torment: Torment; kills: number; elapsedSeconds: number;
  bagCount: number; bagUsed?: number; bagCapacity: number; volatileCount: number; protectedCount: number;
  pickupFeed?: readonly PickupNotice[];
  minionCount: number; minionCap: number; bossHud: BossHudSnapshot | null; portal: RenderPortalSnapshot | null;
  levelUpOffer: LevelUpOfferView | null; fullBagOffer: FullBagOfferView | null;
  toastQueue: { id: string; message: string; persistent: boolean }[];
  readOnlyReason: string | null; recoveryState: RecoveryState | null; pendingConfirm: PendingConfirmation | null;
  unslottedPoolCount?: number;
  unslottedCategories?: Readonly<Record<'core' | 'summon' | 'trigger' | 'modifier', number>>;
  blinkRejectedTick?: number;
  blinkRejectReason?: 'no_charge' | 'blocked';
  lastRecap?: RaidRecap;
}>;
export interface GameCommandDispatch {
  dispatch(command: DeepReadonly<Command>): DeepReadonly<Receipt>;
}
/** Frame projections and one-shot events have separate lifetimes. */
export interface V2EnginePorts {
  render(world: WorldSnapshot, interpolation: number): void;
  emitVfx(event: RenderVfxEvent): void;
  emitFloatingText(event: FloatingTextEvent): void;
  applySettings(settings: DeepReadonly<GameSettings>): void;
  setPaused(paused: boolean): void;
  dispose(): void;
}
export interface GameEventMap {
  receipt: DeepReadonly<Receipt>;
  snapshot: HudSnapshot;
  settlement: DeepReadonly<Settlement>;
}
export interface V2AssetManifest {
  optimizerVersion: string;
  release: string;
  releaseNonce: string;
  assets: V2Asset[];
}
export interface V2Asset {
  assetId: string;
  role: 'hero' | 'pet' | 'enemy' | 'boss' | 'part' | 'vfx' | 'particle' | 'portrait' | 'icon' | 'equipment' | 'audio';
  optimizerVersion: string;
  parametersHash: string;
  sourcePath: string;
  sourceSha256: string;
  runtimePath: string;
  runtimeSha256: string;
  byteLength: number;
  triangleCount: number | null;
  bbox: { min: [number, number, number]; max: [number, number, number] } | null;
  pivot: string | null;
  textureSize: [number, number] | null;
  pbr: { metallicFactor: number; roughnessFactor: number; envMapIntensity: number } | null;
  variants: Partial<Record<'ogg' | 'm4a', { url: string; codec: string; sha256: string; byteLength: number }>>;
  topology?: Record<string, number>;
  borderAlphaMax?: number;
  fadeRadius?: number;
  outerAlphaMax?: number;
  marginPixels?: number;
}
