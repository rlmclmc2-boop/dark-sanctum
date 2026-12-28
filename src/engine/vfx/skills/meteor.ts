import { SHOCK_RING } from '../../VfxProfiles';
import {
  VORTEX, FIRE, STAR, GLOW, TAU, SCORCH, clamp, scatter,
  type EffectFrame, type SkillVfxContext,
} from '../types';

const WINDUP = .5, SHOCK = .36, WHITE_GOLD = 0xfff5b5;
const GOLDEN_ANGLE = 2.399963;

function approach(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number,
  hot: number, flame: number, edge: number, seed: number) {
  const { event: { x, z, yaw }, tex } = frame;
  const q = clamp(frame.age / WINDUP);
  const heat = q * q, pulse = .5 + .5 * Math.sin(q * (9 + 6 * q));
  const light = tex === FIRE ? 0xff0000 | ((82 + 166 * heat) << 8) | (16 + 198 * heat) : hot;
  ctx.ring(x, z, radius, flame, SHOCK_RING, .35 + .12 * heat + .12 * pulse, seed, q);
  ctx.ring(x, z, radius * (.88 - .58 * heat), flame, SCORCH, .32 + .28 * heat, seed, .48 - .29 * heat);
  ctx.lights.offer(x, 1.45, z, light, (3 + q * 4 + heat * q * 19) * ctx.gain, 4.8 + q * 2, 56);

  const count = Math.ceil(22 * ctx.density);
  for (let i = 0; i < count; i++) {
    const f = scatter(i + seed), pull = q * (.52 + .48 * f + .48 * (1 - f) * q);
    const a = seed + i * GOLDEN_ANGLE + pull * (.38 + f * .52);
    const dx = Math.cos(a), dz = Math.sin(a), d = radius * (.76 + .24 * f) * (1 - .94 * pull ** 1.6);
    const px = x + dx * d, pz = z + dz * d, py = .09 + (.08 + f * .39) * Math.sin(pull * Math.PI);
    ctx.streak(px, py, pz, -dx - dz * .26, .12, -dz + dx * .26,
      .14 + .10 * f, .4 + .74 * pull, GLOW, flame, .68 + .22 * q, .44);
    ctx.point(px, py, pz, .18 + f * .19, GLOW, hot, .54 + .35 * q);
  }
  if (q < .12) return;

  // Keep the fireball and every strand on the same accelerating world-space path.
  const u = (q - .12) / .88, ahead = 1 - u * (.34 + .66 * u * u);
  const vx = (x < 0 ? -1 : 1) * (3.6 + .48 * Math.cos(yaw)), vy = -6.15, vz = -1.75 + .3 * Math.sin(yaw);
  const mx = x - vx * ahead, my = .76 - vy * ahead, mz = z - vz * ahead;
  const size = .96 + .14 * u, tail = .51 + .67 * u;
  ctx.volumetric.fireball(mx, my, mz, size, .13, 1.66 * ctx.gain, hot, flame, edge, seed,
    mx - vx * tail, my - vy * tail, mz - vz * tail, .96 * ctx.gain);
  ctx.point(mx, my, mz, size * 3.9, GLOW, flame, .29);
  ctx.point(mx, my, mz, size * .93, STAR, hot, .7);
  ctx.lights.offer(mx, Math.min(3.1, my), mz, flame, (18 + 13 * u) * ctx.gain, 7.5, 51);

  // Emit by elapsed time, independently of how often the renderer samples the fall.
  if (ctx.frameDt <= 0) return;
  const sparks = Math.floor(ctx.frameDt * (100 + 85 * u) * ctx.density + scatter(ctx.nextSeed()));
  for (let i = 0; i < sparks; i++) {
    const f = scatter(ctx.nextSeed()), a = TAU * scatter(ctx.nextSeed());
    const dx = Math.cos(a), dz = Math.sin(a);
    ctx.particles.spawnAt(mx + dx * 1.04, my + f * .95, mz + dz * 1.04,
      dx * 4 - vx, 2 + 4 * f, dz * 4 - vz, 1.45, 8, 3.4, .25 + f * .24,
      .19 + f * .23, .045, hot, flame, edge, GLOW, a, 4, .92);
  }
}

