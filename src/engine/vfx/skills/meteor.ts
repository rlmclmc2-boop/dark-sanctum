import {
  VORTEX, FIRE, ICE, WATER, SMOKE, STAR, GLOW, TAU, FRACTURE, SCORCH, clamp, scatter,
  type EffectFrame, type SkillVfxContext,
} from '../types';

const WINDUP = .5, SHOCK = .28, WHITE_GOLD = 0xfff8d6;
const GOLDEN_ANGLE = 2.399963;

function approach(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number,
  hot: number, flame: number, coal: number, seed: number) {
  const { event: { x, z, yaw }, tex } = frame;
  const q = clamp(frame.age / WINDUP);
  const heat = q * q, pulse = .5 + .5 * Math.sin(q * (9 + 6 * q));
  const light = tex === FIRE ? 0xff0000 | ((82 + 166 * heat) << 8) | (16 + 198 * heat) : hot;
  ctx.ring(x, z, radius, flame, SCORCH, .57 + .17 * heat + .22 * pulse, seed, .51 - .30 * heat);
  ctx.ring(x, z, radius * (.76 - .31 * q), flame, FRACTURE, .12 + .15 * heat + .06 * pulse, seed);
  // The ground pass is additive. Use normal-blended soot for the approaching shadow.
  ctx.point(x, .08, z, radius * (1 + .53 * q), SMOKE, 0x0c080c, .44 + .48 * heat);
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

  // Bias the entry toward the camera to keep the rock in frame over far targets.
  const u = (q - .12) / .88, ahead = 1 - u * (.34 + .66 * u * u);
  const vx = (x < 0 ? -1 : 1) * (3.6 + .48 * Math.cos(yaw)), vy = -6.15, vz = -1.75 + .3 * Math.sin(yaw);
  const mx = x - vx * ahead, my = .76 - vy * ahead, mz = z - vz * ahead;
  const rock = 1.32, ice = tex === ICE, trail = tex === WATER ? GLOW : tex;
  ctx.volumetric.boulder(mx, my, mz, rock, yaw + u * 3.5, u * 4.7, seed + u * 2.2,
    ice ? 0x39749f : 0x24191c, flame, ctx.gain, ice ? 2 : 0);
  ctx.volumetric.fireball(mx + vx * .095, my + vy * .095, mz + vz * .095,
    1.38, .23, 1.85 * ctx.gain, hot, flame, coal, seed);
  ctx.lights.offer(mx, Math.min(3.1, my), mz, flame, (18 + 13 * u) * ctx.gain, 7.5, 51);

  const length = 4.6 + 2.2 * u;
  // Projected streaks need a little extra pitch to follow the perspective drop.
  const pitch = vy * 1.2;
  ctx.streak(mx, my, mz, vx, pitch, vz, 2.85, length, trail, flame, .69, .54);
  ctx.streak(mx, my, mz, vx, pitch, vz, 1.16, length * .73, trail, hot, .57, .63);
  for (let i = 0; i < (ctx.mobile ? 3 : 5); i++) {
    const f = (i + 1) * .13, curl = Math.sin(seed + i * 2.8 - 11 * u);
    const sx = mx - vx * f + curl * .39, sy = my - vy * f, sz = mz - vz * f + .38 * Math.cos(i - u * 9);
    ctx.point(sx, sy, sz, 2.65 + f * 2.8, SMOKE, 0x201b20, .8 - f * .34);
    ctx.streak(sx, sy, sz, vx + curl, pitch, vz + curl * 2, .62 + f, 2.7 + f, trail, flame, .52 - .48 * f, .39);
  }
  // Emit by elapsed time, independently of how often the renderer samples the fall.
  if (ctx.frameDt <= 0) return;
  const soot = Math.floor(ctx.frameDt * 54 * ctx.density + scatter(ctx.nextSeed()));
  for (let i = 0; i < soot; i++) {
    const f = scatter(ctx.nextSeed()), side = Math.cos(seed + u * 26 + i * 2.4);
    ctx.particles.spawnAt(mx - vx * .22, my + 1.4, mz + side * 1.1,
      -vx * .68, 1.6 + 2 * f, side * 2, 1.7, -1, 5, .46 + .21 * f,
      1.65, 3.9 + f, 0x67321e, 0x261d20, 0x100f15, SMOKE, f * TAU, side * 2, .84);
  }
  const sparks = Math.floor(ctx.frameDt * (100 + 85 * u) * ctx.density + scatter(ctx.nextSeed()));
  for (let i = 0; i < sparks; i++) {
    const f = scatter(ctx.nextSeed()), a = TAU * scatter(ctx.nextSeed());
    const dx = Math.cos(a), dz = Math.sin(a);
    ctx.particles.spawnAt(mx + dx * 1.04, my + f * .95, mz + dz * 1.04,
      dx * 4 - vx, 2 + 4 * f, dz * 4 - vz, 1.45, 8, 3.4, .25 + f * .24,
      .19 + f * .23, .045, hot, flame, coal, GLOW, a, 4, .92);
  }
}

