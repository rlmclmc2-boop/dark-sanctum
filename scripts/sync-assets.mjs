import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Run with native TypeScript support (Node 22.18+ LTS or 24+). No game build is needed.
import { AUDIO_SFX_IDS, AUDIO_TRACK_IDS, VFX_MESH_IDS } from '../src/data/assets.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const destination = path.join(root, 'public', 'assets');
const town = 'D:/放置小镇';
const visual = path.join(town, 'idle-town-v3-remote', 'game', 'frontend', 'visual', 'assets');
const creatures = path.join(town, '资产');

const indices = [0, 1, 2, 3, 4, 5];
const rarities = ['white', 'green', 'blue', 'gold', 'rainbow'];
const visualSlots = ['weapon', 'clothes', 'shoes', 'accessory'];

function catalogFiles(ids, pattern, extension) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !pattern.test(id))) {
    throw new Error('Invalid or empty asset ID list in src/data/assets.ts');
  }
  return ids.map(id => id + extension);
}

// Use exact filenames even for the complete equipment and audio sets. This detects a
// missing file even if another one was added, and never pulls in Godot sidecars.
function group(source, folder, names, rename = name => name) {
  return names.map(name => ({
    source: path.join(source, name),
    target: path.join(destination, folder, rename(name)),
    webPath: `./assets/${folder}/${rename(name)}`,
  }));
}

const groups = {
  heroes: group(path.join(visual, 'guild'), 'models/heroes',
    indices.map(i => `hero-${i}_battle.glb`), name => name.replace('_battle.glb', '.glb')),
  pets: group(path.join(visual, 'pets'), 'models/pets', indices.map(i => `pet-${i}.glb`)),
  enemies: group(creatures, 'models/enemies', [
    'enemy-0_slime.glb', 'enemy-1_boar.glb', 'enemy-2_ghost.glb', 'enemy-3_goblin.glb',
    'enemy-4_troll.glb', 'enemy-feather-flock.glb', 'enemy-spore-cluster.glb',
    'enemy-stone-beetles.glb', 'enemy-wind-hound.glb',
  ]),
  bosses: group(creatures, 'models/bosses', [
    'enemy-10_golem_large.glb', 'part-golem-small.glb',
    'enemy-7_hydra.glb', 'part-hydra-left.glb', 'part-hydra-right.glb',
    'enemy-8_omega.glb', 'part-omega-robot.glb',
    'enemy-9_twin_dragon.glb', 'part-dragon-left.glb', 'part-dragon-right.glb',
  ]),
  vfx: group(path.join(visual, 'vfx', 'meshes'), 'models/vfx',
    catalogFiles(VFX_MESH_IDS, /^vfx_[a-z0-9_-]+$/, '.glb')),
  portraits: group(path.join(visual, 'portraits'), 'portraits', [
    ...indices.map(i => `hero-${i}.png`),
    ...indices.map(i => `cutin_hero_${i}.png`),
    'boss_golem.png', 'boss_hydra.png', 'boss_omega.png', 'boss_dragon.png',
  ]),
  equipmentBg: group(path.join(visual, 'equipment', 'bg'), 'equipment/bg',
    rarities.map(rarity => `equip_bg_${rarity}.png`)),
  equipmentFrames: group(path.join(visual, 'equipment', 'frames'), 'equipment/frames',
    rarities.flatMap(rarity => [`equip_frame_${rarity}.png`, `equip_frame_${rarity}@2x.png`])),
  equipmentItems: group(path.join(visual, 'equipment', 'items'), 'equipment/items',
    visualSlots.flatMap(slot => rarities.map(rarity => `equip_${slot}_${rarity}.png`))),
  icons: group(path.join(visual, 'icons'), 'icons', [
    'coin.svg', 'equipment.svg', 'essence.svg', 'shard.svg', 'experience.svg', 'stats5.svg',
    'save.svg', 'lock.svg', 'role_clear.svg', 'role_control.svg', 'role_shield.svg',
    'badge-earth.png', 'badge-fire.png', 'badge-water.png', 'badge-wind.png',
    'core-dread.png', 'core-fragile.png', 'core-nightmare.png',
  ]),
  audio: group(path.join(visual, 'audio'), 'audio', [
    ...catalogFiles(AUDIO_TRACK_IDS, /^(?:bgm|amb)_[a-z0-9_-]+$/, '.ogg'),
    ...catalogFiles(AUDIO_SFX_IDS, /^(?:jingle|sfx)_[a-z0-9_-]+$/, '.ogg'),
  ]),
};

function fileSize(filename) {
  const stat = statSync(filename, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size === 0) {
    throw new Error(`Missing or empty required file: ${filename}`);
  }
  return stat.size;
}

function syncAssets() {
  // Preflight the entire plan before touching a previous successful sync.
  const sizes = new Map();
  for (const entries of Object.values(groups)) {
    for (const { source, target } of entries) {
      if (sizes.has(target)) throw new Error(`Duplicate destination: ${target}`);
      sizes.set(target, fileSize(source));
    }
  }

  const files = {};
  const counts = {};
  let totalBytes = 0;
  for (const [key, entries] of Object.entries(groups)) {
    mkdirSync(path.dirname(entries[0].target), { recursive: true });
    files[key] = entries.map(({ source, target, webPath }) => {
      copyFileSync(source, target);
      const bytes = fileSize(target);
      if (bytes !== sizes.get(target)) throw new Error(`Copy size mismatch: ${target}`);
      totalBytes += bytes;
      return { path: webPath, bytes };
    });
    counts[key] = files[key].length;
  }
  counts.total = sizes.size;
  const manifest = { generatedAt: new Date().toISOString(), counts, files, totalBytes };
  writeFileSync(path.join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Synced ${counts.total} assets (${totalBytes} bytes) to ${destination}`);
  console.log(JSON.stringify(counts));
}

try {
  syncAssets();
} catch (error) {
  console.error('Asset sync failed:', error.message);
  process.exitCode = 1;
}
