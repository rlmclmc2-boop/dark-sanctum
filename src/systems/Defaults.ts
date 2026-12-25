import type { SaveDataV2, RaidProgress, Currency, TutorialState } from '../types/game';

export function zeroCurrency(): Currency {
  return { gold: 0, shards: 0, embers: 0, crystals: 0 };
}

export function emptyProgress(): RaidProgress {
  return { kills: 0, reactions: 0, peakReaction: 0, peakAmplified: 0, peakMinions: 0, fusions: 0,
    firstCycleBosses: [], allBossesDefeated: [] };
}

export function newTutorial(): TutorialState {
  return { active: true, step: 1, completed: false, skipped: false, stepsDone: [] };
}

export function createFreshSave(): SaveDataV2 {
  return {
    version: 2, revision: 0, migrationSourceHash: null, legacyHistory: null, tutorial: newTutorial(),
    permanent: {
      classId: 'hero-4', currency: zeroCurrency(), stash: [], pending: [], shardFifths: 0,
      selectedPetId: 'pet-4', unlockedPets: ['pet-4'], highestTorment: 1, meta: {},
      starter: [{ capacity: 3, slots: [{ uid: 'starter', id: 'core_ember' }] },
        { capacity: 3, slots: [] }, { capacity: 3, slots: [] }, { capacity: 3, slots: [] }],
      starterPool: [], loadout: {},
      achievements: { kills: 0, salvaged: 0, extracted: [], earned: [], claimed: [] },
    },
    activeRaid: null, lastSettlement: null,
    settings: { masterVolume: 0.8, bgmVolume: 0.6, sfxVolume: 0.8, ambientVolume: 0.6, uiVolume: 0.8,
      muted: false, cameraShake: true, damageNumbers: true, showFps: false, graphicsQuality: 'high',
      reducedMotion: false },
  };
}
