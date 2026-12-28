import { LANCE, ICE, SMOKE, STAR, TAU, clamp, scatter, type EffectFrame, type SkillVfxContext } from '../types';

const CORE = 0xcaf6ff, EDGE = 0x0e74c8, GLINT = 0xe5fcff;

// Projectile impacts currently omit direction. Keep two full volleys of poses and
// lock the incoming bearing at contact so a later crossing shot cannot turn the ice.
const poses = Array.from({ length: 384 }, () => ({
  x: 0, z: 0, dx: 0, dz: 0, speed: 0, travel: 0, time: 0,
}));
const hits = Array.from({ length: 256 }, () => ({ x: 0, z: 0, time: 0, yaw: 0 }));
let poseCount = 0, hitCount = 0;
// Store fractional time in a reusable field to avoid boxing a module variable.
// The scene's exit vector is stable and has no back-reference to the renderer.
const clock = { time: -1, scene: undefined as SkillVfxContext['exit'] | undefined };

function syncHistory(ctx: SkillVfxContext) {
  if (ctx.exit !== clock.scene || ctx.t < clock.time) {
    poseCount = hitCount = 0;
    clock.scene = ctx.exit;
  }
  clock.time = ctx.t;
}

// Match the swept path, including a piercing shot already past this enemy.
// During flight, require the same heading so adjacent fan blades stay independent.
function incomingPose(x: number, z: number, age: number, dirX = 0, dirZ = 0) {
  const time = clock.time - age;
  let best = .42 * .42, nearest;
  for (let i = poseCount - 1; i >= 0 && i >= poseCount - poses.length; i--) {
    const pose = poses[i % poses.length];
    const dt = time - pose.time;
    if (dt > .10) break;
    if (dirX || dirZ) {
      if (dirX * pose.dx + dirZ * pose.dz < .999) continue;
      if (dt === 0) {
        if (pose.x === x && pose.z === z) return pose;
        continue;
      }
    }
    const dx = x - pose.x, dz = z - pose.z;
    const along = dx * pose.dx + dz * pose.dz - pose.speed * dt;
    const across = dx * pose.dz - dz * pose.dx;
    const score = across * across + .12 * along * along + dt * dt;
    if (score < best) {
      best = score;
      nearest = pose;
    }
  }
  return nearest;
}

function impactYaw(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { x, z, yaw } = frame.event;
  if (yaw !== 0) return yaw;
  syncHistory(ctx);
  const time = ctx.t - frame.age;
  if (!ctx.firing) {
    for (let i = hitCount - 1; i >= 0 && i >= hitCount - hits.length; i--) {
      const hit = hits[i % hits.length];
      // Wall-time stalls can advance ctx.t farther than the capped effect age.
      if (hit.x === x && hit.z === z && hit.time <= time + 1 / 60) return hit.yaw;
    }
    return yaw;
  }
  const hit = hits[hitCount++ % hits.length];
  hit.x = x;
  hit.z = z;
  hit.time = time;
  const pose = incomingPose(x, z, frame.age);
  hit.yaw = pose ? Math.atan2(pose.dx, pose.dz) : yaw;
  return hit.yaw;
}

export function renderIcelanceProjectile(ctx: SkillVfxContext, x: number, y: number, z: number,
  vx: number, vz: number, r: number) {
  const yaw = Math.atan2(vx, vz), dx = Math.sin(yaw), dz = Math.cos(yaw);
  syncHistory(ctx);
  const prev = incomingPose(x, z, 0, dx, dz);
  const travel = prev ? prev.travel + Math.max(0, (x - prev.x) * dx + (z - prev.z) * dz) : 0;
  const pose = prev && prev.time === ctx.t ? prev : poses[poseCount++ % poses.length];
  pose.x = x;
  pose.z = z;
  pose.dx = dx;
  pose.dz = dz;
  pose.speed = Math.sqrt(vx * vx + vz * vz);
  pose.travel = travel;
  pose.time = ctx.t;

  // YXZ with zero roll maps local +Y to (sin(yaw), 0, cos(yaw)).
  // Form ahead of the staff, then settle the tip on the shot's leading edge.
  const back = ctx.reduced ? 6.2 * r : Math.min(6.2 * r, travel * .46);
  const bx = x - dx * back, bz = z - dz * back;
  ctx.volumetric.crystal(bx, y, bz, 1.04 * r, 7.2 * r, .94 * r,
    yaw, Math.PI / 2, 0, CORE, EDGE, .98, 1.65);
  for (let side = -1; side <= 1; side += 2) {
    const offset = side * r * 1.02;
    ctx.volumetric.crystal(bx + dz * offset - dx * r, y, bz - dx * offset - dz * r,
      .48 * r, 4.48 * r, .55 * r, yaw, Math.PI / 2, 0, 0x85dbff, 0x084ba9, .94, 1.42);
  }
  ctx.streak(bx + dx * 3.75 * r, y, bz + dz * 3.75 * r, dx, 0, dz, 1.12 * r, 5.8 * r, ICE, 0x51caff, .38);
  ctx.point(bx + dx * 6.94 * r, y, bz + dz * 6.94 * r, 1.23 * r, STAR, GLINT, .65);
}

