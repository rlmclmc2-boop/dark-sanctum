import type { WorldSnapshot } from '../../../types/game';
import { BLAST, HEX, ICE, SIGIL, STAR, TAU, orbitParameters, scatter,
  type EffectFrame, type SkillVfxContext } from '../types';

const deepAzure = 0x2278f6, iceWhite = 0xbaf4ff, starGold = 0xffefbd;
// The shared vertex shader reserves exactly 4 for a directional warning and flattens
// its zero-length quad. Stay inside the sigil fragment band (< 4.5) on a full disk.
const floorSigil = SIGIL + .25;

type OrbitScratch = Parameters<typeof orbitParameters>[3];
type OrbitContext = SkillVfxContext & { readonly world?: WorldSnapshot };

// One slot per burst, with up to five blades. Keep only IDs between snapshots.
const contacts = Array.from({ length: 256 }, () => ({
  owner: undefined as OrbitScratch | undefined, field: undefined as string | undefined,
  tick: -1, targets: new Array<string | undefined>(5),
}));

function cleave(ctx: SkillVfxContext, entities: WorldSnapshot['entities'],
  targets: (string | undefined)[], i: number, bx: number, bz: number, tx: number, tz: number) {
  let nearest, distanceSq = 1;
  for (let j = 0; j < entities.length; j++) {
    const enemy = entities[j];
    if (enemy.faction !== 'enemy' || enemy.animState === 'death' || enemy.hpRatio <= 0) continue;
    const dx = enemy.x - bx, dz = enemy.z - bz;
    const d = dx * dx + dz * dz;
    if (d <= distanceSq) { nearest = enemy; distanceSq = d; }
  }
  const previous = targets[i];
  targets[i] = nearest?.uid;
  if (!nearest || nearest.uid === previous) return;

  // Strike the near face of the target, keeping the cut parallel to the blade.
  const x = bx + (nearest.x - bx) * .48, z = bz + (nearest.z - bz) * .48;
  ctx.point(x, .92, z, .86, STAR, 0xffffff, .92);
  ctx.streak(x, .92, z, tx, 0, tz, .17, 1.32, ICE, iceWhite, .92, -.12);
  const sparks = ctx.mobile ? 5 : 8;
  for (let j = 0; j < sparks; j++) {
    const seed = ctx.nextSeed(), q = scatter(seed);
    const forward = 4.8 + q * 4.2, side = (j / (sparks - 1) - .5) * 7.6;
    ctx.particles.spawnAt(x, .92, z, tx * forward + tz * side, .6 + scatter(seed + 9) * 3.6,
      tz * forward - tx * side, 3.4, 9, .35, .12 + q * .11, .23 + .14 * q, .045,
      0xffffff, j === 0 ? starGold : iceWhite, deepAzure, j % 3 ? ICE : STAR, q * TAU, side * 3, 1);
  }
}

function drawPulse(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, orbit: OrbitScratch) {
  const { event: { x, z }, age } = frame;
  const { radius } = orbit;
  const fade = 1 - age * 4;
  const wave = radius * (1 - .84 * fade * fade);
  // The BLAST shader places its crest at 86% of the submitted radius.
  ctx.ring(x, z, wave / .86, 0x70bdff, BLAST, .63 * fade);
  for (let j = 0; j < 6; j++) {
    const a = j * TAU / 6 + Math.PI / 6;
    ctx.point(x + Math.cos(a) * wave, .12, z + Math.sin(a) * wave, .34, STAR, starGold, .86 * fade);
  }
}

