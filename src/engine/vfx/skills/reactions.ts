import type { RenderVfxEvent, WorldSnapshot } from '../../../types/game';
import { SHOCK_RING } from '../../VfxProfiles';
import {
  FIRE, ICE, SMOKE, STAR, GLOW, GOLD, FROST, VIOLET, TAU, clamp, scatter,
  GRID, PETALS, type EffectFrame, type SkillVfxContext,
} from '../types';

const SAPPHIRE = 0x165694, ICE_WHITE = 0xedffff, AQUA = 0x42edff;
const AMBER = 0xff8724, VOLT = 0x873aff, MAGENTA = 0xff32c7;

function tint(from: number, to: number, t: number) {
  const s = 1 - t;
  return ((s * (from >> 16) + t * (to >> 16)) << 16)
    | ((s * ((from >> 8) & 255) + t * ((to >> 8) & 255)) << 8)
    | (s * (from & 255) + t * (to & 255));
}

function vaporize(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: e, age, airY, flash, p, fade } = frame;
  const { x, z, yaw } = e;
  const steam = 1 - (1 - clamp(age / .32)) ** 3;
  ctx.lights.offer(x, 1.1 + steam * .84, z, tint(0xffc878, AQUA, steam),
    (18 * flash + 11 * fade * fade) * ctx.gain, 5.8, 46);
  ctx.point(x, airY, z, 2.15, STAR, ICE_WHITE, .92 * flash);
  ctx.ring(x, z, .42 + 1.44 * steam, 0x56ffe6, SHOCK_RING, .98 * fade, yaw, p);

  // Stagger the billows along two curling updrafts. Each thins as it expands.
  const layers = ctx.mobile ? 3 : 5;
  for (let side = -1; side <= 1; side += 2) {
    for (let j = 0; j < layers; j++) {
      const delay = .38 * j / layers;
      const q = clamp((p - delay) / (1 - delay));
      if (!q) continue;
      const f = scatter(j + side * 11), curl = q * 7.2 + side * .63;
      const lift = q * (1.52 - .52 * q);
      const tx = x + side * (.2 + lift * (.93 + .27 * Math.sin(curl)));
      const ty = airY + lift * (3.15 + .77 * f);
      const tz = z + .26 * Math.cos(curl) - lift * (.56 + .32 * f);
      const size = .74 + lift * (1.56 + .66 * f);
      const opacity = clamp(q * 12) * (1 - q * q) * (1 - p * p);
      ctx.point(tx, ty, tz, size, SMOKE, side < 0 ? 0xfff6dd : 0xc4fcff, .41 * opacity);
      ctx.point(tx, ty - .18, tz, size, GLOW, 0x66eee2, .28 * opacity);
    }
  }
  if (!ctx.firing) return;
  const n = Math.ceil(12 * ctx.density);
  for (let i = 0; i < n; i++) {
    const f = scatter(ctx.nextSeed()), a = (i % 2) * Math.PI + (f - .5) * 1.18;
    const dx = Math.cos(a), dz = Math.sin(a);
    ctx.particles.spawnAt(x + .3 * dx, airY, z + .3 * dz, 1.75 * dx, 3.6 + f * 2.55, 1.35 * dz,
      1.16, -1.25, 3.4, .59 + f * .31, .62, 1.8 + .65 * f, ICE_WHITE, i % 2 ? 0xfff0cb : 0xaafaff,
      0x78bdda, SMOKE, a, 1.8 * Math.sin(a + 1), .45);
  }
  ctx.spray(e, 1.35, 10, GLOW, AQUA, .29, 0x66e5d8, 0, airY);
}