export function renderIcelanceWake(ctx: SkillVfxContext, x: number, y: number, z: number, yaw: number) {
  if (ctx.reduced) return;
  // Wake yaw points aft. The mask's bright end is at zero and its tail is local -Z.
  const dx = Math.sin(yaw), dz = Math.cos(yaw);
  let travel = 3.4, speed = 24;
  for (let i = poseCount - 1; i >= 0 && i >= poseCount - poses.length; i--) {
    const pose = poses[i % poses.length];
    if (pose.time !== ctx.t) break;
    if (pose.x === x && pose.z === z) {
      travel = pose.travel;
      speed = pose.speed;
      break;
    }
  }
  const length = Math.min(2.48, travel * .76);
  const offset = Math.min(.86, travel * .24);
  if (length > .01) ctx.layers.add(LANCE, x + dx * offset, y, z + dz * offset, yaw + Math.PI,
    length, 0x289fff, .23, length * .59, .17, 1.18, 0x0754a6);
  if (!ctx.frameDt || travel < .25) return;
  const rate = ctx.frameDt * ctx.density;
  const glints = Math.floor(114 * rate + scatter(ctx.nextSeed()));
  const wisps = Math.floor(52 * rate + scatter(ctx.nextSeed()));
  for (let i = 0; i < glints + wisps; i++) {
    const mist = i >= glints;
    const q = scatter(ctx.nextSeed()), side = scatter(ctx.nextSeed()) * 2 - 1;
    const back = Math.min(travel, offset + speed * ctx.frameDt * (mist ? (i - glints + q) / wisps : (i + q) / glints));
    const sx = x + dx * back + dz * side * .21, sz = z + dz * back - dx * side * .21;
    if (mist) {
      ctx.particles.spawnAt(sx, y - .09, sz, dx * .44 + dz * side, .26 + q * .47, dz * .44 - dx * side,
        1.9, -.32, 1.4, .35 + .20 * q, .32, .84 + .38 * q,
        CORE, 0x70c9fa, 0x174985, SMOKE, TAU * q, side * 1.4, .42);
    } else {
      ctx.particles.spawnAt(sx, y + .16 * (q - .5), sz, dz * side, q * .94, -dx * side,
        1.6, 2.3, .58, .30 + .18 * q, .16 + .13 * q, .055,
        GLINT, 0x8aedff, EDGE, q < .72 ? ICE : STAR, side * TAU, side * 4, .74);
    }
  }
}

