import { SHOCK_RING } from '../../VfxProfiles';
import type { WorldSnapshot } from '../../../types/game';
import {
  ARC, CYAN, GLOW, STAR, TAU, scatter,
  type EffectFrame, type SkillVfxContext,
} from '../types';

const VIOLET = 0xb48eff, DEEP = 0x6024ff, WHITE = 0xffffff;
const HIT_Y = .85;

function discharge(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, x: number, y: number, z: number,
  seed: number, boltColor: number, current: number) {
  const { ex, ez, flash } = frame;
  const dx = ex - x, dz = ez - z;
  const distance = Math.sqrt(dx * dx + dz * dz);
  const ux = distance > .001 ? dx / distance : 1, uz = distance > .001 ? dz / distance : 0;
  const snap = Math.floor(ctx.t * 12);
  const phase = seed + snap * 7.13;
  const polarity = scatter(phase) < .5 ? -1 : 1;
  const legs = !ctx.mobile && (ex - frame.event.x) ** 2 + (ez - frame.event.z) ** 2 > 25 ? 4 : 3;
  const bend = Math.min(.65, distance * .14);
  const jag = Math.min(.35 + scatter(phase + 1) * .08, distance * .18);
  const power = current * ctx.gain;
  const cyan = (snap + Math.floor(seed)) % 2 === 0;
  const violet = boltColor === VIOLET ? 0x8741ff : boltColor;

  // Only the complete connection spends a ribbon slot. It survives tube pool saturation.
  ctx.arc(x, y, z, ex, HIT_Y, ez, boltColor, current, .73, seed);
  ctx.lights.offer(x, y, z, cyan ? CYAN : violet, (7 + 14 * flash) * power, 5.2, 44);
  ctx.lights.offer(ex, HIT_Y, ez, cyan ? violet : CYAN, (9 + 19 * flash) * power, 5.8, 47);
  ctx.lights.offer(x + dx * .5, (y + HIT_Y) * .5, z + dz * .5,
    cyan ? DEEP : CYAN, (6 + 12 * flash) * power, 4.1, 43);

  // A secondary, thinner return stroke forks away from the continuous main ribbon.
  let ax = x, ay = y, az = z;
  for (let i = 1; i <= legs; i++) {
    const end = i === legs;
    const key = phase + i * 13.71;
    const side = i % 2 ? polarity : -polarity;
    const u = end ? 1 : (i + .42 * (scatter(key) - .5)) / legs;
    const offset = end ? 0 : side * bend * (.55 + .45 * scatter(key + 1));
    const bx = end ? ex : x + dx * u - uz * offset;
    const by = end ? HIT_Y : y + (HIT_Y - y) * u + bend * (scatter(key + 2) * 1.6 - .64);
    const bz = end ? ez : z + dz * u + ux * offset;
    const tint = side > 0 ? CYAN : boltColor;
    ctx.volumetric.boltTube(ax, ay, az, bx, by, bz, .078, 0xcdfbff, violet, .73 * power, key, jag);

    if (!end) {
      // The return stroke tapers to zero at the joint. Pin the fork precisely to that hot spot.
      ctx.point(bx, by, bz, .30, GLOW, tint, .82 * current);
      const reach = Math.min(1, distance * .45) * (.53 + .89 * scatter(key + 3));
      const along = reach * (1.24 * scatter(key + 4) - .34);
      const tipY = side > 0 ? by + .26 + reach * .49 : .055;
      ctx.volumetric.boltTube(bx, by, bz, bx + ux * along - uz * side * reach, tipY,
        bz + uz * along + ux * side * reach, .043, tint, DEEP, .84 * power, key + 3, .21);
    } else {
      // A return stroke crosses above the last leg, then hooks back to earth beside the target.
      const wx = ax + (ex - ax) * .58 - uz * side * .38;
      const wz = az + (ez - az) * .58 + ux * side * .38;
      const wy = Math.max(ay, HIT_Y) + .32;
      ctx.volumetric.boltTube(ax, ay, az, wx, wy, wz, .021, CYAN, DEEP, .68 * power, key + 5, .21);
      ctx.volumetric.boltTube(wx, wy, wz, ex + uz * side * .38, .045, ez - ux * side * .38,
        .017, VIOLET, DEEP, .76 * power, key + 6, .23);
    }
    ax = bx; ay = by; az = bz;
  }
}