// Each shard keeps its own bearing, launch speed and apex for the entire burst.
// In the pool's YXZ basis, positive pitch with zero roll points along (sin a, cos a).
function eject(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, radius: number, count: number, melt: boolean) {
  const { event: { x, z, yaw }, airY, p, fade } = frame;
  const base = yaw + scatter(x * 3.17 + z * 5.23) * TAU;
  const travel = p * (2 - p), lift = 4 * p * fade;
  for (let i = 0; i < count; i++) {
    const f = scatter(i + 11), q = scatter(i + 35);
    const a = base + TAU * (i + .78 * (scatter(i + 62) - .5)) / count;
    const dx = Math.sin(a), dz = Math.cos(a);
    const hot = melt && (i & 1) === 1;
    const d = (melt && !hot ? .48 : .22) + radius * (.57 + .35 * q) * travel;
    const sx = x + dx * d, sy = .09 + airY * fade + lift * (.57 + 1.45 * f), sz = z + dz * d;
    const w = .075 + .116 * q, len = .48 + .87 * f;
    const pitch = .62 + .39 * q + .48 * travel;
    if (hot) {
      ctx.point(sx, sy, sz, w * 2.45, STAR, 0xffec94, .96 * fade);
      ctx.point(sx, sy, sz, w * 3.4, GLOW, 0xffaf21, .88 * fade);
    } else {
      ctx.volumetric.crystal(sx, sy, sz, w, len, w * .74, a, pitch, 0,
        ICE_WHITE, SAPPHIRE, (1 - p * p) * ctx.gain, 2.25);
    }
    const tail = 1 - clamp(p * (melt ? 1.48 : 1.66));
    if (tail > 0) {
      const rise = .56 + f - p * 2.55;
      ctx.streak(sx, sy, sz, dx, rise, dz, .32 + .26 * q, len * 2.12, hot ? FIRE : ICE,
        hot ? 0xff7b17 : melt ? 0x27e6ff : 0x88f6ff, .92 * tail, .31);
      ctx.streak(sx, sy, sz, dx, rise, dz, .135, len * 1.62, GLOW, hot ? 0xffdb64 : ICE_WHITE, .9 * tail, .34);
      if (melt && !hot) ctx.point(sx, sy, sz, .91, GLOW, 0x00dfff, .84 * tail);
    }
  }
}

function melt(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: e, kind, age, airY, flash, p, fade, pulse } = frame;
  const { x, z, yaw } = e;
  // Live heavy hits also submit a separate Shatter at radius 3. Let it carry the extra ice.
  const combined = kind === 'melt_shatter', paired = !combined && e.radius === 3;
  const radius = combined || paired ? 2.75 : 2.12;
  ctx.lights.offer(x, 1.52 + .67 * pulse, z, 0xffb32c, (29 * flash + 16 * fade * fade) * ctx.gain, 6.1, 49);
  ctx.point(x, airY + .36, z, 2.24, STAR, 0xfff4c4, .92 * flash);
  const front = radius * (.22 + .78 * pulse);
  ctx.ring(x, z, front, 0xff8d28, SHOCK_RING, .94 * (1 - p * p), yaw, p);
  if (age < .42) ctx.volumetric.fireball(x, airY + 1.36 * pulse, z, .51 + .77 * pulse, age / .42,
    2.05 * ctx.gain, 0xfff4bd, 0xff920e, 0xc43308, x + z);
  // Six hot breaks travel out of the ice, independent of the smooth wavefront.
  for (let i = 0; i < 6; i++) {
    const a = yaw + i * TAU / 6, dx = Math.sin(a), dz = Math.cos(a);
    const d = front * .81;
    ctx.streak(x + dx * d, .12, z + dz * d, dx, 0, dz, .17, front * .52, GLOW, AMBER, .86 * fade, .28);
    ctx.point(x + dx * d, .13, z + dz * d, .49, STAR, 0xffedbd, .8 * fade);
  }
  eject(ctx, frame, radius, ctx.mobile || paired ? 6 : combined ? 14 : 10, true);
  if (!ctx.firing) return;
  ctx.spray(e, radius, 14, FIRE, 0xff8a19, .53, 0x6b1e10, 6, airY);
  if (!paired) ctx.spray(e, radius, combined ? 18 : 10, ICE, AQUA, .5, ICE_WHITE, 6, airY);
}

function shatter(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: e, airY, flash, p, fade, pulse } = frame;
  const { x, z, yaw } = e, r = e.radius || 3;
  ctx.lights.offer(x, 1.34, z, 0xa7e4ff, (32 * flash + 10 * fade * fade) * ctx.gain, 6.3, 48);
  ctx.point(x, airY, z, 2.58, STAR, 0xffffff, .94 * flash);
  ctx.ring(x, z, r * (.2 + .8 * pulse), FROST, SHOCK_RING, .96 * (1 - p * p), yaw, p);
  eject(ctx, frame, r, ctx.mobile ? 8 : 13, false);
  if (!ctx.firing) return;
  ctx.spray(e, r, 22, ICE, 0x92eeff, .5, ICE_WHITE, 0, airY);
  ctx.spray(e, r * .84, 8, STAR, 0xcff8ff, .26, FROST, 0, airY);
}