function shock(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number,
  elapsed: number, hot: number, flame: number, repeat: boolean) {
  const { x, z } = frame.event;
  const p = elapsed / SHOCK, fade = 1 - p, flash = (1 - clamp(elapsed / .15)) ** 2;
  const gain = ctx.gain * (repeat ? .62 : 1);
  const front = 1 - .82 * fade ** 3;
  ctx.ring(x, z, radius * front, flame, SHOCK_RING, (1 - p * p) * (repeat ? .76 : 1), frame.event.yaw, p, .075);
  ctx.point(x, .94, z, 4.1, GLOW, flame, .82 * flash);
  ctx.point(x, 1.1, z, 3.5, STAR, hot, .88 * flash);
  if (flash > 0) ctx.streak(x, 1.1, z, 1, 0, 0, .32, 6.9, GLOW, hot, .78 * flash);
  ctx.lights.offer(x, 1.95, z, hot, (34 * flash + 14 * fade) * gain, 9, 65);

  // energy() has just reserved the last active wave. Accelerate that front in place
  // without taking a second slot or breaking the floor shader's packed prefix.
  if (repeat || ctx.gain <= .8) return;
  const waves = ctx.heatWaves;
  for (let i = waves.length - 4; i >= 0; i -= 4) {
    if (waves[i + 3] <= 0) continue;
    if (waves[i] === Math.fround(x) && waves[i + 1] === Math.fround(z)) {
      waves[i + 2] = Math.min(4.5, radius) * .94 * front;
      waves[i + 3] = Math.max(waves[i + 3], .23 * fade);
    }
    break;
  }
}

function erupt(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number,
  elapsed: number, hot: number, flame: number, edge: number, seed: number, repeat: boolean) {
  const { x, z, yaw } = frame.event;
  const scale = repeat ? .68 : 1, duration = repeat ? .39 : .68;
  const p = elapsed / duration;
  if (p >= 1) return;
  const lift = 1 - (1 - p) ** 3, spread = Math.min(radius, 4.5) * scale;
  ctx.layers.add(VORTEX, x, .05, z, yaw + p * 1.8, spread * .32, flame,
    .16 * (1 - p), 4.9 * scale, p, 1.85, edge);
  // Open the center quickly as the flame forks lift away from the impact.
  ctx.volumetric.fireball(x, .62 + lift * scale, z, scale * (1.2 + .48 * lift) * (1 - .46 * p),
    p, (1.66 - 1.18 * p) * ctx.gain, hot, flame, edge, seed);
  const jets = ctx.mobile || repeat ? 3 : 5;
  for (let i = 0; i < jets; i++) {
    const f = scatter(seed + i * 11), t = (p - i * .035) / (1 - i * .035);
    if (t <= 0) continue;
    const rise = 1 - (1 - t) ** 2, a = seed + i * GOLDEN_ANGLE;
    const d = i ? spread * (.13 + rise * (.35 + f * .22)) : .35 * rise;
    const dx = Math.cos(a) * d, dz = Math.sin(a) * d;
    const h = scale * (i ? 1.65 + f * 2.3 : 5.1) * rise;
    const size = scale * (i ? .56 + .4 * f : .93) * (.42 + .64 * lift) * (1 - .63 * t);
    ctx.volumetric.fireball(x + dx, .52 + h, z + dz, size, t, 1.22 * ctx.gain, hot, flame, edge, seed + 7.3 * i,
      x + .08 * dx, .45 + .14 * h, z + .08 * dz, .85 * (1 - t) * ctx.gain);
  }
}