function impact(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, x: number, y: number, z: number,
  seed: number, boltColor: number, current: number, scale: number) {
  const { flash, fade, pulse, p, age } = frame;
  const hit = scale === 1;
  // A relay is both an arrival and a departure. Let its smaller launch flash die first.
  const envelope = hit ? fade : flash;
  if (envelope <= 0) return;
  ctx.point(x, y, z, (1.42 + .36 * flash) * scale, GLOW, boltColor, (.63 * current + .28 * flash) * scale);
  ctx.point(x, y, z, (1 + .24 * flash) * scale, STAR, WHITE, (.42 * current + .72 * flash) * scale);
  if (hit && ctx.ringsLeft > 0) {
    ctx.ring(x, z, .44 + .96 * pulse, boltColor, SHOCK_RING, .93 * (1 - p * p), seed, p);
  }

  // The initial pin flash breaks into outward streaks as the shock front expands.
  const impulse = Math.min(1, age * 55) * Math.max(0, 1 - age / .16);
  if (impulse <= 0) return;
  const count = hit ? (ctx.mobile ? 5 : 7) : 3;
  for (let i = 0; i < count; i++) {
    const q = scatter(seed + i);
    const angle = seed + (i + q * .45) * TAU / count;
    const dx = Math.cos(angle), dz = Math.sin(angle);
    const d = (.08 + pulse * .49) * scale;
    const lift = scatter(seed - i - 1) * 1.36 - .48;
    ctx.point(x + dx * d, y + lift * d, z + dz * d, (.23 + .27 * q) * scale,
      STAR, i % 2 ? CYAN : WHITE, impulse);
    ctx.streak(x + dx * d, y + lift * d, z + dz * d, dx, lift, dz,
      (.18 + .08 * q) * scale, (.72 + q * .94) * scale, ARC, i % 2 ? CYAN : boltColor, .91 * impulse, -.37);
  }
}

function ionize(ctx: SkillVfxContext, x: number, z: number, seed: number) {
  const sparks = ctx.mobile ? 14 : 18;
  for (let i = 0; i < sparks; i++) {
    const q = scatter(seed + i), a = seed + i * 2.399963;
    const speed = 2.2 + q * 5.4;
    ctx.particles.spawnAt(x, HIT_Y, z, Math.cos(a) * speed, .45 + 3.5 * scatter(seed - i), Math.sin(a) * speed,
      2.5, 19, 1.7, .49 + q * .40, .19 + .09 * q, .08,
      WHITE, CYAN, DEEP, i % 3 ? GLOW : STAR, a, 11 - q * 22, .94);
  }
  // Tangential lift and curl leave a column of ions after the conductive path collapses.
  const motes = ctx.mobile ? 4 : 7;
  for (let i = 0; i < motes; i++) {
    const a = seed + i * TAU / motes, q = scatter(seed + i + 23);
    const dx = Math.cos(a), dz = Math.sin(a), d = .19 + q * .47;
    ctx.particles.spawnAt(x + dx * d, .09 + q * .38, z + dz * d, -dz * .86, 1.2 + q, dx * .86,
      1.5, -.54, 4.2, .62 + .33 * q, .22, .08, WHITE, VIOLET, DEEP, STAR, a, 7, .88);
  }
  ctx.particles.spawnAt(x, .42, z, 0, 0, 0, 0, 0, 0, .9, 1.82, 1.14, CYAN, DEEP, 0x29135c, GLOW, seed, 0, .54);
}

export function renderChainLightningEffect(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, world: WorldSnapshot) {
  const { event: e, tex, color, flash, ex, ez, p } = frame;
  const start = ctx.electricOrigin(e, world);
  const boltColor = tex === ARC ? VIOLET : color;
  // Hash the immutable endpoints, not the moving staff or the shared particle sequence.
  const seed = .5 + 211 * scatter(e.x * 3.71 + e.z * 5.17 + ex * 7.13 + ez * 11.79);
  if (ctx.reduced) {
    ctx.arc(start.x, start.y, start.z, ex, HIT_Y, ez, boltColor, .88, .67, seed);
    return;
  }

  const strobe = .5 + .5 * Math.sin(ctx.t * 139 + seed);
  const decay = Math.max(0, (p - .48) / .52);
  const current = (1 - decay * decay * (3 - 2 * decay)) * (.82 + .18 * Math.max(flash, strobe));
  discharge(ctx, frame, start.x, start.y, start.z, seed, boltColor, current);
  impact(ctx, frame, ex, HIT_Y, ez, seed, boltColor, current, 1);
  impact(ctx, frame, start.x, start.y, start.z, seed + 2.3, boltColor, current, .55);
  if (ctx.firing) ionize(ctx, ex, ez, seed);
}