export function renderOrbitBladesEffect(ctx: OrbitContext, frame: Readonly<EffectFrame>,
  track: number, scratch: OrbitScratch, world = ctx.world) {
  const { event: e, age, persistent, core } = frame;
  const { x, z } = e;
  // Live snapshots carry the phase. Only legacy projections need the fallback clock.
  const fallbackTime = e.yaw || (e.label?.length === 1 && e.label >= '2' && e.label <= '5')
    ? 0 : ctx.lastTime;
  const { count, radius, phase, blade } = orbitParameters(e, fallbackTime, persistent ? 0 : age, scratch);
  const color = frame.element === 'ice' ? 0x54baff : frame.color;
  const spacing = TAU / count;
  const rear = blade * .94, tip = blade * 1.86;
  const maxSweep = Math.min(1.78, spacing * .85);
  const step = Math.min(maxSweep, age * TAU * 1.4) / 7;
  const trailLength = Math.sqrt(radius * radius + rear * rear) * maxSweep;
  const contact = world && !ctx.reduced && ctx.frameDt > 0 && ctx.density > 0 ? contacts[track] : undefined;
  if (contact && world) {
    if (contact.owner !== scratch || contact.field !== e.fieldId || world.tick < contact.tick || ctx.firing) {
      contact.targets.fill(undefined);
      contact.owner = scratch;
      contact.field = e.fieldId;
    }
    contact.tick = world.tick;
  }

  if (!ctx.reduced) {
    ctx.volumetric.accretionRing(x, .16, z, radius - blade * .12, radius + blade * .28,
      0, 0, -ctx.t * .42, 0x388aff, 0x24207d, .19 * ctx.gain, 1.12, 1);
    ctx.ring(x, z, radius, 0x3879dd, floorSigil, .40, ctx.t * .26);
    ctx.ring(x, z, radius * .74, 0x849cff, HEX, .34, -ctx.t * .39);

    if (age < .25) drawPulse(ctx, frame, scratch);
  }

  for (let i = 0; i < count; i++) {
    const a = phase + i * spacing;
    const rx = Math.cos(a), rz = Math.sin(a), tx = -rz, tz = rx;
    const bx = x + rx * radius, bz = z + rz * radius;
    const hx = bx - tx * rear, hz = bz - tz * rear;

    // The crystal grows from its base along +Y. YXZ maps it to the tangent with zero roll.
    ctx.volumetric.crystal(hx, .88, hz, blade * .29, rear + tip, blade * .14,
      -a, Math.PI / 2, 0, core, frame.element === 'ice' ? 0x299ef4 : color, .99 * ctx.gain, 1.6);
    // Short quillons sweep back from the heel toward the pommel.
    const gx = hx + tx * blade * .56, gz = hz + tz * blade * .56;
    for (let side = -1; side <= 1; side += 2) {
      const offset = side * blade * .12;
      ctx.volumetric.crystal(gx + rx * offset, .88, gz + rz * offset, blade * .105, blade * .68, blade * .08,
        -a + side * 2.28, Math.PI / 2, 0, iceWhite, color, .94 * ctx.gain, 1.35);
    }
    ctx.volumetric.gem(hx, .88, hz, blade * .66, -a, 0x7464ed, starGold, .98 * ctx.gain, 2);
    ctx.streak(bx, .88, bz, tx, 0, tz, blade * .16, blade * 2.5, ICE, 0xf4fdff, .92, -.24);
    if (ctx.reduced) continue;

    const gleam = .5 + .5 * Math.cos(a + ctx.t * 5);
    ctx.point(bx + tx * tip, .88, bz + tz * tip, blade * (.56 + .24 * gleam), STAR, core, .9);
    ctx.lights.offer(bx, .95, bz, color, 5.4 * ctx.gain, 2.8, 28);

    // Sample the pommel arc in orbit space. Only the head submits a draw, and the
    // eight points cover the same sweep at any frame rate, including after a blink.
    const key = track * 5 + i;
    for (let k = 7; k > 0 && step > 0; k--) {
      const back = a - k * step;
      const u = Math.cos(back), v = Math.sin(back);
      const px = x + u * radius + v * rear, pz = z + v * radius - u * rear;
      ctx.trails.add(key, px, .88, pz, 0, deepAzure, iceWhite, false);
      if (k === 5) ctx.point(px, .89, pz, blade * .46, STAR, iceWhite, .28 + .48 * gleam);
    }
    ctx.trails.add(key, hx, .88, hz, blade * .71, deepAzure, iceWhite,
      true, undefined, undefined, 8, trailLength);

    if (!ctx.frameDt || !ctx.density) continue;
    if (contact && world) cleave(ctx, world.entities, contact.targets, i, bx, bz, tx, tz);
    const motes = Math.floor(ctx.frameDt * ctx.density * (96 / count) + scatter(ctx.nextSeed()));
    for (let j = 0; j < motes; j++) {
      const seed = ctx.nextSeed(), q = scatter(seed), side = scatter(seed + 17) * 2 - 1;
      const tint = scatter(seed + 31), gold = tint < .18;
      const spread = blade * (.28 * Math.sign(side) + side * .62), speed = .24 + q * .62;
      ctx.particles.spawnAt(hx + rx * spread, .88 + side * .09, hz + rz * spread,
        -tx * speed + rx * side * .48, .18 + q * .54, -tz * speed + rz * side * .48,
        1.35, .3 + scatter(seed + 41) * .5, .6, .42 + q * .33, blade * (.4 + q * .27), blade * .17,
        0xffffff, gold ? starGold : 0xd8faff, gold ? 0xf2ae53 : 0x419aff,
        tint < .47 ? STAR : ICE, q * TAU, side * 9, 1);
    }
  }
}