function shock(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number,
  elapsed: number, hot: number, flame: number, repeat: boolean) {
  const { x, z } = frame.event;
  const p = elapsed / SHOCK, fade = 1 - p, flash = (1 - clamp(elapsed / .15)) ** 2;
  const gain = ctx.gain * (repeat ? .62 : 1);
  ctx.volumetric.shockDome(x, .05, z, radius, radius * .48, p, hot, flame, .46 * fade * gain, frame.tex === ICE ? 1 : 0);
  ctx.point(x, 1.38, z, 5.4, GLOW, hot, .92 * flash);
  ctx.point(x, 1.54, z, 4.2, STAR, hot, .92 * flash);
  if (flash > 0) ctx.streak(x, 1.4, z, 1, 0, 0, .72, 8.5, GLOW, hot, .9 * flash);
  ctx.lights.offer(x, 1.95, z, hot, (54 * flash + 18 * fade) * gain, 9, 65);

  // energy() has just reserved the last active wave. Accelerate that front in place
  // without taking a second slot or breaking the floor shader's packed prefix.
  if (repeat || ctx.gain <= .8) return;
  const waves = ctx.heatWaves;
  for (let i = waves.length - 4; i >= 0; i -= 4) {
    if (waves[i + 3] <= 0) continue;
    if (waves[i] === Math.fround(x) && waves[i + 1] === Math.fround(z)) {
      waves[i + 2] = Math.min(4.5, radius) * .86 * (1 - fade ** 3);
      waves[i + 3] = Math.max(waves[i + 3], .23 * fade);
    }
    break;
  }
}

function erupt(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number,
  elapsed: number, hot: number, flame: number, coal: number, seed: number, repeat: boolean) {
  const { x, z, yaw } = frame.event;
  const scale = repeat ? .68 : 1, duration = repeat ? .39 : .68;
  const p = elapsed / duration;
  if (p >= 1) return;
  const lift = 1 - (1 - p) ** 3, spread = Math.min(radius, 4.5) * scale;
  const trail = frame.tex === WATER ? GLOW : frame.tex;
  ctx.layers.add(VORTEX, x, .05, z, yaw + p * 1.8, spread * .32, flame,
    .42 * (1 - p), 4.9 * scale, p, 1.85, coal);
  // A dense stem carries the flash into a taller cap. Offset side vents break the silhouette.
  ctx.volumetric.fireball(x, .62 + lift * scale, z, scale * (1.38 + .44 * lift),
    p, (1.95 + 1.15 * (1 - clamp(p / .19))) * ctx.gain, hot, flame, coal, seed);
  const jets = ctx.mobile || repeat ? 3 : 5;
  for (let i = 0; i < jets; i++) {
    const f = scatter(seed + i * 11), t = (p - i * .035) / (1 - i * .035);
    if (t <= 0) continue;
    const rise = 1 - (1 - t) ** 2, a = seed + i * GOLDEN_ANGLE;
    const d = i ? spread * (.13 + rise * (.35 + f * .22)) : .35 * rise;
    const dx = Math.cos(a) * d, dz = Math.sin(a) * d;
    const h = scale * (i ? 2.1 + f * 2.3 : 5.8) * rise;
    const size = scale * (i ? .73 + .48 * f : 1.42) * (.56 + .52 * lift);
    ctx.volumetric.fireball(x + dx, .52 + h, z + dz, size, t, 1.92 * ctx.gain, hot, flame, coal, seed + 7.3 * i);
    ctx.streak(x + dx, .52 + h, z + dz, dx, h, dz, size * 1.65, h + .9, trail, flame, .75 * (1 - t), .43);
  }
}