function overload(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: e, kind, age, airY, flash, p, fade, pulse, r } = frame;
  const { x, z, yaw } = e, echo = kind === 'duo_aftershock';
  const strength = echo ? .72 : 1, gain = strength * ctx.gain;
  const charge = .5 + .5 * Math.cos(age * 42);
  const front = 1 - (1 - clamp(age / .32)) ** 3;
  ctx.lights.offer(x, 1.64, z, tint(0xff5712, 0xa039ff, clamp(age * 5) * (.68 + .32 * charge)),
    (34 * flash + (14 + 12 * charge) * fade * fade) * gain, 7.1, 51);
  const blast = r * (.18 + .82 * front);
  ctx.point(x, airY, z, 2.45, STAR, 0xfff0ad, .92 * flash);
  ctx.point(x, airY, z, 3.4 * strength, GLOW, 0xff7b16, .94 * (1 - front));
  ctx.ring(x, z, blast, 0xff611c, SHOCK_RING, strength * (1 - p * p), yaw, p);

  // The white ignition collapses as the individual jets break away and lift.
  const ignition = p * 2.3;
  if (ignition < 1) ctx.volumetric.fireball(x, airY + .52 * ignition, z, (.58 + .57 * front) * strength,
    ignition, 1.72 * gain, 0xfff9c7, 0xff9516, 0xff3308, x - z);
  const jets = ctx.mobile || echo ? 3 : 5;
  for (let i = 0; i < jets; i++) {
    const f = scatter(i + 53), q = (p - f * .08) / (.49 + .31 * f);
    if (q <= 0 || q >= 1) continue;
    const a = yaw + TAU * (i + .21 * f) / jets, travel = q * (2 - q);
    const d = r * (.12 + .45 * travel) * strength;
    const h = airY + (.66 + 1.76 * f) * q;
    const size = strength * (.26 + .58 * travel) * (1 - .59 * q * q);
    ctx.volumetric.fireball(x + Math.sin(a) * d, h, z + Math.cos(a) * d,
      size, q, 1.32 * gain, 0xfff493, 0xff6608, 0xfe2307, i * 3.7 + x + z,
      x, airY, z, .91 * gain * (1 - q));
  }

  // energy() reserves a packed floor wave before dispatch. Strengthen only our own front.
  if (age < .37 && ctx.gain > .8) {
    const waves = ctx.heatWaves;
    for (let i = waves.length - 4; i >= 0; i -= 4) {
      if (waves[i + 3] <= 0) continue;
      if (waves[i] === Math.fround(x) && waves[i + 1] === Math.fround(z)) {
        waves[i + 2] = r * .92 * front;
        waves[i + 3] = Math.max(waves[i + 3], .24 * strength * (1 - age / .37));
      }
      break;
    }
  }
  const whips = ctx.mobile || echo ? 3 : 5;
  for (let i = 0; i < whips; i++) {
    const q = scatter(i + 4), a = yaw + TAU * (i + q * .34) / whips + .28 * p;
    const dx = Math.sin(a), dz = Math.cos(a), d = r * (.31 + .69 * front);
    const sx = x + dx * .51, sy = airY + .34 + pulse * (1.13 + q), sz = z + dz * .51;
    const ex = x + dx * d, ey = .23 + .52 * q, ez = z + dz * d;
    const flicker = (.74 + .26 * Math.sin(age * 54 + i * 3.8)) * (1 - p * p) * strength;
    ctx.volumetric.boltTube(sx, sy, sz, ex, ey, ez, .071 + q * .033, 0xfffaff, VOLT,
      flicker * ctx.gain, 29 + i, .69);
    ctx.arc(sx, sy, sz, ex, ey, ez, 0xad6aff, .93 * flicker, .39, i + 18);
    ctx.point(ex, ey, ez, .62, STAR, 0xe3caff, .87 * flicker);
  }
  if (!echo) for (let i = 0; i < 8; i++) {
    const a = yaw + i * TAU / 8, dx = Math.cos(a), dz = Math.sin(a), d = blast * .91;
    for (let side = -1; side <= 1; side += 2) {
      ctx.streak(x + dx * d - dz * side * .14, .22, z + dz * d + dx * side * .14,
        dx + dz * side * .72, 0, dz - dx * side * .72, .16, .72, GLOW, 0xff6838, fade * .9);
    }
  }
  if (!ctx.firing) return;
  ctx.spray(e, r, echo ? 10 : 16, FIRE, 0xff681e, .47, 0xff3608, 8, airY);
  const sparks = Math.ceil((echo ? 14 : 30) * ctx.density);
  for (let i = 0; i < sparks; i++) {
    const f = scatter(ctx.nextSeed()), a = yaw + i * 2.39996;
    const speed = r * (1.65 + 2.83 * f);
    ctx.particles.spawnAt(x, airY, z, Math.cos(a) * speed, 2.3 + 7 * scatter(i + 7),
      Math.sin(a) * speed, 1.64, 19, 2.2, .38 + .46 * f, .26 + .15 * f, .055,
      0xfff9bf, 0xffa116, 0xff3f09, i % 4 ? GLOW : STAR, a, 3 - 6 * f, .97 * strength);
  }
}