function eject(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number,
  elapsed: number, hot: number, flame: number, edge: number, seed: number, repeat: boolean) {
  const { x, z } = frame.event;
  const chunks = repeat ? 3 : ctx.mobile ? 4 : 6;
  for (let i = 0; i < chunks; i++) {
    const f = scatter(seed + i * 3), a = seed + i * GOLDEN_ANGLE + f * .4;
    const t = elapsed / ((repeat ? .27 : .54) + f * (repeat ? .16 : .36));
    if (t >= 1) continue;
    const reach = radius * (1.18 + .58 * scatter(seed + i + 8));
    const dx = Math.cos(a) * reach, dz = Math.sin(a) * reach, lift = (repeat ? 5 : 8) + 7 * f;
    const px = x + dx * t, py = .21 + lift * t * (1 - t), pz = z + dz * t;
    const size = .14 + .17 * scatter(seed + i + 31), fade = clamp((1 - t) * 5);
    ctx.point(px, py, pz, size * 2.6, GLOW, flame, .88 * fade);
    ctx.point(px, py, pz, size * 1.42, STAR, hot, .94 * fade);
    ctx.streak(px, py, pz, dx, lift * (1 - 2 * t), dz, size * 1.7, 1.65 - t, GLOW, flame, .85 * fade, .54);
  }
  if (!ctx.firing) return;
  const count = Math.ceil((repeat ? 22 : 46) * ctx.density);
  for (let i = 0; i < count; i++) {
    const f = scatter(ctx.nextSeed()), a = i * GOLDEN_ANGLE + seed + .5 * f;
    const speed = radius * (2.6 + 4.8 * f), vertical = 3 + 11 * scatter(ctx.nextSeed());
    ctx.particles.spawnAt(x, .48, z, Math.cos(a) * speed, vertical, Math.sin(a) * speed,
      .94, 28, 3.7, .59 + f * .4, .2 + .26 * scatter(ctx.nextSeed()), .085,
      hot, flame, edge, i % 4 ? GLOW : STAR, a, 5, .94);
  }
}

export function renderMeteorEffect(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: { x, z, yaw }, tex, age } = frame;
  const repeat = frame.kind === 'core_meteor_pulse';
  const radius = frame.event.radius || 3.6, delay = repeat ? 0 : WINDUP;
  const hot = tex === FIRE ? WHITE_GOLD : frame.core;
  const flame = tex === FIRE ? 0xff6509 : frame.color, edge = tex === FIRE ? 0xff1905 : frame.color;
  const seed = scatter(x * 3.7 + z * 7.1 + yaw) * TAU;
  if (ctx.reduced) {
    ctx.ring(x, z, radius, flame, SHOCK_RING, .68, yaw);
    if (age >= delay) ctx.ring(x, z, radius * .88, flame, SCORCH, .64, seed, .38);
    return;
  }
  if (age < delay) return approach(ctx, frame, radius, hot, flame, edge, seed);

  const elapsed = age - delay, cool = clamp(elapsed / Math.max(.01, frame.life - delay));
  if (elapsed < SHOCK) shock(ctx, frame, radius, elapsed, hot, flame, repeat);
  erupt(ctx, frame, radius, elapsed, hot, flame, edge, seed, repeat);
  eject(ctx, frame, radius, elapsed, hot, flame, edge, seed, repeat);

  // The scar stays fixed in the stone after the pressure front has passed.
  const fade = 1 - cool * cool;
  ctx.ring(x, z, radius, flame, SCORCH, .48 * fade, seed, .24 + .60 * cool, .041);
  ctx.volumetric.accretionRing(x, .06, z, .025, radius * .78, 0, 0, seed,
    flame, edge, .23 * (1 - cool) * ctx.gain, .08, 3);
  if (repeat) return;
  const ash = Math.ceil(20 * ctx.density);
  for (let i = 0; i < ash; i++) {
    const f = scatter(i + seed), a = seed + i * GOLDEN_ANGLE;
    const t = (cool - .13 - f * .34) / .58;
    if (t <= 0 || t >= 1) continue;
    const d = radius * (.16 + f * .56);
    ctx.point(x + Math.cos(a) * d + .4 * t, .15 + t * (1.6 + f * 1.9), z + Math.sin(a) * d,
      .18 + f * .16, GLOW, i % 3 ? flame : hot, .89 * Math.sin(t * Math.PI) * fade);
  }
}