function eject(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number,
  elapsed: number, hot: number, flame: number, coal: number, seed: number, repeat: boolean) {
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
    ctx.volumetric.boulder(px, py, pz, size, a + t * 6, t * 9, a - t * 5, 0x291a1a, flame,
      fade * ctx.gain, frame.tex === ICE ? 2 : 0);
    ctx.streak(px, py, pz, dx, lift * (1 - 2 * t), dz, size * 1.7, 1.65 - t, GLOW, flame, .85 * fade, .54);
  }
  if (!ctx.firing) return;
  const count = Math.ceil((repeat ? 22 : 46) * ctx.density);
  for (let i = 0; i < count; i++) {
    const f = scatter(ctx.nextSeed()), a = i * GOLDEN_ANGLE + seed + .5 * f;
    const speed = radius * (2.6 + 4.8 * f), vertical = 3 + 11 * scatter(ctx.nextSeed());
    ctx.particles.spawnAt(x, .48, z, Math.cos(a) * speed, vertical, Math.sin(a) * speed,
      .94, 28, 3.7, .59 + f * .4, .2 + .26 * scatter(ctx.nextSeed()), .085,
      hot, flame, coal, i % 4 ? GLOW : STAR, a, 5, .94);
  }
  const smoke = Math.ceil((repeat ? 5 : 12) * ctx.density);
  for (let i = 0; i < smoke; i++) {
    const a = i * GOLDEN_ANGLE + seed, f = scatter(ctx.nextSeed());
    const dx = Math.cos(a), dz = Math.sin(a);
    ctx.particles.spawnAt(x + dx * .74, .64 + f, z + dz * .74,
      dx * (1 + f), 4 + 12 * f, dz * (1 + f), 1.26, -1.4, 3.6, 1.13 + .55 * f,
      1.45, 3.5 + f * 1.6, 0x895845, 0x574b49, 0x15151b, SMOKE, a, .87 - f * 1.74, .9);
    const gust = radius * (5.4 + f * 2.6);
    ctx.particles.spawnAt(x + dx * .38, .16, z + dz * .38, dx * gust, 1 + f, dz * gust,
      4.6, 5, 2.5, SHOCK + .06 * f, .55, 1.55 + .85 * f,
      0xffc378, 0x854f34, 0x33272a, SMOKE, a, 3 - 6 * f, .72);
  }
}

export function renderMeteorEffect(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: { x, z, yaw }, tex, age } = frame;
  const repeat = frame.kind === 'core_meteor_pulse';
  const radius = frame.event.radius || 3.6, delay = repeat ? 0 : WINDUP;
  const hot = tex === FIRE ? WHITE_GOLD : frame.core;
  const flame = tex === FIRE ? 0xff761b : frame.color, coal = tex === FIRE ? 0x701704 : 0x182033;
  const seed = scatter(x * 3.7 + z * 7.1 + yaw) * TAU;
  if (ctx.reduced) {
    ctx.ring(x, z, radius, flame, FRACTURE, .68, yaw);
    if (age >= delay) ctx.ring(x, z, radius * .88, flame, SCORCH, .64, seed, .38);
    return;
  }
  if (age < delay) return approach(ctx, frame, radius, hot, flame, coal, seed);

  const elapsed = age - delay, cool = clamp(elapsed / Math.max(.01, frame.life - delay));
  if (elapsed < SHOCK) shock(ctx, frame, radius, elapsed, hot, flame, repeat);
  erupt(ctx, frame, radius, elapsed, hot, flame, coal, seed, repeat);
  eject(ctx, frame, radius, elapsed, hot, flame, coal, seed, repeat);

  // The scar stays fixed in the stone after the pressure front has passed.
  const fade = 1 - cool * cool;
  ctx.ring(x, z, radius, flame, SCORCH, .66 * fade, seed, .24 + .60 * cool, .041);
  ctx.ring(x + Math.cos(seed) * radius * .17, z + Math.sin(seed) * radius * .17,
    radius * .69, flame, SCORCH, .51 * fade, seed + 1.17, .25 + .54 * cool, .043);
  ctx.ring(x, z, radius * .57, flame, FRACTURE, .18 * (1 - cool) ** 2, seed, cool, .048);
  ctx.volumetric.accretionRing(x, .06, z, .025, radius * .78, 0, 0, seed,
    flame, coal, .26 * (1 - cool) * ctx.gain, .08, 3);
  if (repeat) return;
  // Vent slower soot through the cracks as the fast ejecta disperse.
  if (elapsed > .24 && cool < .73 && ctx.frameDt > 0) {
    const wisps = Math.floor(ctx.frameDt * 27 * ctx.density + scatter(ctx.nextSeed()));
    for (let i = 0; i < wisps; i++) {
      const a = scatter(ctx.nextSeed()) * TAU, f = scatter(ctx.nextSeed()), d = radius * (.12 + f * .43);
      ctx.particles.spawnAt(x + Math.cos(a) * d, .14, z + Math.sin(a) * d,
        .45 + f, 1.6 + f * 3.4, -.8, 1, -1, 2.8, .76 + .31 * f,
        .8, 2.5 + f, 0x95543a, 0x3e3534, 0x151318, SMOKE, a, 1 - 2 * f, .78 * fade);
    }
  }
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
