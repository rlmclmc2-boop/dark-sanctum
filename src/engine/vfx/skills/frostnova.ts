import {
  ARC, CROWN, FRACTURE, GLOW, ICE, STAR, TAU, clamp, scatter, renderRepeatImpact,
  type EffectFrame, type SkillVfxContext,
} from '../types';

const CORE = 0xe6faff, SAPPHIRE = 0x165694, COBALT = 0x1f6fc2;
const SPOKE = TAU / 6, SHOCK_TIME = .30, SHATTER_TIME = .465;

// One immutable layout shared by all casts. Each pair grows from fixed XZ roots.
const clusters = Array.from({ length: 12 }, (_, i) => {
  const outer = i < 6, q = scatter(i + 14);
  const fraction = (outer ? .62 : .35) + .1 * scatter(i + 27);
  return {
    outer, q, fraction, side: i % 2 ? -1 : 1,
    angle: (outer ? i + .5 : i - 6) * SPOKE + (scatter(i) - .5) * .2,
    pitch: .4 + .18 * scatter(i + 55),
    width: outer ? .39 + .11 * q : .27 + .08 * q,
    height: outer ? 2.2 + .8 * q : 1.28 + .66 * q,
    flank: .49 + .19 * scatter(i + 9),
    // Invert the cubic expansion to release each cluster as the wave arrives.
    start: SHOCK_TIME * (1 - Math.cbrt((1 - fraction) / .86)),
    split: SHATTER_TIME + (outer ? .1 : 0) + .085 * scatter(i + 42),
    crack: .09 + .15 * scatter(i + 38),
    rubble: fraction + .09 + .13 * scatter(i + 37),
    chunk: .23 + .22 * scatter(i + 19),
  };
});

function radiusOf(frame: Readonly<EffectFrame>) {
  return frame.event.radius || 4.2;
}

// More rake on the camera-facing arc keeps its tips clear of their roots.
function spirePitch(base: number, dz: number) {
  return base + .51 * Math.max(0, dz);
}

function smooth(t: number) {
  const u = clamp(t);
  return u * u * (3 - 2 * u);
}

// Let the pool carry the mist and a single glint per spire root through the thaw.
function leaveRime(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { x, z, yaw } = frame.event;
  const radius = radiusOf(frame);
  const count = Math.ceil(4 * ctx.density);
  for (let i = 0; i < 6; i++) {
    const axis = yaw + clusters[i].angle;
    for (let j = 0; j < count; j++) {
      const seed = i * 4 + j, q = scatter(seed + 73);
      const a = j ? axis + (scatter(seed + 39) - .5) * .58 : axis;
      const d = radius * (j ? .35 + .55 * scatter(seed + 22) : clusters[i].fraction);
      const dx = Math.sin(a), dz = Math.cos(a), drift = .36 + .32 * q;
      const px = x + dx * d, pz = z + dz * d;
      ctx.particles.spawnAt(px, .12, pz, dx * drift, .12 + .1 * q, dz * drift,
        .35, 0, .12, .85 + .25 * q, .65, 1.55 + .55 * q,
        0x62baff, COBALT, SAPPHIRE, GLOW, a, q - .5, .16 + .08 * q);
      if (j === 0) {
        ctx.particles.spawnAt(px, .18, pz, dx * .18, .25 + .3 * q, dz * .18,
          .15, .72, .08, .75 + .3 * scatter(seed + 51), .22, .04,
          CORE, 0x91ddff, COBALT, STAR, q * TAU, clusters[i].side * (3 + 3 * q), .78);
      }
    }
  }
}

function eruption(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { x, z, yaw } = frame.event;
  const radius = radiusOf(frame), age = frame.age;
  const count = Math.ceil(24 * ctx.density);
  for (let i = 0; i < count; i++) {
    const q = scatter(i + 31);
    const t = (age - .045 * scatter(i)) / (.16 + .09 * q);
    if (t <= 0 || t >= 1) continue;
    const a = yaw + TAU * (i + .68 * scatter(i + 21)) / count;
    const dx = Math.sin(a), dz = Math.cos(a);
    const d = radius * (.09 + (.82 + .22 * q) * t * (2 - t));
    const lift = .42 + .76 * scatter(i + 60);
    ctx.streak(x + dx * d, .22 + 4 * lift * t * (1 - t), z + dz * d,
      dx, .42 * (1 - 2 * t), dz, .14 + .12 * q, (.7 + .92 * q) * (1 - .55 * t),
      ICE, i % 3 ? CORE : 0x65baff, .92 * (1 - t * t), .38);
  }
}

