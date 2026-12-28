import { SHOCK_RING } from '../../VfxProfiles';
import {
  LANCE, FIRE, WATER, SMOKE, STAR, GLOW, clamp, scatter, SCORCH, type EffectFrame,
  type SkillVfxContext,
} from '../types';

const WHITE_GOLD = 0xfff6b8, GOLD = 0xffb527, FLAME = 0xff6808, CRIMSON = 0xff2006;
const GOLDEN_ANGLE = 2.399963;
const BASE_RADIUS = 1.8;
const FLASH_TIME = .085;

export function renderEmberProjectile(ctx: SkillVfxContext, x: number, y: number, z: number,
  vx: number, vz: number, r: number) {
  const seed = vx * 1.37 + vz * 2.91;
  // The manager's history ribbon carries the long tail through chain turns.
  const length = Math.min(1.15, r * 5.2) / Math.max(.001, Math.hypot(vx, vz));
  ctx.volumetric.fireball(x, y, z, r * 1.22, .11, 1.58, WHITE_GOLD, FLAME, CRIMSON, seed,
    x - vx * length, y, z - vz * length, ctx.reduced ? 0 : .67);
  if (ctx.reduced) ctx.streak(x, y, z, vx, 0, vz, r * 1.48, r * 3.2, GLOW, GOLD, .86, .18);
  ctx.point(x, y, z, r * 5.3, GLOW, FLAME, .53);
  ctx.point(x, y, z, r * 1.86, STAR, WHITE_GOLD, .88);
}

export function renderEmberWake(ctx: SkillVfxContext, x: number, y: number, z: number, yaw: number) {
  if (ctx.reduced) return;

  // The manager supplies the backward bearing. Shed particles along either flank of the ribbon.
  const dx = Math.sin(yaw), dz = Math.cos(yaw);
  ctx.layers.add(LANCE, x + dx * .17, y, z + dz * .17, yaw, .62, GOLD, .25, .31, .18, 1.48, FLAME);
  if (ctx.frameDt <= 0) return;
  const dt = ctx.frameDt * ctx.density;
  const sparks = Math.floor(dt * 64 + scatter(ctx.nextSeed()));
  for (let i = 0; i < sparks; i++) {
    const q = scatter(ctx.nextSeed()), side = scatter(ctx.nextSeed()) * 2 - 1;
    const lag = .2 + .94 * q, drift = 1.4 + q * 1.8;
    ctx.particles.spawnAt(
      x + dx * lag + dz * side * .13, y, z + dz * lag - dx * side * .13,
      dx * drift + dz * side * 1.9, .45 + q * 1.25, dz * drift - dx * side * 1.9,
      2.8, 2.1, 3.2, .18 + .18 * q, .15 + .08 * q, .055,
      WHITE_GOLD, GOLD, CRIMSON, q > .78 ? STAR : GLOW, yaw, side * 4, .92);
  }
}

function impactPhase(frame: Readonly<EffectFrame>) {
  const { x, z, yaw } = frame.event;
  return yaw + x * 1.37 + z * 2.91;
}

export function renderEmberEffect(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: e, age, airY, core, tex, p } = frame;
  const { x, z } = e;
  const radius = e.radius || BASE_RADIUS;
  const isFire = tex === FIRE;
  const phase = impactPhase(frame);

  // The short pressure front clears the target before the last sparks cool.
  if (isFire) {
    const t = clamp(age / .24), expansion = 1 - (1 - t) ** 3;
    if (t < 1) ctx.ring(x, z, radius * (.18 + .82 * expansion), FLAME, SHOCK_RING,
      .84 * (1 - t * t), phase, t, .06);
    const burn = clamp(age / .4);
    ctx.volumetric.fireball(x, airY + .59 * burn, z, radius * (.21 + .24 * expansion) * (1 - .51 * burn * burn),
      burn, (1.44 - .97 * burn) * ctx.gain, WHITE_GOLD, FLAME, CRIMSON, phase);

    // Fork the upper silhouette as the center collapses.
    const lift = burn * (1 - burn);
    for (let side = -1; lift > 0 && side <= 1; side += 2) {
      const tilt = .91 * side + .22 * Math.sin(phase + age * 10 + side);
      const dx = radius * tilt * lift, dz = -radius * lift * (.52 + .26 * side);
      ctx.volumetric.fireball(x + dx, airY + burn * (1.18 + .33 * side), z + dz, radius * lift * .72,
        burn, ctx.gain, GOLD, FLAME, CRIMSON, phase + 3 * side, x, airY, z, .68 * ctx.gain * (1 - burn));
    }

    // The ground shader attenuates the rim and the crack web together as cooling advances.
    ctx.ring(x, z, radius * .86, FLAME, SCORCH, .29 * (1 - p * p), phase, .34 + .52 * p, .044);
  }
  if (age < FLASH_TIME) drawFlash(ctx, frame);

  // A few long, fast fragments lead the shorter streaks stretched by the particle shader.
  if (age < .16) {
    const travel = (1 - Math.exp(-4 * age)) * .25;
    const fade = (1 - age / .16) ** 2;
    const count = Math.ceil(8 * ctx.density);
    for (let i = 0; i < count; i++) {
      const a = phase + i * GOLDEN_ANGLE;
      const dx = Math.cos(a), dz = Math.sin(a);
      const speed = 9 + 3 * Math.sin(a * 3.7), lift = 2.6 + 2 * Math.cos(a * 2.4);
      const d = radius * .24 + speed * travel;
      ctx.streak(x + dx * d, airY + lift * travel, z + dz * d, dx * speed, lift, dz * speed,
        .09, speed * .073, GLOW, isFire ? GOLD : core, .88 * fade, .24);
    }
  }

  // Pass the pooled frame directly so emission needs no temporary parameter objects.
  if (!ctx.firing) return;
  emitPuffs(ctx, frame);
  emitSparks(ctx, frame);
  if (isFire) emitHeatPuffs(ctx, frame);
}

