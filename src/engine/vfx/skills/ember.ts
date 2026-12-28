import {
  LANCE, FIRE, WATER, SMOKE, STAR, GLOW, clamp, scatter, SCORCH, type EffectFrame,
  type SkillVfxContext,
} from '../types';

const GOLD = 0xffb438, FLAME = 0xff4609, CRIMSON = 0x890606;
const CHARCOAL = 0x241c1d, ASH = 0x171215, SOOT = 0x0c0a0d;
const GOLDEN_ANGLE = 2.399963;
const BASE_RADIUS = 1.8;
const FLASH_TIME = 2 / 60;

export function renderEmberProjectile(ctx: SkillVfxContext, x: number, y: number, z: number,
  vx: number, vz: number, r: number) {
  const seed = vx * 1.37 + vz * 2.91;
  ctx.volumetric.fireball(x, y, z, r * .86, .18, 1.28, 0xffd672, FLAME, CRIMSON, seed);
  ctx.streak(x, y, z, vx, 0, vz, r * 2.08, r * 8.8, FIRE, 0xff530c, .9, .34);
  ctx.point(x, y, z, r * 1.26, STAR, 0xffedb6, .68);
}

export function renderEmberWake(ctx: SkillVfxContext, x: number, y: number, z: number, yaw: number) {
  if (ctx.reduced) return;

  // The manager supplies the backward bearing. Shed particles along either flank of the ribbon.
  const dx = Math.sin(yaw), dz = Math.cos(yaw);
  ctx.layers.add(LANCE, x + dx * .17, y, z + dz * .17, yaw, .76, FLAME, .54, .38, .18, 1.36, CRIMSON);
  if (ctx.frameDt <= 0) return;
  const dt = ctx.frameDt * ctx.density;
  const sparks = Math.floor(dt * 54 + scatter(ctx.nextSeed()));
  for (let i = 0; i < sparks; i++) {
    const q = scatter(ctx.nextSeed()), side = scatter(ctx.nextSeed()) * 2 - 1;
    const lag = .2 + .94 * q, drift = 1.4 + q * 1.8;
    ctx.particles.spawnAt(
      x + dx * lag + dz * side * .13, y, z + dz * lag - dx * side * .13,
      dx * drift + dz * side * 1.9, .45 + q * 1.25, dz * drift - dx * side * 1.9,
      2.8, 2.1, 3.2, .18 + .18 * q, .15 + .08 * q, .055,
      0xffdc78, 0xff6b0c, CRIMSON, GLOW, yaw, side * 4, .88);
  }
  const wisps = Math.floor(dt * 26 + scatter(ctx.nextSeed()));
  for (let i = 0; i < wisps; i++) {
    const q = scatter(ctx.nextSeed()), lag = .52 + .84 * q;
    ctx.particles.spawnAt(
      x + dx * lag, y + .07, z + dz * lag, dx * .5, .64 + q, dz * .5,
      1.6, -.7, 2.2, .28 + .16 * q, .24, .52 + q * .28,
      CHARCOAL, ASH, SOOT, SMOKE, yaw, q * 2 - 1, .95);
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

  // Let the volume shader erode each lobe over its full lifetime. Only the contact pin flashes white.
  if (isFire) {
    const expansion = 1 - (1 - clamp(age / .2)) ** 3;
    ctx.volumetric.fireball(x, airY + .82 * p, z, radius * (.21 + .27 * expansion) * (1 - .48 * p * p),
      p, (1.19 - .68 * p) * ctx.gain, GOLD, FLAME, CRIMSON, phase);

    // Fork the upper silhouette as the center collapses.
    const lift = p * (1 - p);
    for (let side = -1; lift > 0 && side <= 1; side += 2) {
      const tilt = .44 * side + .22 * Math.sin(phase + age * 10 + side);
      ctx.streak(x + radius * tilt * lift, airY + p * 1.28, z - radius * lift,
        tilt, 1, -.34, radius * .46, radius * lift * (4.6 + side * .75),
        FIRE, 0xff610c, 2.1 * lift * (1 - p), -.12);
    }

    // The ground shader attenuates the rim and the crack web together as cooling advances.
    const cooling = .39 + .24 * p * p + .028 * Math.sin(phase + age * 17) + .018 * Math.sin(phase * 3 - age * 31);
    const fade = 1 - p ** 5;
    ctx.ring(x, z, radius * .89, 0xe7460c, SCORCH, .41 * fade * fade, phase, cooling, .044);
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
  emitSoot(ctx, frame);
  if (isFire) emitCoals(ctx, frame);
}

function drawFlash(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: { x, z }, airY, tex, core, age } = frame;
  ctx.point(x, airY, z, .88, STAR, tex === FIRE ? 0xfff5d0 : core, .86 * (1 - age / FLASH_TIME));
}

function emitPuffs(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const radius = frame.event.radius || BASE_RADIUS, phase = impactPhase(frame);
  const { event: { x, z }, airY, tex, color, core } = frame;
  const isFire = tex === FIRE;
  const puffTex = tex === WATER ? GLOW : tex;
  const puffs = Math.ceil(12 * ctx.density);
  for (let i = 0; i < puffs; i++) {
    const q = scatter(ctx.nextSeed()), a = phase + i * GOLDEN_ANGLE + scatter(ctx.nextSeed()) * .55;
    const dx = Math.cos(a), dz = Math.sin(a);
    const spread = radius * (.15 + .23 * q), speed = 2.2 + 2.3 * scatter(ctx.nextSeed());
    ctx.particles.spawnAt(
      x + dx * spread, airY + .16 * q, z + dz * spread,
      dx * speed, 2.2 + 2.3 * (1 - q), dz * speed,
      2.35 + q * 3.6, -.85, 4.2, .43 + .24 * q, .48 + .22 * q, 1.24 + .52 * q,
      isFire ? 0xff8c19 : core, isFire ? FLAME : color, isFire ? CRIMSON : 0x1e2438, puffTex, a, (q - .5) * 4.8, .55);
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
    const life = drift ? 1.13 + .17 * lift : .8 + .5 * scatter(ctx.nextSeed());
    ctx.particles.spawnAt(
      x + dx * spread, airY, z + dz * spread,
      dx * speed, drift ? 1.4 + lift * 2 : 3.2 + lift * 4.6, dz * speed,
      drift ? 1.75 : 2.35, drift ? -.8 : 7.5 + 3 * q, drift ? 3.8 : 1.7,
      life, (.21 + .12 * q) * sparkSize, (drift ? .19 : .115) * sparkSize,
      isFire ? 0xffce58 : core, isFire ? 0xff790e : color, isFire ? 0xe23405 : 0x1e2438,
      i % 4 ? GLOW : STAR, a, 4 - 8 * q, .94);
  }
}

function emitSoot(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const radius = frame.event.radius || BASE_RADIUS, phase = impactPhase(frame);
  const { event: { x, z }, airY } = frame;
  const smokeN = Math.ceil(2 + 9 * ctx.density);
  for (let i = 0; i < smokeN; i++) {
    const q = scatter(ctx.nextSeed()), a = phase + i * GOLDEN_ANGLE + scatter(ctx.nextSeed());
    const dx = Math.cos(a), dz = Math.sin(a), spread = radius * (.08 + .26 * q);
    const speed = .24 + q * .84;
    ctx.particles.spawnAt(
      x + dx * spread, airY * (1 - .7 * q), z + dz * spread, dx * speed, .85 + (1 - q) * 2.3, dz * speed,
      1.45, -1.15, 2.8, 1.08 + .32 * scatter(ctx.nextSeed()), .91, 2.22 + q * .86,
      CHARCOAL, ASH, SOOT, SMOKE, a, (q - .5) * 1.8, 1.55);
  }
}

// Detached coals keep cooling in place after the manager retires the 0.68 s ground draw.
function emitCoals(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { x, z } = frame.event;
  const radius = frame.event.radius || BASE_RADIUS, phase = impactPhase(frame);
  const sparkSize = ctx.mobile ? 1.32 : 1;
  // Keep separate branches on small screens, with fewer fragments per branch.
  const fissures = Math.ceil(2 + 3 * ctx.density);
  const fragments = ctx.mobile ? 2 : 4;
  for (let i = 0; i < fissures; i++) {
    const start = .11 + .28 * scatter(ctx.nextSeed());
    const direction = i * GOLDEN_ANGLE - phase + .52 * scatter(ctx.nextSeed());
    for (let j = 0; j < fragments; j++) {
      const q = scatter(ctx.nextSeed()), d = start + j * .088 + .04 * q;
      const a = direction - d * .84 + .28 * (q - .5);
      ctx.particles.spawnAt(
        x + Math.sin(a) * radius * d, .055, z + Math.cos(a) * radius * d, 0, 0, 0,
        0, 0, 0, 1.54 + .52 * scatter(ctx.nextSeed()), (.26 + .4 * q) * sparkSize, (.14 + .26 * q) * sparkSize,
        0xff850d, 0xd72c03, 0x820502, FIRE, a, 0, .48 + .28 * q);
    }
  }
}
