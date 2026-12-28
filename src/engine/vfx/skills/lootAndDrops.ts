import type { RenderLootDropSnapshot, WorldSnapshot } from '../../../types/game';
import { gateState } from '../../VfxProfiles';
import { STAR, GLOW, scatter, lootProfile, type SkillVfxContext } from '../types';

const XP = { mode: 0, scale: .57, y: .34, tint: 0x13d69b, spec: 0xeafffa, glow: 0x2df5c8 };
const COIN = { mode: 1, scale: .65, y: .31, tint: 0xffcf40, spec: 0xfffbe0, glow: 0xffbc27 };
const SOUL = { mode: 2, scale: .60, y: .37, tint: 0xa457ef, spec: 0xffdeff, glow: 0xb678ff };

// At most one crossing per frame (18/s, dt <= .05). Bias both ends equally at exact ticks.
function moteDue(t: number, dt: number, rate: number, phase = 0) {
  const end = t * rate + phase + 1e-7;
  return Math.floor(end) > Math.floor(end - dt * rate);
}

// Lift the billboard along the 60-degree sightline so the floor doesn't clip its lower half.
function groundGlow(ctx: SkillVfxContext, x: number, z: number, size: number, color: number, alpha: number) {
  const lift = .15 * size;
  ctx.streak(x, .04 + lift, z + lift / Math.sqrt(3), 0, 1, 0, size, size * .78, GLOW, color, alpha);
}

function renderGem(ctx: SkillVfxContext, d: RenderLootDropSnapshot) {
  const { x, z } = d;
  const gem = d.kind === 'xp' ? XP : d.kind === 'gold' ? COIN : SOUL;
  const phase = x * 2.1 + z * 1.7;
  const bob = ctx.reduced ? 0 : Math.sin(ctx.t * 4.5 + phase);
  const yaw = ctx.t * 2.6 + x * 1.47 + z * .83;
  // Catch the turning bevel with a short highlight, offset from the opaque facet centre.
  const glint = ctx.reduced ? .24 : Math.max(0, Math.cos(2 * yaw - .75)) ** 12;
  const y = gem.y + .10 * bob;
  ctx.volumetric.gem(x, y, z, gem.scale, yaw, gem.tint, gem.spec, .96, gem.mode);
  const size = gem.scale * (2.12 + .16 * bob), lift = .19 * size;
  ctx.point(x, .04 + lift, z + lift / Math.sqrt(3), size, GLOW, gem.glow, .60 - .10 * bob);
  ctx.point(x - gem.scale * .18, y + .10, z - .055, .36 + .30 * glint, STAR, gem.spec, .30 + .62 * glint);
}

export function renderLootSelection(ctx: SkillVfxContext, drops: readonly RenderLootDropSnapshot[],
  selected: (RenderLootDropSnapshot | null)[]) {
  const limit = ctx.lootMarks.capacity / 2;
  const { t, reduced } = ctx;
  let count = 0, whitePools = 0;
  for (let n = 0; n < drops.length; n++) {
    const d = drops[n];
    if (!ctx.project(d.x, 0, d.z).visible) continue;
    if (d.rarity || d.kind === 'equipment' || d.kind === 'module') {
      const profile = lootProfile(d);
      // Stable, bounded insertion keeps the most valuable columns even if a pile is much larger.
      if (profile.height > 0) {
        let i = count;
        while (i > 0 && lootProfile(selected[i - 1]!).glyph < profile.glyph) {
          if (i < limit) selected[i] = selected[i - 1];
          i--;
        }
        if (i < limit) selected[i] = d;
        if (count < limit) count++;
      }
      // Keep one point sprite per drop so dense piles stay bounded past the column cap.
      const phase = t * 3.8 + d.x * 2 + d.z;
      const bob = reduced ? 0 : .05 * Math.sin(phase);
      ctx.volumetric.gem(d.x, .27 + bob, d.z, .44 + .04 * profile.glyph, t * 1.8 + d.x,
        profile.color, 0xfff7e4, .92, 3);
      const white = profile.glyph === 0;
      const glint = white && !reduced ? Math.max(0, Math.cos(phase)) ** 10 : 0;
      ctx.point(d.x - (white ? .085 : 0), .31 + bob, d.z, white ? .61 + .39 * glint : profile.width * 1.12,
        STAR, white ? 0xfffdfa : profile.color, .80 + .12 * glint);
      if (white && whitePools < 8) {
        whitePools++;
        groundGlow(ctx, d.x, d.z, 1.28 + .20 * glint, profile.color, .44 + .18 * glint);
      }
    } else {
      renderGem(ctx, d);
    }
  }
  return count;
}