function superconduct(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: e, age, airY, flash, p, fade, pulse, r } = frame;
  const { x, z, yaw } = e;
  const drop = clamp(age / .29), collapse = (1 - drop) ** 2;
  const top = .52 + 3.34 * (1 - drop * drop);
  ctx.lights.offer(x, 1.2 + collapse, z, tint(0x47eaff, 0x993bff, drop),
    (26 * flash + 17 * fade * fade) * ctx.gain, 6.6, 48);
  ctx.point(x, airY, z, 1.9, STAR, 0xe8fffc, .88 * flash);
  const front = r * (.32 + .68 * pulse);
  ctx.ring(x, z, front, 0x42fbe2, SHOCK_RING, .93 * (1 - p * p), yaw, p);
  ctx.ring(x, z, front * (.59 + .14 * drop), 0x8b43ff, SHOCK_RING, .92 * (1 - p * p), -yaw, p, .07);
  const n = ctx.mobile ? 6 : 8;
  for (let i = 0; i < n; i++) {
    const f = scatter(i + 8), a = yaw + TAU * (i + .47 * f) / n;
    const dx = Math.sin(a), dz = Math.cos(a), d = r * (.3 + .22 * f) * (.55 + .45 * pulse);
    const tx = x + dx * d, tz = z + dz * d, w = .16 + .18 * f;
    const height = (.96 + 1.47 * scatter(i + 15)) * (.22 + .78 * pulse) * (1 - p * p);
    ctx.volumetric.crystal(tx, .04, tz, w, height, w * .82, a, .3 + f * .52, 0,
      0xb8fffc, SAPPHIRE, .96 * (1 - p * p) * ctx.gain, 2.15);
    if (p >= .77 || (i & 1)) continue;
    const sx = x + dx * (d * .68 + collapse), sz = z + dz * (d * .68 + collapse);
    const sy = top + f * .68, ey = .15 + (1 - clamp(age * 12)) * (sy - .52);
    const alpha = (1 - p / .77) * (.82 + .18 * Math.cos(i * 3 + age * 57));
    ctx.volumetric.boltTube(sx, sy, sz, tx, ey, tz, .099, 0xf6edff, 0x8536ff,
      alpha * ctx.gain, i + 18, .48);
    ctx.arc(sx, sy, sz, tx, ey, tz, 0xb36aff, alpha, .42, i + 38);
    ctx.streak(tx, ey, tz, 0, -1, 0, .32, 1.13, ICE, 0xcdbaff, .83 * alpha, .41);
  }
  if (ctx.firing) ctx.spray(e, r * .8, 16, ICE, 0x63e3db, .4, VIOLET, 0, airY);
}

