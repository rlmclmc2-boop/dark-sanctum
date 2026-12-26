import { describe, expect, it } from 'vitest';
import {
  advanceWalkPhase, damp, ENEMY_SHEAR, LOCOMOTION_DAMPING, MAGE_STRIDE,
  quinticSwing, solveTwoBone, stepYaw, trotOffset,
} from '../src/engine/CrowdRenderer';
import { pillarCutawayFade } from '../src/engine/EnvironmentBuilder';

describe('distance-driven locomotion', () => {
  it('advances by distance and wraps only during walking', () => {
    expect(advanceWalkPhase(0.80, MAGE_STRIDE / 4, MAGE_STRIDE, 'walk')).toBeCloseTo(0.05);
    for (const reason of ['blink', 'dash', 'knockback', 'spawn', 'teleport', undefined] as const) {
      expect(advanceWalkPhase(0.80, MAGE_STRIDE * 3, MAGE_STRIDE, reason)).toBe(0.80);
    }
    expect(advanceWalkPhase(0.80, 0, MAGE_STRIDE, 'walk')).toBe(0.80);
  });

  it('damps exponentially regardless of frame subdivision', () => {
    for (const lambda of Object.values(LOCOMOTION_DAMPING)) {
      const half = damp(0, 1, lambda, 0.05);
      expect(damp(half, 1, lambda, 0.05)).toBeCloseTo(1 - Math.exp(-lambda * 0.10), 12);
      expect(damp(0, 1, lambda, 2)).toBeCloseTo(1, 6);
    }
  });

  it('follows the shortest arc and caps normal and sharp mage turns at 7 and 9 degrees per tick', () => {
    const rad = Math.PI / 180;
    expect(stepYaw(0, 160 * rad, 420, 1 / 60, 12)).toBeCloseTo(7 * rad);
    expect(stepYaw(0, -160 * rad, 540, 1 / 60, 12)).toBeCloseTo(-9 * rad);
    expect(stepYaw(179 * rad, -178 * rad, 420, 1 / 60)).toBeCloseTo(-178 * rad);
    expect(stepYaw(179 * rad, -178 * rad, 540, 0)).toBeCloseTo(179 * rad);
  });
});

describe('foot trajectories', () => {
  it('eases swing through stationary endpoints', () => {
    expect(quinticSwing(0)).toBe(0);
    expect(quinticSwing(0.5)).toBe(0.5);
    expect(quinticSwing(1)).toBe(1);
    expect(quinticSwing(0.001)).toBeLessThan(1e-7);
    expect(1 - quinticSwing(0.999)).toBeLessThan(1e-7);
  });

  it.each([
    { name: 'hero-4', upper: 0.2224, lower: 0.1708, total: 0.3932 },
    { name: 'pet-4 front chain', upper: 0.0900, lower: 0.0792, total: 0.1692 },
  ])('preserves segment lengths and bend for $name', ({ upper, lower, total }) => {
    for (const distance of [0, total * 0.75, total, total * 4]) {
      const { reach, along, bend } = solveTwoBone(distance, upper, lower);
      expect(reach).toBeLessThanOrEqual(total * 0.98 + 1e-12);
      expect(reach).toBeGreaterThan(Math.abs(upper - lower));
      expect(bend).toBeGreaterThan(0);
      expect(Math.hypot(along, bend)).toBeCloseTo(upper, 10);
      expect(Math.hypot(reach - along, bend)).toBeCloseTo(lower, 10);
    }
  });

  it('pairs pet-4 diagonal paws and offsets opposing pairs by pi', () => {
    expect(trotOffset(1, false)).toBe(trotOffset(-1, true));
    expect(trotOffset(-1, false)).toBe(trotOffset(1, true));
    expect(Math.abs(trotOffset(1, false) - trotOffset(-1, false))).toBe(Math.PI);
  });
});

describe('arena and enemies', () => {
  it('caps shader shear', () => {
    expect(ENEMY_SHEAR.foot).toBeLessThanOrEqual(0.08);
    expect(ENEMY_SHEAR.torso).toBeLessThanOrEqual(0.06);
    expect(ENEMY_SHEAR.twist).toBeLessThanOrEqual(0.12);
    expect(ENEMY_SHEAR.lean).toBeLessThanOrEqual(0.08);
  });

  it('limits pillar fade to the occluding silhouette and leaves the base solid', () => {
    expect(pillarCutawayFade(0, 0.35, 1.7)).toBe(0);
    expect(pillarCutawayFade(0, -0.5, 1.7)).toBe(0);
    expect(pillarCutawayFade(0.72, 0.65, 2.2)).toBe(0);
    expect(pillarCutawayFade(0, 0.65, 0.34)).toBe(0);
    expect(pillarCutawayFade(0, 0.65, 1.8)).toBeGreaterThan(0);
    expect(pillarCutawayFade(0, 0.65, 1.8)).toBeLessThanOrEqual(0.55);
  });
});
