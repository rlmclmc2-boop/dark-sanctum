import type { RenderProjectileSnapshot } from '../../../types/game';
import {
  CROWN, LANCE, WATER, SMOKE, GLOW, RIPPLE, TAU, clamp, scatter, type EffectFrame, type SkillVfxContext,
} from '../types';

const DEEP = 0x04579e, BLUE = 0x18b4ff, FOAM = 0xe6fdff;
const OCEAN = 0x084f8f, AQUA = 0x1bc5ff, SPRAY = 0xe0fbff;
const TIP_TRACK = -1;

// The contact cue currently omits the heading. Keep two full projectile batches of
// motion samples so a piercing shot and a shot retired on contact both have a trace.
const SAMPLE = 5;
const motion = new Float64Array(2 * 180 * SAMPLE);
// Use a scene-local buffer as an identity token without retaining the renderer.
let sceneToken: Float32Array | undefined;
let cursor = 0, used = 0;

function contactYaw(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { x, z, yaw } = frame.event;
  if (yaw || sceneToken !== ctx.heatWaves) return yaw;
  const at = ctx.lastTime - frame.age;
  let best = .32 * .32, heading = yaw;
  for (let n = 0, i = cursor; n < used; n += SAMPLE) {
    i = (i || motion.length) - SAMPLE;
    const dt = at - motion[i];
    if (dt > .065) break;
    if (dt < -.025) continue;
    const vx = motion[i + 3], vz = motion[i + 4];
    const dx = x - motion[i + 1] - vx * dt, dz = z - motion[i + 2] - vz * dt;
    const error = dx * dx + dz * dz;
    if (error < best) {
      best = error;
      heading = Math.atan2(vx, vz);
    }
  }
  return heading;
}

export function renderTideboltProjectile(ctx: SkillVfxContext, x: number, y: number, z: number,
  vx: number, vz: number, r: number) {
  if (sceneToken !== ctx.heatWaves || (used && ctx.lastTime < motion[(cursor || motion.length) - SAMPLE])) {
    sceneToken = ctx.heatWaves;
    cursor = used = 0;
  }
  motion[cursor++] = ctx.lastTime;
  motion[cursor++] = x;
  motion[cursor++] = z;
  motion[cursor++] = vx;
  motion[cursor++] = vz;
  if (cursor === motion.length) cursor = 0;
  used = Math.min(used + SAMPLE, motion.length);

  const unit = r / (Math.hypot(vx, vz) || 1);
  const dx = vx * unit, dz = vz * unit;
  ctx.streak(x, y, z, vx, 0, vz, r * 2.32, r * 7.4, WATER, DEEP, .88, .29);
  ctx.streak(x, y, z, vx, 0, vz, r * 1.68, r * 5.35, WATER, BLUE, .76, .06);
  // Only the narrow, leading crest catches white light.
  ctx.point(x + dx * 1.66, y + r * .16, z + dz * 1.66, r * .96, GLOW, FOAM, .86);
}

export function renderTideboltWake(ctx: SkillVfxContext, x: number, y: number, z: number, yaw: number, s: RenderProjectileSnapshot) {
  if (ctx.reduced) return;
  // The mask points down local -Z. Positive Z in this basis goes back along the wake.
  const bx = Math.sin(yaw), bz = Math.cos(yaw), r = Math.max(.085, s.radius * s.scale);
  const back = 2.45 * r;
  ctx.layers.add(LANCE, x + bx * back, y, z + bz * back, yaw, 5.45 * r, BLUE, .33, 3.48 * r, .06, .48, DEEP);
  // Match the shared trail's open edge with a forward taper. Each pair replaces
  // both points before submission, so all bolts can share one scratch track.
  const tip = r * 3.2, width = r * 2.45;
  ctx.trails.add(TIP_TRACK, x - bx * tip, y, z - bz * tip, width, DEEP, FOAM, false, undefined, undefined, 2);
  ctx.trails.add(TIP_TRACK, x, y, z, width, DEEP, 0x56d4ff, true, undefined, undefined, 2);
  const lip = r * (.46 + .1 * Math.sin(ctx.t * 24));
  ctx.streak(x + bz * lip, y + .12 * r, z - bx * lip, s.vx - bz, 0, s.vz + bx,
    r * .48, r * 4.65, GLOW, 0x73ebff, .72, .23);
  if (!ctx.frameDt) return;
  const dt = ctx.frameDt * ctx.density;
  const drops = Math.floor(53 * dt + scatter(ctx.nextSeed()));
  for (let i = 0; i < drops; i++) {
    const q = scatter(ctx.nextSeed()), side = 2 * scatter(ctx.nextSeed()) - 1;
    const d = r * (1.15 + q * 2.35), w = r * side * .82;
    ctx.particles.spawnAt(x + bx * d + bz * w, y - q * r, z + bz * d - bx * w,
      bx * 1.6 + bz * side * 1.9, .45 + q * 1.32, bz * 1.6 - bx * side * 1.9,
      1.25, 13, .48, .45 + q * .22, .13 + q * .09, .065, FOAM, BLUE, DEEP, WATER, q * TAU, side, .84);
  }
  if (scatter(ctx.nextSeed()) < 19 * dt) {
    const q = scatter(ctx.nextSeed()), d = (2.4 + q * 1.9) * r;
    ctx.particles.spawnAt(x + bx * d, y - r * .38, z + bz * d, bx * .95, .28, bz * .95,
      1.8, -.45, 1.3, .31 + q * .15, .33, .68 + .35 * q,
      0xd8f8ff, 0x4cc4f0, 0x134a78, SMOKE, q * TAU, 1.6 - 3.2 * q, .35);
  }
}