function drawFlash(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: { x, z }, airY, tex, core, age } = frame;
  ctx.point(x, airY, z, 1.32, STAR, tex === FIRE ? WHITE_GOLD : core, .9 * (1 - age / FLASH_TIME));
}

function emitPuffs(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const radius = frame.event.radius || BASE_RADIUS, phase = impactPhase(frame);
  const { event: { x, z }, airY, tex, color, core } = frame;
  const isFire = tex === FIRE;
  const puffTex = tex === WATER ? GLOW : tex;
  const puffs = Math.ceil(9 * ctx.density);
  for (let i = 0; i < puffs; i++) {
    const q = scatter(ctx.nextSeed()), a = phase + i * GOLDEN_ANGLE + scatter(ctx.nextSeed()) * .55;
    const dx = Math.cos(a), dz = Math.sin(a);
    const spread = radius * (.15 + .23 * q), speed = 2.2 + 2.3 * scatter(ctx.nextSeed());
    ctx.particles.spawnAt(
      x + dx * spread, airY + .16 * q, z + dz * spread,
      dx * speed, 2.2 + 2.3 * (1 - q), dz * speed,
      2.35 + q * 3.6, -.85, 4.2, .28 + .16 * q, .43 + .17 * q, .84 + .33 * q,
      isFire ? GOLD : core, isFire ? FLAME : color, isFire ? CRIMSON : color, puffTex, a, (q - .5) * 4.8, .57);
  }
}

function emitSparks(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const radius = frame.event.radius || BASE_RADIUS, phase = impactPhase(frame);
  const { event: { x, z }, airY, tex, color, core } = frame;
  const isFire = tex === FIRE;
  const sparkSize = ctx.mobile ? 1.32 : 1;
  const sparks = Math.ceil(22 * ctx.density);
  for (let i = 0; i < sparks; i++) {
    const q = scatter(ctx.nextSeed()), a = phase + i * GOLDEN_ANGLE + scatter(ctx.nextSeed()) * .84;
    const dx = Math.cos(a), dz = Math.sin(a), drift = i % 3 === 0;
    const speed = drift ? 1.1 + q * 2.4 : 5.2 + q * 6.4;
    const lift = scatter(ctx.nextSeed()), spread = radius * (.1 + .21 * lift);
    const life = drift ? .76 + .17 * lift : .43 + .3 * scatter(ctx.nextSeed());
    ctx.particles.spawnAt(
      x + dx * spread, airY, z + dz * spread,
      dx * speed, drift ? 1.4 + lift * 2 : 3.2 + lift * 4.6, dz * speed,
      drift ? 1.75 : 2.35, drift ? -.8 : 7.5 + 3 * q, drift ? 3.8 : 1.7,
      life, (.21 + .12 * q) * sparkSize, (drift ? .19 : .115) * sparkSize,
      isFire ? WHITE_GOLD : core, isFire ? GOLD : color, isFire ? CRIMSON : color,
      i % 4 ? GLOW : STAR, a, 4 - 8 * q, .94);
  }
}

function emitHeatPuffs(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const radius = frame.event.radius || BASE_RADIUS, phase = impactPhase(frame);
  const { event: { x, z }, airY } = frame;
  for (let i = 0; i < (ctx.mobile ? 1 : 2); i++) {
    const q = scatter(ctx.nextSeed()), a = phase + i * Math.PI;
    const dx = Math.cos(a), dz = Math.sin(a), spread = radius * (.29 + .13 * q);
    ctx.particles.spawnAt(
      x + dx * spread, airY * .56, z + dz * spread, dx * 1.3, .85 + q, dz * 1.3,
      1.45, -.7, 1.6, .28 + .09 * q, .48, .92 + q * .18,
      WHITE_GOLD, 0xffb04a, 0xff7422, SMOKE, a, (q - .5) * 1.8, .17);
  }
}