function chargedContact(ctx: SkillVfxContext, x: number, y: number, z: number, p: number, source: boolean) {
  const fade = 1 - p, pulse = .5 + .5 * Math.cos(p * TAU * 2.25);
  const r = source ? 1.02 : .8;
  ctx.lights.offer(x, y + .46, z, tint(AQUA, 0x9350ff, pulse), (5 + 16 * pulse) * fade * ctx.gain,
    4.8, source ? 46 : 44);
  ctx.point(x, y, z, r * (1.05 + .58 * pulse), STAR, ICE_WHITE, .92 * fade);
  if (ctx.firing) ctx.electricSparks(x, y, z, source ? VIOLET : AQUA, source ? 8 : 6);
  ctx.ring(x, z, r * (1 - .74 * fade ** 3), AQUA, SHOCK_RING, .84 * (1 - p * p), 0, p);
  ctx.point(x, y, z, r * 1.95, GLOW, source ? 0x764eff : AQUA, .68 * fade);
}

function skyStrike(ctx: SkillVfxContext, e: RenderVfxEvent, ex: number, ez: number, p: number, i: number) {
  const strike = (1 - clamp(p * 1.42)) * (.8 + .2 * Math.cos(39 * p + i));
  if (strike <= 0) return;
  const a = TAU * i / 3 + .58;
  const sx = e.x + Math.sin(a) * 2.58, sz = e.z + Math.cos(a) * 2.58;
  ctx.volumetric.boltTube(sx, 9.6, sz, ex, .64, ez, .124, ICE_WHITE, VOLT,
    strike * ctx.gain, i + 71, 1.06);
  ctx.arc(sx, 9.6, sz, ex, .64, ez, 0x7ecaff, strike, .4, i + 42);
}

function electricLink(ctx: SkillVfxContext, e: RenderVfxEvent, ex: number, ez: number,
  p: number, i: number, plasma: boolean) {
  const { x, z } = e, y = Math.max(.85, e.y), fade = 1 - p;
  if (plasma) {
    skyStrike(ctx, e, ex, ez, p, i);
    if ((ex - x) ** 2 + (ez - z) ** 2 >= .0001) ctx.arc(x, y, z, ex, .64, ez, 0x50d4ff, fade, .43, i + 13);
    ctx.point(ex, .64, ez, 1.32, STAR, 0xc4edff, .88 * fade);
    if (ctx.firing) ctx.electricSparks(ex, .64, ez, VIOLET, 7);
    return;
  }
  const alpha = (1 - p ** 3) * (.88 + .12 * Math.cos(p * 19 + i));
  const edge = tint(0x6a32ff, 0x08deff, .5 - .5 * Math.cos(p * TAU * 2.25));
  ctx.volumetric.boltTube(x, y, z, ex, .85, ez, .16, ICE_WHITE, edge, alpha * ctx.gain, i + 17, .48);
  ctx.arc(x, y, z, ex, .85, ez, 0x7154ff, .98 * alpha, .68, i + 4);
  chargedContact(ctx, ex, .85, ez, p, false);
}

// Live charge pulses carry one frozen endpoint per victim, including a self event.
// Grouped cues and plasma fan-outs carry UIDs. Never retarget a missing victim.
function lightning(ctx: SkillVfxContext, e: RenderVfxEvent, world: WorldSnapshot, p: number, plasma: boolean) {
  const { x, z, endX, endZ, targetUids: ids } = e;
  const endpoint = endX != null && endZ != null;
  const single = endpoint && !plasma && (!ids || ids.length <= 1);
  const self = endpoint && (endX - x) ** 2 + (endZ - z) ** 2 < .0001;
  if (!plasma && (!single || self || !ids?.length)) chargedContact(ctx, x, Math.max(.85, e.y), z, p, true);
  if (single) {
    if (!self) electricLink(ctx, e, endX, endZ, p, 0, false);
    return;
  }
  let count = 0;
  if (ids?.length) {
    const limit = plasma ? 3 : 4;
    for (let i = 0; i < ids.length && count < limit; i++) {
      const id = ids[i];
      if (ids.indexOf(id) !== i) continue;
      for (let j = 0; j < world.entities.length; j++) {
        const target = world.entities[j];
        if (target.uid !== id) continue;
        if (plasma || (target.x - x) ** 2 + (target.z - z) ** 2 >= .0001)
          electricLink(ctx, e, target.x, target.z, p, count++, plasma);
        break;
      }
    }
  } else if (plasma && endpoint && !self) {
    electricLink(ctx, e, endX, endZ, p, count++, true);
  }
  // Complete the trident at the epicentre without inventing more target splashes.
  if (plasma) for (let i = count; i < 3; i++) skyStrike(ctx, e, x, z, p, i);
}

