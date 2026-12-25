import type { V2AssetManifest, V2Asset } from '../types/game';
import {
  ACHIEVEMENTS, AFFIX_POOL, ARENAS, ASTRAL_COLOSSUS, BOSS_DEFS, CLASS_DEFS, DUO_BOONS, ELITE_ENEMIES,
  ENHANCE_COSTS, LEGENDARIES, MAGE_BASE_STATS, MAGE_MODULES, META_TREE, MODIFIER_MATRIX, PET_DEFS,
  RARITIES, RARITY_META, REGULAR_ENEMIES, TORMENTS, VISUAL_SLOTS, eligibleAffixes, legendaryFor,
} from '../data';

function check(ok: boolean, subject: string) {
  if (!ok) throw new Error('目录校验失败，' + subject);
}
function ids(rows: readonly { id: string | number }[], size: number, subject: string) {
  check(rows.length === size && new Set(rows.map(d=>d.id)).size === size,subject);
}
export function assertV2Catalogs() {
  ids(Object.values(CLASS_DEFS),1,'职业');
  ids(Object.values(PET_DEFS),6,'宠物');
  ids(Object.values(ARENAS),4,'竞技场');
  ids(Object.values(REGULAR_ENEMIES),9,'普通敌人');
  ids(Object.values(ELITE_ENEMIES),3,'精英');
  ids(Object.values(BOSS_DEFS),4,'首领');
  ids(Object.values(TORMENTS),6,'折磨');
  ids(LEGENDARIES,10,'传奇与神话');
  ids(DUO_BOONS,6,'双重机制');
  ids(MAGE_MODULES,28,'法阵模块');
  ids(META_TREE,18,'星图');
  ids(ACHIEVEMENTS,16,'成就');
  for (const arena of Object.values(ARENAS))
    check(arena.pool.every(id=>Object.hasOwn(REGULAR_ENEMIES,id)),arena.name);
  for (const [kind,n] of [['core',10],['trigger',6],['modifier',8],['summon',4]] as const)
    check(MAGE_MODULES.filter(m=>m.kind===kind).length===n,kind);
  for (const def of MAGE_MODULES) if (def.kind==='core' || def.kind==='summon')
    check(MODIFIER_MATRIX[def.id]?.length===8,def.id);
  check(AFFIX_POOL.length === 20 && new Set(AFFIX_POOL.map(d=>d.stat)).size === 20
    && AFFIX_POOL.every(d=>Object.hasOwn(MAGE_BASE_STATS,d.stat) && d.tiers.length===4 &&
      d.tiers.every(([lo,hi])=>Number.isSafeInteger(lo) && Number.isSafeInteger(hi) && lo<=hi)), '战斗词条');
  for (const slot of VISUAL_SLOTS) {
    legendaryFor(slot,'gold');
    legendaryFor(slot,'rainbow');
    for (const rarity of RARITIES)
      check(eligibleAffixes(slot,rarity).length>=RARITY_META[rarity].maxAffixes,slot);
  }
  const costs=[...META_TREE.flatMap(n=>n.costs),...Object.values(PET_DEFS).map(d=>d.cost)];
  check(costs.reduce((n,c)=>n+c.embers,0)===27320 && costs.reduce((n,c)=>n+c.crystals,0)===148,'星图与宠物总价');
  check(ACHIEVEMENTS.reduce((n,d)=>n+d.reward.embers,0)===3170 &&
    ACHIEVEMENTS.reduce((n,d)=>n+d.reward.crystals,0)===44,'成就总额');
  check(ENHANCE_COSTS.length===13 && ENHANCE_COSTS.reduce((n,c)=>n+c.gold,0)===8880 &&
    ENHANCE_COSTS.reduce((n,c)=>n+c.shards,0)===444,'强化总价');
}

const roles: readonly V2Asset['role'][] = ['hero','pet','enemy','boss','part','vfx','particle','portrait','icon','equipment','audio'];
const digest = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const vector = (v: unknown, size: number) => Array.isArray(v) && v.length===size && v.every(Number.isFinite);

/** Validate the injected manifest without importing production asset bytes into the rules bundle. */
export function isV2AssetManifest(input: unknown): input is V2AssetManifest {
  try {
    const m=input as V2AssetManifest;
    if (!m || !Array.isArray(m.assets) || typeof m.optimizerVersion!=='string' ||
      !/^[a-f0-9]{20}$/.test(m.release) || !/^[a-f0-9]{32}$/.test(m.releaseNonce)) return false;
    const index=new Map<string,V2Asset['role']>();
    for(const a of m.assets) {
      if (!a || typeof a.assetId!=='string' || !a.assetId || index.has(a.assetId) || !roles.includes(a.role)
        || a.optimizerVersion!==m.optimizerVersion || !digest(a.parametersHash) || !digest(a.sourceSha256)
        || !digest(a.runtimeSha256) || !positive(a.byteLength) || typeof a.sourcePath!=='string'
        || typeof a.runtimePath!=='string' || !a.runtimePath.startsWith('assets/runtime/versions/'+m.release+'/')
        || (a.triangleCount!==null && !positive(a.triangleCount)) || (a.pivot!==null && typeof a.pivot!=='string')
        || (a.textureSize!==null && !vector(a.textureSize,2))
        || (a.bbox!==null && (!vector(a.bbox.min,3) || !vector(a.bbox.max,3)))
        || (a.pbr!==null && ![a.pbr.metallicFactor,a.pbr.roughnessFactor,a.pbr.envMapIntensity].every(Number.isFinite))
        || !a.variants || typeof a.variants!=='object' || Array.isArray(a.variants)) return false;
      if (a.role==='audio') for (const ext of ['ogg','m4a'] as const) {
        const v = a.variants[ext];
        if (!v || !digest(v.sha256) || !positive(v.byteLength) || typeof v.codec!=='string' ||
          typeof v.url!=='string' || !v.url.endsWith('.'+ext)) return false;
      }
      index.set(a.assetId,a.role);
    }
    return index.get(CLASS_DEFS['hero-4'].assetId)==='hero' && index.get(ASTRAL_COLOSSUS.assetId)==='boss'
      && Object.values(PET_DEFS).every(d=>index.get(d.assetId)==='pet')
      && [...Object.values(REGULAR_ENEMIES),...Object.values(ELITE_ENEMIES)].every(d=>index.get(d.assetId)==='enemy')
      && Object.values(BOSS_DEFS).every(d=>index.get(d.assetId)==='boss' && d.parts.every(p=>index.get(p.assetId)==='part'));
  } catch { return false; }
}

assertV2Catalogs();
