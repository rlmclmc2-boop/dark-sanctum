import {
  ARC, CROWN, FRACTURE, GLOW, SCORCH, SMOKE, STAR, STATIC_ARC, TAU, VORTEX,
  clamp, fract, scatter, renderRepeatImpact, type EffectFrame, type SkillVfxContext,
} from '../types';

const DELAY = .3, HEIGHT = 17.6;
const WHITE = 0xf4ffff, CYAN = 0x78eaff, VIOLET = 0x8945ff;

function charge(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number, seed: number, ion: number) {
  const { event: { x, z }, age, color, core } = frame;
  const q = clamp(age / DELAY), power = q * q * q;
  ctx.lights.offer(x, 1.3 + q * .55, z, color, (1.6 + 24 * power) * ctx.gain, 4 + 3.8 * q, 49);
  ctx.point(x, .22, z, 1.1 + 2.2 * q, GLOW, ion, .18 + .63 * power);

  // The ground streamers close on a rising contact point as the leader descends.
  const count = ctx.mobile ? 3 : 5;
  for (let i = 0; i < count; i++) {
    const f = scatter(seed + i), a = seed + TAU * (i + .38 * f) / count;
    const d = radius * (.81 + .19 * f) * (1 - .64 * power);
    const px = x + Math.cos(a) * d, pz = z + Math.sin(a) * d;
    ctx.arc(px, .08, pz, x, .14 + 1.42 * power, z, i % 2 ? ion : color,
      .28 + .48 * q + .19 * f, .18 + .26 * q, seed + i);
    ctx.point(px, .1, pz, .16 + .22 * q, STAR, core, .48 + .38 * q);
  }
  const sparks = Math.ceil(22 * ctx.density);
  for (let i = 0; i < sparks; i++) {
    const f = scatter(i + 17), rise = fract(f + q * (1.1 + .7 * f));
    const a = seed + i * 2.399963, dx = Math.cos(a), dz = Math.sin(a);
    const d = radius * (.38 + .62 * scatter(i)) * (1 - .38 * rise - .32 * power);
    const y = .08 + rise * (.75 + 1.75 * q + .75 * f);
    ctx.streak(x + dx * d, y, z + dz * d, -dx * .23, 1, -dz * .23,
      .09 + .09 * f, .35 + q * .8, GLOW, i % 3 ? ion : core, Math.sin(Math.PI * rise) * (.58 + .34 * q), .35);
  }

  const gap = 1 - q, y = .35 + 11.8 * gap;
  const px = x + gap * (.86 * Math.cos(seed) + .53 * Math.sin(q * 16));
  const pz = z + gap * (.69 * Math.sin(seed) + .44 * Math.cos(q * 21));
  ctx.arc(x + .52, HEIGHT, z, px, y, pz, ion, .45 + .46 * q, .24 + .22 * q, seed + 21);
  ctx.arc(px, y, pz, px - .75 * gap - .24, y + 1.9, pz + .48, color, .32 + .46 * q, .22, seed + 22);
  ctx.point(px, y, pz, .39 + .72 * power, STAR, WHITE, .86);
}

function column(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, t: number, seed: number, ion: number) {
  const { event: { x, z }, color, core } = frame;
  const flash = (1 - clamp(t / .17)) ** 3;
  const fade = 1 - clamp(t / .34), current = fade * (1 + .28 * Math.sin(t * 49) ** 2);
  const power = current * ctx.gain;
  const edge = frame.tex === ARC ? VIOLET : color;
  // Matching seed, jag and endpoints keep the sheath registered to every kink.
  ctx.volumetric.boltTube(x, HEIGHT, z, x, .08, z, .24 + .07 * flash, WHITE, ion, power, seed, .87);
  ctx.volumetric.boltTube(x, HEIGHT, z, x, .08, z, .48 + .15 * flash, ion, edge, .32 * power, seed, .87);
  ctx.beam(x, z, HEIGHT, .42, WHITE, .81 * current, 5);
  ctx.beam(x, z, HEIGHT, 1.65, edge, .46 * current, 3, .34);
  ctx.helix(x, z, .98 + .24 * fade, 11.8, color, ion, ctx.mobile ? 1 : 2, 1.46, .84 * power);
  ctx.layers.add(VORTEX, x, .05, z, seed + 6 * t, 1.08, color, .36 * fade, 7.3, 1 - fade, 1.8, 0x26145e);
  const side = Math.sin(seed) > 0 ? -1 : 1;
  const forkX = x + side * 1.62, forkZ = z + .53 * Math.cos(seed);
  ctx.volumetric.boltTube(x, 8.7, z, forkX, 4.3, forkZ, .046, WHITE, ion, .88 * power, seed + 32, .42);
  ctx.point(forkX, 4.3, forkZ, .34, GLOW, ion, .78 * fade);
  ctx.arc(forkX, 4.3, forkZ, x + side * .52, .16, z, color, .92 * fade, .41, seed + 33);
  if (!ctx.mobile) ctx.arc(forkX, 4.3, forkZ, forkX + side * .84, 2.95, z - .43, ion, .67 * fade, .25, seed + 34);
  ctx.lights.offer(x, 2.25, z, 0x96daff, (112 * flash + 31 * fade * fade) * ctx.gain, 10.8, 58);
  if (flash > 0) {
    ctx.point(x, .82, z, 4.8, STAR, WHITE, .92 * flash);
    ctx.point(x, .55, z, 5.6, GLOW, ion, .85 * flash);
    ctx.streak(x, .87, z, 1, 0, 0, .56, 8.6, GLOW, core, .9 * flash);
  }
}

