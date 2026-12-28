import {
  DOME, SMOKE, STAR, GLOW, GOLD, VIOLET, TAU, clamp, fract, scatter, SIGIL, FRACTURE, BLAST, SCORCH,
  renderRepeatImpact, type EffectFrame, type SkillVfxContext,
} from '../types';

const HEIGHT = 1.32, CLEARANCE = HEIGHT - .18, PULL = 1.8, PINCH = .35;
const EXTENSION = PULL * .3, SURGE = .43;
const VOID = 0x020006, PLASMA = 0x8641ff, WHITE_GOLD = 0xffefbc;
const GOLDEN_ANGLE = 2.399963;

function infall(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number, horizon: number,
  clock: number, pinch: number, suction: number) {
  const { x, z, yaw } = frame.event;
  const spin = yaw - clock * 1.65;
  // The helix shader tapers to half radius. Only use it for the last turn into the throat.
  for (let i = 0; i < 3; i++) {
    ctx.threads.push(x, .32 + i * .09, z, horizon * (1.78 + i * .12), 0, HEIGHT - .32 - i * .09, 0, 0,
      spin + i * TAU / 3, -2.8 - .41 * i, 0, .11 + .05 * pinch,
      i ? PLASMA : 0xdf822a, (.48 + .26 * pinch) * ctx.gain, i ? VIOLET : WHITE_GOLD);
  }

  const count = Math.ceil(44 * ctx.density);
  const reach = (radius - horizon) * (1 - .91 * pinch);
  for (let i = 0; i < count; i++) {
    const seed = scatter(i + 51), rate = .63 + .43 * seed;
    const flow = fract(scatter(i) + clock * rate), left = 1 - flow;
    const d = horizon + reach * left * (1 - .24 * flow);
    // Gather the fast dust into three trailing arms. Larger fragments drift between them.
    const rubble = i % 9 === 1;
    const lane = rubble ? i * GOLDEN_ANGLE : (i % 3) * TAU / 3 + (seed - .5) * (.89 - .56 * flow);
    const a = spin + lane - flow * (1.12 + 3.1 * flow);
    const dx = Math.cos(a), dz = Math.sin(a);
    const lift = 1 - left * (1 - .91 * pinch);
    const px = x + d * dx, pz = z + d * dz;
    const py = .14 + (HEIGHT - .14) * lift * (.24 + .76 * lift);
    const fade = clamp(flow * 9) * clamp(left * 6) * (1 - .55 * pinch);
    // Differentiate the spiral so each tail follows its moving head, even on the steep inner turn.
    const inward = reach * rate * (1.24 - .48 * flow)
      + (radius - horizon) * left * (1 - .24 * flow) * suction;
    const tangent = d * (1.65 + rate * (1.12 + 6.2 * flow + (rubble ? 0 : .56 * (seed - .5))));
    const vy = (HEIGHT - .14) * (rate * (1 - .91 * pinch) + left * suction) * (.24 + 1.52 * lift);
    const gold = i % 4 === 0;
    const tint = gold ? 0xffa131 : 0x853aff;
    ctx.streak(px, py, pz, -dx * inward + dz * tangent, vy, -dz * inward - dx * tangent,
      .085 + .115 * seed, (.76 + .97 * seed + .83 * pinch) * fade, GLOW, tint, .73 * fade, .28);
    if (rubble) {
      ctx.volumetric.boulder(px, py, pz, (.084 + .068 * seed) * fade, a, clock * 5 + i, a * 2,
        0x161021, 0x663692, ctx.gain, 0);
    } else {
      ctx.point(px, py, pz, .11 + seed * .14, gold ? STAR : GLOW, gold ? GOLD : VIOLET, .83 * fade);
    }
  }
}