function converge(ctx: SkillVfxContext, e: RenderVfxEvent, kind: string, age: number, r: number) {
  const { x, z, yaw } = e;
  const prism = kind === 'cataclysm_prism_annihilation';
  const thermal = kind === 'cataclysm_thermal_nova', plasma = kind === 'cataclysm_plasma_storm';
  const q = age / .14, pull = q * q, d = r * .86 * (1 - pull);
  ctx.lights.offer(x, 1.92, z, prism ? 0xffb754 : thermal ? AMBER : plasma ? VIOLET : FROST,
    (5 + (prism ? 34 : 21) * pull) * ctx.gain, 6 + q * 2, 81);
  ctx.point(x, .84 + 1.57 * q, z, .82 + 2.26 * pull, STAR, 0xfff9da, .34 + .58 * q);
  for (let i = 0; i < 3; i++) {
    const a = yaw + TAU * i / 3 + q * .88;
    const dx = Math.sin(a), dz = Math.cos(a), sx = x + dx * d, sz = z + dz * d;
    const color = i === 0 ? (kind === 'cataclysm_absolute_zero' ? FROST : AMBER)
      : i === 1 ? (thermal || prism ? FROST : AQUA) : thermal ? AQUA : VIOLET;
    const y = .42 + 2.02 * pull;
    ctx.ring(sx, sz, .87 - .41 * pull, color, SHOCK_RING, .93, a, q);
    ctx.streak(sx, y, sz, -dx, .68, -dz, .54, .86 + 1.6 * q, GLOW, color, .9, .44);
    ctx.point(sx, y, sz, 1.03, STAR, color, .91);
    if (prism) {
      ctx.volumetric.crystal(sx, y, sz, .18, 1.32, .16, a + Math.PI, .76, 0,
        ICE_WHITE, color, .94 * ctx.gain, 2.36);
      ctx.arc(sx, y, sz, x, 2.55, z, color, .45 + .41 * q, .26, i + 3);
    }
  }
}

function prismBurst(ctx: SkillVfxContext, e: RenderVfxEvent, r: number, spread: number, p: number) {
  const { x, z, yaw } = e;
  const fade = 1 - p, burn = 1 - p * p, kick = (1 - clamp(p * 4.5)) ** 2;
  const width = .62 + .38 * burn + .24 * kick;
  ctx.lights.offer(x, 2.26, z, tint(0xffca54, 0xbb51ff, clamp(p * 2.15)),
    (68 * kick + 36 * fade * fade) * ctx.gain, 10.6, 86);
  ctx.ring(x, z, spread, GOLD, SHOCK_RING, .95 * burn, yaw, p);
  ctx.ring(x, z, spread * (.55 + .18 * p), 0xb44aff, SHOCK_RING, .84 * burn, -yaw, p, .075);

  // Keep the white axis narrow. Offset the spectral shafts so additive blending
  // leaves coloured edges on either side of the core, even at peak intensity.
  ctx.beam(x, z, 18, 1.66 * width, 0xffa006, .48 * burn, 4, .34);
  ctx.beam(x - .83 * width, z, 16.5, 1.06 * width, 0xff0092, .52 * burn, 2, -.51);
  ctx.beam(x + .83 * width, z, 17.5, .98 * width, 0x00daff, .52 * burn, 2, .54);
  ctx.beam(x, z, 19, .42 * width, 0xffffff, .92 * burn, 5);
  ctx.volumetric.crystal(x, .05, z, .34 * width, 8.1, .34 * width, yaw + p * 4, 0, 0,
    0xfff9de, 0xb746ff, .8 * fade * ctx.gain, 2.7);
  ctx.helix(x, z, 1.66 * width, 10.5, MAGENTA, 0xff35aa, 2, 1.52, .95 * burn * ctx.gain);
  ctx.helix(x, z, 1.43 * width, 9.7, AQUA, 0x27eeff, 2, -1.12, .92 * burn * ctx.gain);
  ctx.point(x, 2.3, z, 3.7, STAR, 0xfffbed, .92 * kick);

  const count = ctx.mobile ? 6 : 9;
  for (let i = 0; i < count; i++) {
    const f = scatter(i + 37), q = scatter(i + 18);
    const release = .21 + .17 * q, fly = clamp((p - release) / (1 - release));
    const orbit = Math.min(p, release) * 7.8 + fly * .59;
    const a = yaw + TAU * i / count + orbit, dx = Math.sin(a), dz = Math.cos(a);
    const d = .92 + .56 * q + (r - 1.14) * fly * (2 - fly);
    const sx = x + d * dx, sz = z + d * dz;
    const sy = .13 + (.61 + 1.4 * f + orbit * .55) * (1 - fly * fly) + fly * (1 - fly) * 2;
    const color = i % 3 === 0 ? MAGENTA : i % 3 === 1 ? 0xffb300 : AQUA;
    const w = (.15 + .104 * q) * (1 - .52 * fly);
    ctx.volumetric.crystal(sx, sy, sz, w, (.84 + .82 * f) * (1 - .58 * fly), w * .73,
      a, .23 + 1.16 * fly, 0, 0xfffff4, color, burn * ctx.gain, 2.42);
    ctx.streak(sx, sy, sz, dz * (1 - fly) + dx * fly, .48 - 1.72 * fly, dx * (fly - 1) + dz * fly,
      .37, 1.12 + fly, GLOW, color, .86 * burn, .45);
    // At release a sliver shears tangentially off the moving facet and falls away.
    if (fly > 0 && fly < .62 && (!ctx.mobile || i % 2 === 0)) {
      const chip = fly / .62, slip = (i % 2 ? -1 : 1) * chip * (1.04 + q);
      ctx.volumetric.crystal(sx + dz * slip, sy + .39 - 1.36 * chip * chip, sz - dx * slip,
        .092, .61 * (1 - chip), .067, a + slip, .67 + .81 * chip, 0,
        ICE_WHITE, color, (1 - chip) * ctx.gain, 2.24);
      if (chip < .32) ctx.point(sx, sy + .39, sz, .76, STAR, ICE_WHITE, .85 * (1 - chip / .32));
    }
  }
  if (!ctx.firing) return;
  ctx.spray(e, r, 22, ICE, 0xc96dff, .52, GOLD);
  ctx.spray(e, r, 8, STAR, 0xffffff, .72, GOLD);
}