function discharge(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number, t: number,
  seed: number, ion: number) {
  const { event: { x, z }, color } = frame;
  const phase = clamp(t / .235), wave = 1 - (1 - phase) ** 3;
  if (phase < 1) {
    ctx.layers.add(CROWN, x, .05, z, seed, radius * (.19 + .76 * wave), ion,
      .46 * (1 - phase), .65, phase, 1.76, color);
    ctx.ring(x, z, radius * (.18 + 1.04 * wave), ion, FRACTURE, .63 * (1 - phase), seed);
  }

  // Reveal each bent path up to its moving tip. Forks only ignite once the tip passes the elbow.
  const count = ctx.mobile ? 6 : 7;
  for (let i = 0; i < count; i++) {
    const key = seed + i * 5, f = scatter(key), side = i % 2 ? 1 : -1;
    const a = seed + TAU * (i + .48 * f) / count, dx = Math.cos(a), dz = Math.sin(a);
    const reach = radius * (1 + .3 * scatter(key + 1)), bend = .43 + .18 * f;
    const travel = 1 - (1 - clamp(t / (.14 + .09 * f))) ** 2;
    const front = .12 + .88 * travel, stem = Math.min(front, bend);
    const offset = side * (.17 + .21 * scatter(key + 2));
    const bx = x + (dx - dz * offset) * reach * stem, bz = z + (dz + dx * offset) * reach * stem;
    const split = clamp((front - bend) / (1 - bend));
    const tx = bx + (x + dx * reach - bx) * split, tz = bz + (z + dz * reach - bz) * split;
    const alpha = 1 - clamp((t - .075 - .065 * f) / .24);
    if (alpha <= 0) continue;
    ctx.arc(x, .18, z, bx, .12, bz, i % 2 ? ion : color, alpha, .46, key);
    if (split > 0) {
      ctx.volumetric.boltTube(bx, .12, bz, tx, .11, tz, .037, WHITE, i % 2 ? color : ion,
        alpha * ctx.gain, key, .28 * split);
      if (i % 2 === 0) {
        const fork = reach * split * (.21 + .17 * f);
        ctx.arc(bx, .12, bz, bx + (dx - side * dz) * fork, .08, bz + (dz + side * dx) * fork,
          color, .84 * alpha, .26, key + 2);
      }
    }
    ctx.point(tx, .14, tz, .33 + .21 * (1 - travel), STAR, i % 2 ? WHITE : ion, alpha);

    // Pop one drifting glint as each elbow discharges.
    const shed = .14 + .12 * f;
    if (t >= shed && t - ctx.frameDt < shed) {
      const drift = .48 + .42 * f;
      ctx.particles.spawnAt(bx, .14, bz, dx * drift, 1.1 + .65 * f, dz * drift,
        1.2, 0, 0, .26 + .16 * f, .14 + .14 * scatter(key + 3), .06,
        WHITE, ion, color, STAR, a, side * 1.6, .68);
    }
  }
}