function collapse(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, r: number, age: number, life: number) {
  const { event: e } = frame;
  const { x, z, yaw } = e;
  const p = clamp(age / life), phase = clamp(age / .34), left = 1 - phase;
  const front = r * (1 - .86 * left ** 3);
  // The impact footprint is exact from frame zero. Cracks follow the front, then cool in place.
  if (left > 0) ctx.ring(x, z, r, PLASMA, BLAST, .52 * left, yaw);
  if (age > .015 && left > 0)
    ctx.ring(x, z, front * .89, GOLD, FRACTURE, .38 * left, yaw, phase, .052);
  if (age > .045)
    ctx.ring(x, z, r * .84, PLASMA, SCORCH, .9 * (1 - p ** 5), yaw, .16 + .52 * p, .042);
  if (ctx.reduced || phase >= 1) return;

  const flash = (1 - clamp(age / .105)) ** 2;
  const rebound = clamp(age / .21);
  const voidRadius = .16 + .69 * Math.sin(Math.PI * rebound);
  if (rebound < 1) {
    ctx.volumetric.boulder(x, HEIGHT, z, voidRadius, yaw, 0, 0, VOID, 0xbf7aff,
      (1 - rebound ** 8) * ctx.gain, 1);
    ctx.point(x, HEIGHT, z, voidRadius * 3.5, SMOKE, VOID, .92 * (1 - rebound ** 3));
    ctx.point(x, HEIGHT, z, 5.4, GLOW, PLASMA, .9 * (1 - rebound) ** 4);
    ctx.point(x, HEIGHT, z, 4.4, STAR, WHITE_GOLD, .92 * flash);
    ctx.streak(x, HEIGHT, z, 1, 0, 0, .66, 7.8, GLOW, WHITE_GOLD, .92 * flash);
  }
  ctx.volumetric.shockDome(x, .045, z, r, 2.35, phase, PLASMA, 0x3b117c, 1.12 * ctx.gain, 2);
  ctx.volumetric.shockDome(x, .055, z, r * .9, 1.66, age / .29, 0xfffbe3, 0xffb442, .8 * ctx.gain, 2);
  ctx.lights.offer(x, HEIGHT, z, age < .075 ? WHITE_GOLD : PLASMA,
    (56 * flash + 21 * left * left) * ctx.gain, 8.5, 69);
  if (ctx.gain > .8) {
    // The floor shader stops at the first empty wave. Preserve earlier hits in the packed prefix.
    const waves = ctx.heatWaves;
    for (let i = 0; i < waves.length; i += 4) {
      if (waves[i + 3] > 0) continue;
      waves[i] = x;
      waves[i + 1] = z;
      waves[i + 2] = front;
      waves[i + 3] = .23 * left;
      break;
    }
  }

  if (ctx.firing) ctx.spray(e, Math.min(5, r) * 1.18, 38, STAR, PLASMA, .38, GOLD, 0, HEIGHT);
  const count = Math.ceil(26 * ctx.density);
  for (let i = 0; i < count; i++) {
    const f = scatter(i), a = yaw + i * GOLDEN_ANGLE + .27 * f;
    const dx = Math.cos(a), dz = Math.sin(a);
    const speed = r * (3.6 + 3.1 * f), d = .24 + speed * age * (1 - .48 * phase);
    const lift = scatter(i + 37) * 3.8 - 1.2;
    const px = x + d * dx, py = HEIGHT + age * (lift - 7 * age), pz = z + d * dz;
    if (i % 6 === 0)
      ctx.volumetric.boulder(px, py, pz, (.105 + .085 * f) * left, a, age * 15, i + age * 9,
        0x130d1a, PLASMA, ctx.gain, 0);
    ctx.streak(px, py, pz,
      dx * speed * (1 - .96 * phase), lift - 14 * age, dz * speed * (1 - .96 * phase),
      .12 + .13 * f, (.75 + 1.83 * f) * left, GLOW, i % 3 ? PLASMA : WHITE_GOLD, .91 * left, .19);
  }
  if (age >= .24) return;
  const bolts = Math.ceil(6 * ctx.density);
  for (let i = 0; i < bolts; i++) {
    const a = yaw + i * TAU / bolts + .65 * scatter(i + 17);
    const d = front * (.72 + .26 * scatter(i));
    const dx = Math.cos(a), dz = Math.sin(a), root = voidRadius * 1.19;
    ctx.volumetric.boltTube(x + root * dx, HEIGHT, z + root * dz, x + d * dx, .18 + scatter(i + 7) * .83,
      z + d * dz, .022 + .015 * scatter(i + 4), i % 3 ? 0xeddcff : WHITE_GOLD, PLASMA,
      (1 - age / .24) * ctx.gain, i * 13.7, .48);
  }
}