// Streaks face the camera. At 60 degrees, pin the lower end to the stone so the
// near half of a crack cannot sink below the floor and vanish on the south arc.
function fissure(ctx: SkillVfxContext, x: number, z: number, dx: number, dz: number,
  start: number, end: number, tint: number, alpha: number) {
  if (end <= start) return;
  const near = dz > 0 ? end : start;
  const length = (end - start) * Math.sqrt(1 - .25 * dz * dz);
  ctx.streak(x + dx * near, .07, z + dz * near, dx, 0, dz, Math.min(.56, length * .14), length,
    ARC, tint, alpha, dz > 0 ? .5 : -.5);
}

function ground(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { x, z, yaw } = frame.event;
  const radius = radiusOf(frame), age = frame.age;
  const ice = frame.element === 'ice' || !frame.element;
  const phase = clamp(age / SHOCK_TIME);
  const front = radius * (1 - .86 * (1 - phase) ** 3);
  if (phase < 1) {
    const core = ice ? CORE : frame.core;
    ctx.volumetric.shockDome(x, .045, z, radius, radius * .19, phase, core, SAPPHIRE, .29 * ctx.gain, 1);
    if (age < .18) ctx.layers.add(CROWN, x, .04, z, yaw, front, 0x4ea6ef,
      .18 * (1 - age / .18), .58, age / .18, 1.25, SAPPHIRE);
  }
  const frost = 1 - smooth((age - .5) / .4);
  const scale = Math.min(1, radius / 3.5);
  ctx.ring(x, z, front, ice ? 0x5eaffc : frame.color, FRACTURE, .28 * frost, yaw);
  if (ctx.ringsLeft > 0) ctx.ring(x, z, front * .71, 0x8cdeff, FRACTURE, .19 * frost, yaw + .39);
  for (let i = 0; i < clusters.length; i++) {
    const c = clusters[i], a = yaw + c.angle;
    const dx = Math.sin(a), dz = Math.cos(a);
    const end = Math.min(front, radius * (c.fraction + .12 + .22 * c.q));
    fissure(ctx, x, z, dx, dz, radius * c.crack, end,
      c.outer ? 0x72caff : 0x4698e1, (.48 + .2 * c.q) * frost);
    if (!c.outer || (ctx.mobile && i % 2)) continue;
    const r = scale * c.chunk * smooth((age - c.start - .04) / .095);
    const d = radius * c.rubble, offset = -c.side * scale * c.width * .76;
    if (r > 0) ctx.volumetric.boulder(x + dx * d + dz * offset, -.18 * r, z + dz * d - dx * offset,
      r, a, c.q * 1.7, c.side * .54, SAPPHIRE, 0x277aca, .9 * frost * ctx.gain, 2);
  }
}

function spires(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { age, event: e } = frame;
  const radius = radiusOf(frame), scale = Math.min(1, radius / 3.5);
  const ice = frame.element === 'ice' || !frame.element;
  const core = ice ? CORE : frame.core, edge = ice ? COBALT : frame.color;
  for (let i = 0; i < clusters.length; i++) {
    const c = clusters[i];
    if (age <= c.start || age >= c.split + .075) continue;
    const a = e.yaw + c.angle, dx = Math.sin(a), dz = Math.cos(a);
    const rootX = e.x + dx * radius * c.fraction, rootZ = e.z + dz * radius * c.fraction;
    const pitch = spirePitch(c.pitch, dz);
    const intact = 1 - smooth((age - c.split) / .075);
    const count = c.outer || ctx.density > .5 ? 2 : 1;
    for (let j = 0; j < count; j++) {
      const flank = j === 1;
      const elapsed = age - c.start - j * .023;
      if (elapsed <= 0) continue;
      const rise = 1 - (1 - clamp(elapsed / (flank ? .09 : .092 + .04 * c.q))) ** 3;
      const offset = j * c.side * scale * c.width * .92;
      const x = rootX + dz * offset, z = rootZ - dx * offset;
      const height = scale * c.height * rise * intact * (flank ? c.flank : 1);
      const w = scale * c.width * Math.sqrt(rise);
      const heading = a + j * c.side * .26, rake = pitch + j * .18;
      // YXZ rotation: zero roll keeps local +Y above the floor at every azimuth.
      ctx.volumetric.crystal(x, .025, z, flank ? w * .61 : w, height, w * (flank ? .67 : .9),
        heading, rake, 0, core, flank && ice ? SAPPHIRE : edge, (flank ? .84 : .94) * intact * ctx.gain, flank ? 1.55 : 1.68);
      const shine = height * (flank ? .48 : .41 + .17 * c.q + .19 * smooth(elapsed / .39));
      const lean = Math.sin(rake), up = Math.cos(rake);
      const vx = Math.sin(heading) * lean, vz = Math.cos(heading) * lean;
      const sx = x + vx * shine, sy = .025 + up * shine, sz = z + vz * shine;
      if (!flank) ctx.streak(sx, sy, sz, vx, up, vz, w * 1.85, height, GLOW, 0x298aff, .63 * intact);
      if (flank || c.outer) ctx.point(sx, sy, sz, w * (flank ? 2.1 : 3.1), GLOW,
        flank ? 0x308aff : 0x42acff, (flank ? .55 : .33) * intact);
    }
  }
}