function eject(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number, seed: number, ion: number) {
  const { event: { x, z }, color } = frame;
  const sparks = Math.ceil(38 * ctx.density);
  for (let i = 0; i < sparks; i++) {
    const f = scatter(i + seed), a = seed + i * 2.399963 + f * .4, dx = Math.cos(a), dz = Math.sin(a);
    const speed = Math.min(4.5, radius) * (1.5 + 2.65 * f);
    ctx.particles.spawnAt(x + dx * .23, .27, z + dz * .23, dx * speed, 2.4 + 5.4 * scatter(i + 41), dz * speed,
      2.15, 15, 2.8, .6 + .6 * scatter(i + 12), .21 + .19 * f, .055,
      WHITE, i % 2 ? ion : color, VIOLET, i % 4 ? GLOW : STAR, a, 3, .94);
  }
  const wisps = Math.ceil(10 * ctx.density);
  for (let i = 0; i < wisps; i++) {
    const f = scatter(i + 32), a = seed + (i + f * .62) * TAU / wisps, dx = Math.cos(a), dz = Math.sin(a);
    const d = radius * (.23 + .34 * f), px = x + dx * d, pz = z + dz * d;
    ctx.particles.spawnAt(px, .28, pz, dx * 1.4, 1.25 + f * 1.5, dz * 1.4,
      1.35, -.82, 3.2, 1.11 + .28 * f, .68, 2.15 + f,
      0xd1dcff, i % 2 ? 0x9575d2 : 0x372f52, 0x180f2d, SMOKE, a, i % 2 ? .8 : -.7, 1.06);
    // SCORCH is additive. A second, grounded layer of normal-blended ash darkens the stone.
    const size = Math.min(3.2, radius * (.69 + .34 * f)), y = .04 + size * .25;
    ctx.particles.spawnAt(px, y, pz + .58 * y, 0, 0, 0, 0, 0, 0, 1.38, .68 * size, size,
      0x21182a, 0x0e0913, 0x070410, SMOKE, a, 0, 1.65);
  }
}

function aftermath(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number, t: number,
  seed: number, ion: number) {
  const { event: { x, z }, color } = frame;
  // Frame-local marks yield to detached soot and arc sprites before the default .72 s burst retires.
  const fade = clamp((Math.min(1.5, frame.life) - frame.age) / .16);
  const cool = clamp(t / 1.2);
  ctx.ring(x, z, radius * .94, color, SCORCH, .65 * fade, seed, .3 + .66 * cool);
  ctx.ring(x, z, radius * .86, color, FRACTURE, .25 * (1 - cool) * fade, seed);
  if (t < .36) {
    const drag = Math.exp(-2.3 * t), streaks = Math.ceil(16 * ctx.density);
    for (let i = 0; i < streaks; i++) {
      const a = seed + i * 2.399963, dx = Math.cos(a), dz = Math.sin(a);
      const speed = Math.min(4.5, radius) * (2.8 + 3.5 * scatter(i + seed));
      const d = .28 + speed * (1 - drag) / 2.3, up = 3 + 4 * scatter(i + 47);
      ctx.streak(x + dx * d, .2 + t * (up - 8 * t), z + dz * d, dx * speed * drag, up - 16 * t, dz * speed * drag,
        .13, 1.55 * drag, GLOW, i % 2 ? ion : WHITE, .86 * (1 - t / .36), .4);
    }
  }
  if (t < .16) return;
  const count = ctx.mobile ? 2 : 3;
  for (let i = 0; i < count; i++) {
    const cycle = t * 8 + i / count, spark = fract(cycle);
    if (spark > .57) continue;
    const key = seed + Math.floor(cycle) + i * 17, a = key * 2.399963;
    const dx = Math.cos(a), dz = Math.sin(a), d = radius * (.24 + .41 * scatter(key));
    const px = x + dx * d, pz = z + dz * d;
    ctx.arc(px, .09, pz, px + (dx - dz * .6) * .7, .12, pz + (dz + dx * .6) * .7,
      ion, fade * (1 - cool) * Math.sin(spark * 5.5), .23, key);
  }
}

export function renderThunderPillarEffect(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: e, kind, age, color } = frame;
  const radius = e.radius || 2.8;
  if (ctx.reduced) {
    ctx.ring(e.x, e.z, radius, color, STATIC_ARC, .77, e.yaw);
    return;
  }
  if (kind === 'core_thunderpillar_pulse') return renderRepeatImpact(ctx, frame);
  const seed = e.yaw + e.x * .73 + e.z * .39;
  const ion = frame.tex === ARC ? CYAN : frame.core;
  if (age < DELAY) return charge(ctx, frame, radius, seed, ion);

  const t = age - DELAY;
  if (ctx.firing) eject(ctx, frame, radius, seed, ion);
  if (t < .34) column(ctx, frame, t, seed, ion);
  if (t < .38) discharge(ctx, frame, radius, t, seed, ion);
  aftermath(ctx, frame, radius, t, seed, ion);
}