export function renderGravityEffect(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: e, kind, age, persistent, color, p, r } = frame;
  const { x, z, yaw } = e;
  if (kind === 'core_gravity_collapse') return collapse(ctx, frame, r, age, frame.life);
  if (kind === 'core_gravity_pulse') {
    ctx.volumetric.shockDome(x, .04, z, r, 1.6, p, GOLD, VIOLET, .58 * ctx.gain, 2);
    return renderRepeatImpact(ctx, frame);
  }

  const radius = e.radius || 4.5;
  if (!persistent && age >= PULL) return collapse(ctx, frame, radius, age - PULL, frame.life - PULL);
  ctx.ring(x, z, radius, color, SIGIL, .42);
  if (ctx.reduced) return;

  // Undated fields can survive the first pinch. Align later beats with the 30% duration steps.
  // Only the separate collapse event detonates a persistent field.
  const extra = persistent && !e.duration ? Math.max(0, Math.floor((age - PULL + PINCH) / EXTENSION)) : 0;
  const end = persistent && e.duration > 0 ? e.duration : PULL + extra * EXTENSION;
  const wind = clamp((age - end + PINCH) / PINCH);
  const recovery = clamp((age - end) / (EXTENSION - PINCH));
  const pinch = wind * wind * (3 - 2 * wind) * (1 - recovery * recovery * (3 - 2 * recovery));
  const rush = extra + wind ** 3;
  const clock = age + SURGE * rush;
  const beat = (.5 - .5 * Math.cos(age * 12.6)) ** 2;
  const horizon = Math.min(.69, radius * .29) * (1 - .115 * beat) * (1 - .74 * pinch);
  const disk = Math.min(radius * .76, 3.95) * (1 - .16 * beat) * (1 - .77 * pinch);
  // With zero roll, pitch alone sets the vertical extent. Allow for the shader's .012 ripple too.
  const tilt = Math.min(.39, Math.asin(clamp(CLEARANCE / disk - .013)));
  const lensTilt = 1.065;
  const lens = Math.min(horizon * 1.85, CLEARANCE / (Math.sin(lensTilt) + .013));
  const flare = pinch * pinch;
  ctx.volumetric.boulder(x, HEIGHT, z, horizon, yaw, 0, 0, VOID,
    flare > .45 ? WHITE_GOLD : 0xffba6a, ctx.gain, 1);
  // Shader speed multiplies global time. Accelerate via local yaw to avoid jumps late in a raid.
  ctx.volumetric.accretionRing(x, HEIGHT, z, horizon * .92, disk, tilt, 0,
    yaw + Math.PI + .22 + .13 * Math.sin(age * 3.2) + rush * 1.85,
    0x9851df, 0x6425be, (.66 + .09 * beat) * ctx.gain, 2.45, 0);
  ctx.volumetric.accretionRing(x, HEIGHT, z, horizon * 1.16, lens, lensTilt, 0,
    yaw + .13 + .16 * Math.sin(age * 4.7) + rush * .62,
    flare > .45 ? WHITE_GOLD : 0xff9c2b, 0x8738b6, (.81 + .12 * beat + .65 * flare) * ctx.gain, 3.9, 0);
  ctx.point(x, HEIGHT, z, horizon * 1.24, SMOKE, VOID, .78);
  ctx.layers.add(DOME, x, .08, z, clock, horizon * 1.48, PLASMA, .21, horizon * 1.24, .15, 1.4, 0x190935);
  ctx.lights.offer(x, HEIGHT, z, flare > .45 ? WHITE_GOLD : PLASMA,
    (2.8 + 2.2 * beat + 13 * flare) * ctx.gain, 4.6, 38);
  // Express the radius change in the same accelerated time as particle travel.
  const suction = .91 * 6 * wind * (1 - wind) / (PINCH + 3 * SURGE * wind * wind);
  infall(ctx, frame, radius, horizon, clock, pinch, suction);
}