function shatter(ctx: SkillVfxContext, frame: Readonly<EffectFrame>, yaw: number) {
  const { event: { x, z }, airY: y } = frame;
  const shards = Math.ceil(42 * ctx.density), wisps = Math.ceil(16 * ctx.density);
  const pushX = Math.sin(yaw) * 1.28, pushZ = Math.cos(yaw) * 1.28;
  for (let i = 0; i < shards; i++) {
    const q = scatter(ctx.nextSeed()), f = scatter(ctx.nextSeed());
    const forward = i % 3 !== 0;
    const a = yaw + (forward ? (f - .5) * 1.32 : i * 2.39996);
    const dx = Math.sin(a), dz = Math.cos(a);
    const speed = (forward ? 10 : 3.4) + 7 * q;
    const d = forward ? .52 + q : .15;
    ctx.particles.spawnAt(x + d * dx, y, z + d * dz, dx * speed, .4 + 5 * scatter(ctx.nextSeed()), dz * speed,
      2.85, 15, 1.4, .26 + .28 * f, .24 + .24 * q, .045,
      GLINT, 0x64d7ff, EDGE, i % 4 ? ICE : STAR, a, 11 * (q - .5), .84);
  }
  for (let i = 0; i < wisps; i++) {
    const q = scatter(ctx.nextSeed()), f = scatter(ctx.nextSeed());
    const a = yaw + i * 2.39996, dx = Math.sin(a), dz = Math.cos(a);
    const speed = 1.6 + 2.2 * q;
    ctx.particles.spawnAt(x + dx * .33, .14 + f * y, z + dz * .33,
      dx * speed + pushX, .54 + 1.25 * f, dz * speed + pushZ,
      1.68, -.42, 2.6, .60 + .30 * q, .45 + .28 * f, 1.22 + .82 * q,
      CORE, 0x86c7f1, 0x245384, SMOKE, a, 1.8 * (f - .5), .39);
  }
}

export function renderIcelanceEffect(ctx: SkillVfxContext, frame: Readonly<EffectFrame>) {
  const { event: { x, z }, age, airY, flash } = frame;
  const yaw = impactYaw(ctx, frame), dx = Math.sin(yaw), dz = Math.cos(yaw);
  if (ctx.firing && !ctx.reduced) shatter(ctx, frame, yaw);
  if (age < .14) {
    ctx.lights.offer(x, airY + .44, z, 0x7adfff, 18 * flash * ctx.gain, 5.2, 42);
    ctx.point(x, airY, z, 1.05, STAR, GLINT, .88 * flash);
  }
  if (age < .18) {
    ctx.volumetric.shockDome(x, .08, z, 1.65, 1.42, age / .18, CORE, EDGE, .32 * ctx.gain, 1);
  }

  const rise = 1 - (1 - clamp(age / .08)) ** 3;
  // Stagger the fracture of the bases while the longer exit blades hold their line.
  for (let i = 0; i < 8; i++) {
    const q = scatter(i), f = scatter(i + 17);
    const fade = 1 - clamp((age - .11 - f * .08) / .21);
    if (!fade) continue;
    const a = yaw + (i + .28 + .36 * f) * TAU / 8;
    const d = .2 + .32 * q, width = (.22 + .1 * f) * rise * fade;
    ctx.volumetric.crystal(x + d * Math.sin(a), .04 + (i % 3) * .15, z + d * Math.cos(a),
      width, (1.1 + .78 * q) * rise * (.68 + .32 * fade), width, a, .46 + .53 * f, 0,
      0x9eeaff, 0x319be6, .91 * fade * ctx.gain, 1.48);
  }
  const exitFade = 1 - clamp((age - .15) / .28);
  if (exitFade) {
    for (let side = -1; side <= 1; side++) {
      const width = (side ? .245 : .315) * rise * exitFade;
      const reach = 1.08 * rise + .42 * (1 - exitFade);
      ctx.volumetric.crystal(x + dx * reach + dz * side * .21, airY + .27, z + dz * reach - dx * side * .21,
        width, (side ? 1.82 : 2) * rise, width, yaw + side * .35, side ? 1.26 + .21 * side : 1.32, 0,
        CORE, EDGE, .98 * exitFade * ctx.gain, 1.65);
    }
  }

  const count = Math.ceil(8 * ctx.density);
  for (let i = 0; i < count; i++) {
    const q = scatter(i + 32), f = scatter(i + 49);
    const a = yaw + (i % 3 ? (f - .5) * 1.9 : i * 2.39996);
    const d = .12 + age * (4.8 + 6.2 * q) * (1 - .86 * age);
    const h = airY + age * (1.2 + 3.8 * f - 12 * age);
    const fade = clamp((.4 + .06 * q - age) / .14);
    if (h < .08 || !fade) continue;
    ctx.volumetric.gem(x + d * Math.sin(a), h, z + d * Math.cos(a), (.18 + .23 * q) * fade,
      a + age * (i % 2 ? 13 : -17), 0x67bcf7, GLINT, .96 * fade * ctx.gain, i % 2 ? 0 : 3);
  }
}