function burst(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number) {
  const { event: { x, z }, airY } = frame;
  const yaw = contactYaw(ctx, frame), fx = Math.sin(yaw), fz = Math.cos(yaw);
  const light = ctx.mobile || ctx.density < .8;
  const count = light ? 26 : 30, glints = light ? 8 : 10, plumes = light ? 10 : 12;
  const phase = scatter(ctx.nextSeed()) * TAU;

  // One stream punches through the target. The rest peel off into a broken crown.
  for (let i = 0; i < count; i++) {
    const jet = i % 3 === 0;
    const q = scatter(ctx.nextSeed()), h = scatter(ctx.nextSeed()), u = scatter(ctx.nextSeed());
    const a = yaw + (jet ? (q - .5) * .86 : phase + i * 2.399963 + q * .36);
    const dx = Math.sin(a), dz = Math.cos(a), d = radius * (jet ? .24 + .5 * u : .12 + .24 * u);
    const speed = jet ? 4.2 + 2.4 * u : 1.95 + 2.25 * u;
    const vy = 3.5 + h * 5, gravity = 14 + 4 * scatter(ctx.nextSeed());
    // Allow time for ground contact and the pool's damped rebound, even on the high arcs.
    ctx.particles.spawnAt(x + dx * d, airY + .24 * (q - .5), z + dz * d,
      dx * speed + fx * 1.18, vy, dz * speed + fz * 1.18,
      1.18, gravity, .54, .64 + 1.65 * vy / gravity, .18 + .15 * q, .095 + .045 * u,
      jet ? SPRAY : 0x50d4ff, AQUA, OCEAN, WATER, a, 3 * h - 1.5, .9);
  }
  for (let i = 0; i < glints; i++) {
    const q = scatter(ctx.nextSeed()), h = scatter(ctx.nextSeed());
    const a = yaw + (i % 3 ? (q - .5) * .72 : (q - .5) * 3.7);
    const dx = Math.sin(a), dz = Math.cos(a), speed = 7.2 + h * 5.1;
    const d = radius * (.18 + .42 * q);
    ctx.particles.spawnAt(x + dx * d, airY + h * .32, z + dz * d,
      dx * speed, 1.6 + 4.1 * q, dz * speed, 3.8, 12, .22, .25 + .2 * h, .15 + .1 * q, .055,
      FOAM, SPRAY, AQUA, GLOW, a, 0, .94);
  }
  for (let i = 0; i < plumes; i++) {
    const q = scatter(ctx.nextSeed()), h = scatter(ctx.nextSeed());
    const a = phase + i * 2.399963, dx = Math.sin(a), dz = Math.cos(a);
    const d = radius * (.21 + .42 * q), speed = 1.35 + q * 1.82;
    ctx.particles.spawnAt(x + dx * d, .18 + airY * h * .66, z + dz * d,
      dx * speed + fx * .91, .62 + h * 1.86, dz * speed + fz * .91,
      2.8, -.36, 1.8, .62 + .4 * q, .42 + h * .36, 1.05 + q * .74,
      0xd8f8ff, 0x4cc4f0, 0x134a78, SMOKE, a, 2.4 * h - 1.2, .55);
  }

  // The final reflection outlives the cue. Lift the camera-facing quad along the
  // 60-degree sightline to keep its feathered lower half out of the floor.
  const lift = .5 * radius;
  ctx.particles.spawnAt(x, .045 + lift, z + lift / Math.sqrt(3), 0, 0, 0, 0, 0, 0, 1.24, .34 * radius, 2.3 * radius,
    0x70eaff, AQUA, OCEAN, WATER, phase, .18, .38);
}

export function renderTideboltEffect(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: { x, z, yaw, radius: contact }, p } = frame;
  const radius = Math.max(1.2, contact);
  if (ctx.firing && !ctx.reduced) burst(ctx, frame, radius);

  // A short, tall upwelling collapses into a much lower, delayed sheet.
  const inner = clamp(p / .51), outer = clamp((p - .12) / .68);
  if (inner < 1) {
    ctx.volumetric.waterWave(x, .06, z, radius * (.32 + .19 * inner), 1.32 - .48 * inner,
      yaw, inner, AQUA, SPRAY, .78 * ctx.gain);
  }
  if (outer > 0 && outer < 1) {
    ctx.volumetric.waterWave(x, .04, z, radius * (.68 + .34 * outer), .54 - .29 * outer,
      yaw + .78, outer, OCEAN, AQUA, .77 * ctx.gain * clamp(outer * 7));
  }
  const crest = clamp(p / .68);
  if (crest < 1) {
    ctx.layers.add(CROWN, x, .065, z, yaw, radius * (.32 + .86 * (1 - (1 - crest) ** 2)),
      AQUA, .88 * (1 - crest), 2.9 - 1.8 * crest, crest, 1.05, OCEAN);
  }

  const wet = 1 - p * p * (3 - 2 * p);
  const spread = 1 - (1 - p) ** 3;
  ctx.volumetric.accretionRing(x, .045, z, .055 * radius, radius * (.28 + .86 * spread),
    0, 0, yaw, AQUA, OCEAN, .48 * wet * ctx.gain, 1.38, 2);
  if (ctx.ringsLeft > 0) {
    ctx.ring(x, z, radius * 1.35 * (.12 + .88 * (1 - (1 - p) ** 2)), AQUA, RIPPLE, .34 * wet, yaw, p, .048);
  }
  const echo = clamp((p - .24) / .76);
  if (echo > 0 && ctx.ringsLeft > 0) {
    ctx.ring(x, z, radius * 1.2 * (.12 + .88 * (1 - (1 - echo) ** 2)), SPRAY, RIPPLE,
      .28 * clamp(echo * 6) * (1 - echo * echo * (3 - 2 * echo)), yaw + .64, echo, .052);
  }
}