export function renderLootColumns(ctx: SkillVfxContext, selected: readonly (RenderLootDropSnapshot | null)[], count: number) {
  const { t, reduced, frameDt } = ctx;
  // Stagger emissions across the pile. Even 32 mythics share twelve columns' worth of motes.
  const density = ctx.density * (count > 12 ? 12 / count : 1);
  for (let i = 0; i < count; i++) {
    const d = selected[i]!;
    const { glyph, color, height, width } = lootProfile(d);
    const { x, z } = d;
    ctx.lootMarks.push(x, .05, z, height, 0, 0, 0, 0, glyph, 0, width, 0, color, .88);
    ctx.lootMarks.push(x, .05 + height, z, 0, 0, 0, 0, 0, glyph, 1, width, 0, color, 1);

    const pulse = reduced ? .5 : .5 + .5 * Math.sin(t * 3.1 + x * 2 + z);
    groundGlow(ctx, x, z, .95 + width * (1.12 + .28 * pulse), color, .50 + .24 * pulse);
    if (glyph >= 4) {
      // Follow the emblem bob in lootVertex. The halo draws behind its cutout.
      const bob = t > 0 ? .08 * Math.sin(t * 2.8 + x + z) : 0;
      const halo = width * (2.38 + .44 * pulse);
      ctx.streak(x, .05 + height + bob, z, 0, 1, 0, halo, halo, GLOW, color, .55 + .25 * pulse);
      ctx.lights.offer(x, .88, z, glyph === 4 ? 0xffae34 : 0xbc58ff, 3.4 + 1.3 * pulse, 2.65, 8 + glyph);
    }

    if (reduced || glyph < 2 || frameDt <= 0) continue;
    const rate = density * glyph * (glyph >= 4 ? 2.6 : 1.8);
    const phase = x * .37 + z * .53 + i * .618;
    if (!moteDue(t, frameDt, rate, phase)) continue;
    const seed = ctx.nextSeed();
    const side = scatter(seed), lift = .04 + .36 * scatter(seed + 1);
    const offset = width * (side < .5 ? -1 : 1) * (.10 + .30 * Math.abs(side - .5));
    const life = .84 + .36 * scatter(seed + 2);
    const tint = glyph === 5 ? (side < .5 ? 0x80faff : 0xff96dd) : color;
    ctx.particles.spawnAt(x + offset, .05 + height * lift, z, -offset * .38, height * (.96 - lift) / life, 0,
      .12, 0, .09, life, .18 + glyph * .034, .09, 0xfffbea, tint, color, STAR, side * 3, 1.2, .92);
  }
}

export function renderPortalGate(ctx: SkillVfxContext, portal: WorldSnapshot['portal'], scratch: ReturnType<typeof gateState>) {
  const { x, z } = portal, r = portal.radius || 3.2;
  ctx.exit.set(x, z, portal.active ? r : 0);
  if (!portal.active) return;
  const { fraction, warning, rim, edge } = gateState(portal, scratch);
  // Keep the centre clear at standing height. The jambs sit inside the far edge.
  ctx.gate.push(x, .05, z, r, 0, 0, 0, 0, 0, fraction, +warning, +ctx.reduced, rim, .98, edge);
  ctx.gate.push(x, .055, z - r * .62, r * 1.08, 0, 5.35, 0, 0, 1, fraction, +warning, +ctx.reduced, rim, 1, edge);
  if (warning) return;
  const back = z - r * .62;
  const pulse = ctx.reduced ? .5 : .5 + .5 * Math.sin(ctx.t * 3.4);
  for (let side = -1; side <= 1; side += 2) {
    const foot = x + side * r * .38;
    ctx.point(foot, .31, back, 1.94 + .32 * pulse, GLOW, rim, .74 + .15 * pulse);
    ctx.point(foot, .29, back, .88 + .22 * pulse, STAR, edge, .88);
  }
  if (ctx.reduced) return;
  ctx.lights.offer(x, 1.55, back, rim, 10 + 5 * fraction + pulse, 5.8, 100);
  if (!moteDue(ctx.t, ctx.frameDt, 18 * ctx.density)) return;
  const seed = ctx.nextSeed();
  const offset = (scatter(seed) - .5) * r * .52;
  const lift = scatter(seed + 1), life = 1.18 + .36 * scatter(seed + 2);
  ctx.particles.spawnAt(x + offset, .14 + lift * .82, back, -offset * .26, (3.88 - lift) / life, 0,
    .10, 0, .12, life, .24 + lift * .15, .10, 0xfffbe0, edge, rim, STAR, lift * 3, 1.6, .94);
}
