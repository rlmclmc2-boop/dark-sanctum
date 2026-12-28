import type { RenderVfxEvent } from '../../../types/game';
import {
  GLOW, SMOKE, STAR, TAU, clamp, fract, scatter, palette, RAIN_EDGE, WINTER_EDGE, type SkillVfxContext,
} from '../types';

export function renderRainWeather(ctx: SkillVfxContext, e: RenderVfxEvent, slot: number, pulse?: number) {
  const { x, z } = e, pool = e.kind === 'duo_permafrost';
  const r = e.radius || (pool ? 3 : 4.5);
  const element = e.element ?? 'water';
  const colors = palette[element], primary = colors[0], core = colors[1];
  const { rain, reduced, mobile, exit, frameDt } = ctx;
  const tail = reduced || pulse === undefined || pulse > ctx.worldTick ? 0 : clamp(1 - (ctx.worldTick - pulse) / 10);
  if (pool) {
    ctx.ring(x, z, r, 0xa1e6ef, WINTER_EDGE, .65 + .16 * tail);
    return;
  }
  const squall = tail * tail * (3 - 2 * tail);
  ctx.ring(x, z, r, primary, RAIN_EDGE, .20 + .035 * squall);
  if (squall > 0) {
    ctx.volumetric.accretionRing(x, .055, z, 0, r * (.56 + .12 * (1 - tail)), 0, 0, 0,
      element === 'water' ? 0x639db6 : primary, 0x234960, .10 * squall * ctx.gain, .85, 2);
  }

  // Keep each field's landing sites stable when an overlapping cast retires.
  const id = e.fieldId;
  let seed = slot * 977;
  if (id) {
    seed = 0;
    const prefix = 'core_rain:';
    for (let i = 0; i < prefix.length; i++) seed = (Math.imul(seed, 31) + prefix.charCodeAt(i)) | 0;
    for (let i = 0; i < id.length; i++) seed = (Math.imul(seed, 31) + id.charCodeAt(i)) | 0;
  }
  const material = element === 'fire' ? 1 : element === 'ice' ? 2 : element === 'lightning' ? 3 : 0;
  // The packed layout matches rainVertex. Keep the drop loop on typed arrays
  // instead of passing sixteen boxed numbers through a generic batch writer.
  const budget = Math.min(ctx.rainBudget, rain.capacity - rain.count);
  const reserve = reduced ? 0 : Math.min(Math.floor(budget / 9), Math.max(0, budget - (mobile ? 40 : 80)));
  const steady = budget - reserve;
  const count = squall > 0 ? budget : steady;
  const time = reduced ? 0 : ctx.t;
  const wind = time * 3.2 + TAU * scatter(seed);
  const gust = .40 * Math.sin(wind) + .16 * squall;
  const buffers = rain.attributes;
  const pos = buffers[0].array, velocity = buffers[1].array, style = buffers[2].array, tint = buffers[3].array;
  const exitX = exit.x, exitZ = exit.y, exitR2 = exit.z * exit.z;
  for (let i = 0; i < count; i++) {
    const layer = i % 5;
    const index = (seed & 65535) + i * 17;
    const rate = 1.86 + .64 * scatter(index);
    const cycle = time * rate + scatter(index + 1);
    const sample = index + Math.floor(cycle) * 97;
    const phase = fract(cycle);
    const angle = TAU * scatter(sample + 2), distance = r * Math.sqrt(scatter(sample + 3)) * .96;
    const dx = Math.cos(angle), dz = Math.sin(angle);
    const sx = x + dx * distance, sz = z + dz * distance;
    const specular = layer === 4 || (layer === 3 && (mobile || sz > z));
    const damp = exitR2 && (sx - exitX) ** 2 + (sz - exitZ) ** 2 <= exitR2 ? .24 : 1;
    const height = 4.5 + 4 * scatter(sample + 4), length = scatter(sample + 5);
    const q = scatter(sample + 6), impact = .70 + .10 * scatter(sample + 7);
    const splash = !reduced && phase >= impact;
    const t = reduced ? .20 + .74 * phase : splash ? (phase - impact) / (1 - impact) : phase / impact;
    // Nearby drops travel in sheets. Wind displacement vanishes exactly at contact.
    const jitter = scatter(sample + 8) * 2 - 1;
    const slant = gust + .28 * Math.sin(wind + .72 * (sz - z) - .38 * (sx - x)) + .16 * jitter;
    const drift = reduced || splash ? 0 : .055 * slant * height * (1 - t);
    const alpha = specular ? .65 + .14 * q + .06 * squall : .35 + .18 * q + .05 * squall;
    const color = specular ? 0xcce9fa : layer < 2 ? 0x779ab8 : 0xa0c5da;
    const j = 4 * rain.count++;
    pos[j] = sx - drift; pos[j + 1] = .06; pos[j + 2] = sz - .36 * drift; pos[j + 3] = t;
    velocity[j] = height; velocity[j + 1] = specular ? 2.1 + 1.1 * length : 1.4 + 1.8 * length;
    style[j] = +splash; style[j + 1] = material; style[j + 2] = splash ? jitter : slant;
    tint[j] = material === 0 ? color : primary;
    tint[j + 1] = alpha * damp * (i < steady ? 1 : squall);
    tint[j + 2] = material !== 0 ? core : specular ? 0xf4fcff : 0xc2dce9;

    if (!splash) continue;
    if (squall > 0 && t < .38) {
      ctx.point(sx, .09, sz, .18 + .14 * q, STAR, core, .82 * squall * (1 - t / .38) * damp);
    }
    // Each impact crosses this window once. Spray scales with the shared drop budget.
    if (phase - impact >= rate * frameDt) continue;
    if (scatter(sample + 9) < .08 + .30 * squall) {
      ctx.particles.spawnAt(sx, .075, sz, .32 + jitter * 1.1, 1.6 + 1.6 * q, .16 + (length - .5) * 1.8,
        1.2, 15, .24, .16 + .12 * q, .15 + .09 * length, .035,
        material === 0 ? 0xf2fbff : core, material === 0 ? 0x94d6ef : primary, 0x305571,
        squall > .4 ? STAR : GLOW, angle, jitter * 2, (.68 + .17 * squall) * damp);
    }
    if (scatter(sample + 10) < .095 + .18 * squall) {
      const speed = .32 + .36 * q + 1.45 * squall;
      ctx.particles.spawnAt(sx, .08 + q * .24, sz,
        dx * speed + .48 + .35 * gust, .16 - .12 * q, dz * speed + .18,
        1.25, .22, 1.45, .65 + q * .40, .72 + q * .36, 1.85 + q * .72,
        0xd0f0ff, material === 0 ? 0x3a8fb5 : primary, 0x0e2a40, SMOKE, angle, (q - .5) * .90, (.29 + .06 * squall) * damp);
    }
  }
}