function absoluteZero(ctx: SkillVfxContext, e: RenderVfxEvent, r: number, elapsed: number, p: number) {
  const { x, z, yaw } = e;
  const fade = 1 - p, snap = 1 - clamp(elapsed / .41);
  ctx.lights.offer(x, 1.82, z, 0x68caff, (54 * snap * snap + 12 * fade ** 3) * ctx.gain,
    9.5, snap > 0 ? 83 : 40);
  if (snap > 0) ctx.ring(x, z, r * (1 - .84 * snap ** 3), FROST, SHOCK_RING, .96 * snap, yaw, 1 - snap);
  ctx.ring(x, z, r, 0x76e2ff, GRID, Math.min(.55, fade * 4.5));
  const n = ctx.mobile ? 6 : 12;
  for (let i = 0; i < n; i++) {
    const f = scatter(i + 5), a = yaw + TAU * (i + .23 * f) / n;
    const dx = Math.sin(a), dz = Math.cos(a), d = r * (.66 + scatter(i + 12) * .123);
    const rise = 1 - (1 - clamp((elapsed - .105 * f) / .19)) ** 3;
    const intact = clamp((fade - .11 * f) * 4.8);
    if (rise <= 0 || intact <= 0) continue;
    const w = (.32 + .24 * f) * rise, h = (2 + 1.69 * f) * rise * intact;
    const pitch = .22 + .14 * f + .33 * Math.max(0, dz);
    ctx.volumetric.crystal(x + dx * d, .035, z + dz * d, w, h, w * .87, a, pitch, 0,
      ICE_WHITE, SAPPHIRE, .94 * intact * ctx.gain, 1.91);
  }
  if (!ctx.firing) return;
  const count = Math.ceil(48 * ctx.density), mistCount = Math.ceil(28 * ctx.density);
  for (let i = 0; i < count; i++) {
    const mist = i < mistCount;
    const a = i * 2.39996, d = r * Math.sqrt((i + .5) / count);
    ctx.particles.spawnAt(x + Math.cos(a) * d, .14, z + Math.sin(a) * d, 0, .34 + scatter(i) * .75, 0, 1.44, -.26,
      .72, 1.05 + scatter(i) * 1.15, mist ? .88 : .3, mist ? 1.72 : .035, 0xebfcff,
      mist ? 0x58b2cb : 0x76e2ff, 0x103052, mist ? SMOKE : ICE, a, .42, mist ? .26 : .76);
  }
}