// Split just below each tip and fan chips out along short ballistic arcs.
function shatter(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { age, event: e } = frame;
  const radius = radiusOf(frame), scale = Math.min(1, radius / 3.5);
  const chips = Math.ceil(3 * ctx.density);
  for (let i = 0; i < clusters.length; i++) {
    const c = clusters[i], t = (age - c.split) / .22;
    if (t < 0 || t >= 1) continue;
    const a = e.yaw + c.angle, dx = Math.sin(a), dz = Math.cos(a);
    const pitch = spirePitch(c.pitch, dz);
    const tip = scale * c.height * .84;
    const d = radius * c.fraction + tip * Math.sin(pitch);
    const bx = e.x + dx * d, bz = e.z + dz * d, by = .025 + tip * Math.cos(pitch);
    if (t < .42) ctx.point(bx, by, bz, scale * c.width * 1.85, STAR, CORE, .92 * (1 - t / .42));
    for (let j = 0; j < chips; j++) {
      const k = scatter(90 + i * 3 + j);
      const spread = (j - (chips - 1) * .5) * .84 + (k - .5) * .56;
      const vx = Math.sin(a + spread), vz = Math.cos(a + spread);
      const travel = t * (.52 + .98 * k) * scale;
      ctx.streak(bx + vx * travel, Math.max(.04, by + t * (1.24 * k - 1.45 * t)), bz + vz * travel,
        vx, 1.24 * k - 2.9 * t, vz, .12 + .16 * k, .39 + .52 * k, ICE,
        j ? 0x77caff : CORE, .92 * (1 - t * t), .28);
    }
  }
}

function diamondDust(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { x, z, yaw } = frame.event;
  const radius = radiusOf(frame), age = frame.age;
  const count = Math.ceil(48 * ctx.density);
  for (let i = 0; i < count; i++) {
    const q = scatter(i + 82);
    const t = (age - .085 - .28 * q) / (.43 + .1 * scatter(i + 20));
    if (t <= 0 || t >= 1) continue;
    const a = yaw + i * 2.39996, d = radius * (.24 + .65 * scatter(i + 50) + .13 * t);
    const y = .3 + .38 * q + 4 * t * (1 - t) * (.25 + .87 * scatter(i));
    const glint = (.5 + .5 * Math.sin(17 * t + 29 * q)) ** 6;
    ctx.point(x + Math.sin(a) * d, y, z + Math.cos(a) * d,
      .19 + .39 * glint, i % 3 ? STAR : ICE, i % 3 ? CORE : 0x69caff,
      (.34 + .58 * glint) * 4 * t * (1 - t));
  }
}

export function renderFrostnovaEffect(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: e, kind, age, flash } = frame;
  if (kind === 'core_frostnova_pulse') return renderRepeatImpact(ctx, frame);
  const { x, z } = e;
  if (ctx.firing) leaveRime(ctx, frame);
  if (flash > 0) {
    ctx.point(x, 1.22, z, 2.5, STAR, CORE, .92 * flash);
    ctx.point(x, .52, z, 3.2, GLOW, 0x459fff, .65 * flash);
    ctx.lights.offer(x, 1.32, z, 0x479fff, (3.2 + 22 * flash) * ctx.gain, 6.2, 46);
  }
  ground(ctx, frame);
  if (age < SHOCK_TIME) eruption(ctx, frame);
  spires(ctx, frame);
  if (age >= SHATTER_TIME) shatter(ctx, frame);
  diamondDust(ctx, frame);
}