function renderCataclysm(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, world: WorldSnapshot) {
  const { event: e, kind, age, life } = frame;
  const { x, z } = e;
  const r = e.radius || (kind === 'cataclysm_prism_annihilation' ? 3.2 : 4.5);
  if (age < .14) return converge(ctx, e, kind, age, r);
  const elapsed = age - .14, p = clamp(elapsed / Math.max(.01, life - .14)), fade = 1 - p;
  const spread = r * (1 - .84 * (1 - clamp(elapsed / .36)) ** 3);
  ctx.point(x, .72, z, 1.63, STAR, GOLD, fade * .82);
  switch (kind) {
    case 'cataclysm_thermal_nova':
      ctx.lights.offer(x, 2.06, z, 0xff8025, (54 * (1 - clamp(p * 4)) ** 2 + 26 * fade * fade) * ctx.gain, 9.8, 84);
      if (p * 1.36 < 1) ctx.volumetric.fireball(x, 1.1 + 1.26 * p, z, .66 + .38 * spread, p * 1.36,
        2.15 * ctx.gain, 0xfff6ce, 0xff7916, 0xa91d0a, x - z);
      ctx.ring(x, z, spread, 0xff892a, SHOCK_RING, .94 * fade, e.yaw, p);
      ctx.ring(x, z, spread * .85, GOLD, PETALS, .57 * fade, e.yaw);
      if (ctx.firing) {
        ctx.spray(e, r, 24, ICE, 0xffe1b8, .5, 0xff863d, 6);
        ctx.spray(e, r, 24, FIRE, 0xff863d, .42, GOLD);
        ctx.spray(e, r, 12, STAR, 0xffdab4, .35, AMBER);
      }
      break;
    case 'cataclysm_plasma_storm':
      ctx.lights.offer(x, 2.12, z, 0x975bff, (48 + 23 * Math.cos(p * 39)) * fade * fade * ctx.gain, 9.6, 84);
      ctx.volumetric.accretionRing(x, .28, z, spread * .5, spread, .11, .06, e.yaw,
        0xa4f7ff, 0x842aff, .85 * fade * ctx.gain, -5.1, 1);
      ctx.ring(x, z, spread, 0x9b78ff, SHOCK_RING, .94 * fade, e.yaw, p);
      lightning(ctx, e, world, p, true);
      if (ctx.firing) {
        ctx.spray(e, r, 26, STAR, 0x9b78ff, .42, 0x50d4ff);
        ctx.spray(e, r * .7, 12, GLOW, AQUA, .34, VOLT);
      }
      break;
    case 'cataclysm_absolute_zero': return absoluteZero(ctx, e, r, elapsed, p);
    case 'cataclysm_prism_annihilation': return prismBurst(ctx, e, r, spread, p);
  }
}

export function renderReactionEffect(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, world: WorldSnapshot) {
  const { event: e, kind, airY, flash, p, fade, r } = frame;
  const { x, z, yaw } = e;
  if (kind.startsWith('cataclysm_')) return renderCataclysm(ctx, frame, world);
  switch (kind) {
    case 'electro_charged': return lightning(ctx, e, world, p, false);
    case 'vaporize': return vaporize(ctx, frame);
    case 'melt':
    case 'melt_shatter': return melt(ctx, frame);
    case 'freeze':
      ctx.lights.offer(x, 1.16, z, FROST, (16 * flash + 6 * fade * fade) * ctx.gain, 4.7, 45);
      ctx.point(x, airY, z, .76, ICE, 0xffffff, .82 * flash);
      ctx.ring(x, z, r * 1.12, FROST, SHOCK_RING, .86 * fade, yaw, p);
      if (ctx.firing) ctx.spray(e, r * .75, 12, ICE, 0x87e7ff, .34, 0xebfcff, 6, airY);
      break;
    case 'shatter': return shatter(ctx, frame);
    case 'overload':
    case 'duo_aftershock': return overload(ctx, frame);
    case 'superconduct': return superconduct(ctx, frame);
  }
}
