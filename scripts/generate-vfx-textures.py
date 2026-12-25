"""Bake straight-alpha spell particles at 4x resolution, with a three-view proof."""

import argparse
import json
import math
import os
import stat
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps
from scipy.ndimage import gaussian_filter, map_coordinates


ROOT = Path(__file__).absolute().parents[1]
RUNTIME = ROOT / "public/assets/runtime"
SCRATCH = RUNTIME / "_scratch"
PROOF = SCRATCH / "vfx_textures_contact_sheet.png"
SS = 4
PI = math.pi


def sat(a):
    return np.clip(a, 0, 1)


def smooth(a, b, t):
    u = sat((t - a) / (b - a))
    return u * u * (3 - 2 * u)


def gauss(x, width):
    return np.exp(-.5 * (x / width) ** 2)


def grid(width=256, height=256):
    y, x = np.indices((height * SS, width * SS), dtype=np.float32)
    return ((x + .5) / (height * SS * .5) - width / height,
            1 - (y + .5) / (height * SS * .5))


def fbm(x, y, seed, freq=3, layers=6, gain=.53):
    """Cubic value noise in continuous coordinates, allowing arbitrary domain warps."""
    rng = np.random.default_rng(seed)
    noise = np.zeros_like(x)
    amp = 1.
    for _ in range(layers):
        knots = rng.standard_normal((128, 128), dtype=np.float32)
        noise += amp * map_coordinates(knots, (x * freq, y * freq), mode="grid-wrap")
        amp *= gain
        freq *= 2.03
    return noise


def blur(mask, sigma):
    """Run wide Gaussian bloom lobes on a lower-resolution mip."""
    d = min(16, max(1, 2 ** int(math.log2(max(1, sigma * SS / 3)))))
    if d == 1:
        return gaussian_filter(mask, sigma * SS, mode="constant")
    h, w = mask.shape
    mip = mask.reshape(h // d, d, w // d, d).mean((1, 3))
    mip = gaussian_filter(mip, sigma * SS / d, mode="constant")
    return np.asarray(Image.fromarray(mip).resize((w, h), Image.Resampling.BICUBIC))


def ramp(value, stops):
    """Interpolate a straight sRGB palette without retaining supersampled RGB planes."""
    positions, hexes = zip(*stops)
    channels = zip(*(bytes.fromhex(s) for s in hexes))
    for values in channels:
        yield np.interp(value, positions, values).astype(np.float32)


def finish(alpha, palette, feather=(.79, .98)):
    # Filter in premultiplied space, then unassociate for Three.js straight-alpha sampling.
    h, w = alpha.shape
    y, x = np.ogrid[-1:1:complex(h), -1:1:complex(w)]
    alpha = sat(alpha) * smooth(*reversed(feather), np.hypot(x, y).astype(np.float32))

    def resolve(a):
        return a.reshape(h // SS, SS, w // SS, SS).mean((1, 3))

    opacity = resolve(alpha)
    rgba = np.empty((*opacity.shape, 4), dtype=np.uint8)
    for i, plane in enumerate(palette):
        if np.isscalar(plane):
            rgba[:, :, i] = plane
        else:
            color = resolve(plane * alpha) / np.maximum(opacity, 1.e-8)
            rgba[:, :, i] = np.clip(np.rint(color), 0, 255).astype(np.uint8)
    rgba[:, :, 3] = np.rint(opacity * 255).astype(np.uint8)
    if rgba[[0, -1], :, 3].any() or rgba[:, [0, -1], 3].any():
        raise ValueError("Unfeathered particle")
    return Image.fromarray(rgba)


def segment(x, y, start, end, w0, w1=None):
    """Positive inside a tapered stroke. Coordinates are distance from its axis."""
    dx, dy = end[0] - start[0], end[1] - start[1]
    u, v = x - start[0], y - start[1]
    t = sat((u * dx + v * dy) / (dx * dx + dy * dy))
    width = w0 if w1 is None else w0 + t * (w1 - w0)
    return width - np.hypot(u - dx * t, v - dy * t)


def dust(x, y, seed, count, elongate=False):
    """Splat sharp suspended motes with sparse four-point specular glints."""
    rng = np.random.default_rng(seed)
    field = np.zeros_like(x)
    h, w = field.shape
    for i in range(count):
        a, r = rng.uniform(0, 2 * PI), rng.uniform(.22, .91)
        cx, cy = r * math.cos(a), r * math.sin(a)
        size = .002 + .010 * rng.random() ** 3
        ix, iy = int((cx + w / h) * h / 2), int((1 - cy) * h / 2)
        radius = math.ceil(h * size * 5)
        box = np.s_[max(0, iy - radius):iy + radius, max(0, ix - radius):ix + radius]
        u, v = (x[box] - cx) / size, (y[box] - cy) / size
        if elongate:
            u = u - v * (.35 * cy - .25 * cx)
            v *= .36
        mote = gauss(u, .72) * gauss(v, 1.)
        if not elongate and i % 7 == 0:
            mote += .57 * (gauss(u, .32) * gauss(v, 3.5) + gauss(v, .32) * gauss(u, 3))
        field[box] += mote * rng.uniform(.45, 1.5)
    return field


def fire():
    x, y = grid()
    # Two scales of advection pull the filaments around the rising white core.
    flow = fbm(x, y * .66, 34, 3.2)
    eddy = fbm(x + .09 * flow, y, 19, 6)
    u = x + (.052 + .038 * y) * flow + .026 * eddy
    v = y + .061 * flow - .036 * eddy
    flame = np.zeros_like(x)

    def tongue(bottom, tip, center, drift, wave, width, phase, heat):
        t = sat((v - bottom) / (tip - bottom))
        axis = center + drift * t + wave * np.sin(2.2 * PI * t + phase) * np.sin(PI * t)
        radius = width * np.sqrt(sat(1 - (1 - 2 * t) ** 2)) * (1 - t) ** .85
        s = np.abs(u - axis) / np.maximum(.0001, radius)
        body = smooth(1.26, .27, s) * (.48 + .52 * (1 - t))
        shell = .35 * gauss(s - .85, .105)
        flame[:] += heat * (body + shell) * smooth(.001, .035, radius)

    tongue(-.66, .91, -.026, .16, .135, .403, -.5, .98)
    tongue(-.57, .52, -.14, -.25, .088, .19, .18, .83)
    tongue(-.59, .48, .095, .37, .102, .21, -.35, .75)
    tongue(-.59, .37, -.015, -.13, .069, .24, .53, 1.42)
    tongue(-.49, .65, .03, .26, .085, .118, .15, .68)
    tongue(-.54, .10, -.19, -.27, .045, .093, -.15, .57)
    tongue(-.64, .10, .04, .03, .065, .16, -.9, 1.1)
    sparks = dust(x, y, 192, 100, True)
    heat = flame * np.maximum(.33, 1 + .13 * eddy) + 1.55 * sparks
    halo = .37 * blur(heat, 4) + .49 * blur(heat, 18) + .24 * blur(heat, 34)
    alpha = 1 - np.exp(-2.55 * heat - halo)
    return finish(alpha, ramp(heat + .3 * halo, [
        (0, "fa360e"), (.4, "ff6939"), (.9, "ffa22c"), (1.6, "ffd28a"),
        (2.3, "fff4b7"), (2.9, "fffef2")]))


def frost():
    x, y = grid()
    r = np.hypot(x, y) / .94
    sector = (np.arctan2(x, y) + PI / 6) % (PI / 3) - PI / 6
    u, v = r * np.sin(sector), r * np.cos(sector)
    q = np.abs(u)
    # A split bevel on each lance and fork catches the key light on opposing faces.
    blade = .067 * np.minimum(sat((v - .08) / .25), sat((.895 - v) / .34)) - q
    main = np.maximum(blade, segment(q, v, (0, 0), (0, .87), .022, .004))
    ridges = gauss(u, .0045) * smooth(.887, .82, v)
    facets = smooth(-.003, .002, u)
    for start, dx, slope, width in [(.26, .19, .118, .033), (.425, .19, .138, .031),
                                    (.56, .145, .11, .021), (.666, .087, .077, .014)]:
        arm = segment(q, v, (0, start), (dx, start + slope), width, .001)
        centerline = (v - start) - q * slope / dx
        facets = np.where(arm > main, (centerline > 0).astype(np.float32), facets)
        ridges = np.maximum(ridges, gauss(centerline, .004) * (q < dx))
        main = np.maximum(main, arm)
        bud = segment(q, v, (dx * .57, start + .57 * slope),
                      (dx * .58, start + 1.27 * slope), width * .34, 0)
        main = np.maximum(main, bud)
    # Open hexagonal tracery around the central jewel, with fine detached crystals.
    hexagon = v * .866 + q * .5
    bridge = np.maximum(.010 - np.abs(hexagon - .215), .005 - np.abs(hexagon - .19))
    star = segment(q, v, (.0, .354), (.119, .209), .014, .007)
    shard = .036 - np.abs(v - .408) * .62 - np.abs(q - .171)
    main = np.maximum.reduce([main, bridge, star, shard, .119 - v])
    main = np.minimum(main, v + .96 * q - .067)
    main = np.maximum(main, .024 - hexagon)
    solid = smooth(-.002, .002, main)
    edge = gauss(main - .003, .003)
    brilliance = .34 + .30 * facets + .32 * np.cos(35 * v + 20 * q)
    brilliance += .56 * ridges + .92 * edge + .29 * gauss(r, .093)
    motes = dust(x, y, 79, 127)
    frost_light = solid * (.62 + .38 * sat(brilliance)) + motes
    mist = .65 * blur(frost_light, 2.7) + .53 * blur(frost_light, 12)
    return finish(sat(frost_light + .72 * edge + mist), ramp(
        brilliance * solid + .64 * edge + .09 * mist + motes,
        [(0, "51c6ff"), (.3, "79cef4"), (.65, "b9f3ff"), (1.05, "ffffff")]), (.825, .914))


def water():
    """Orthographic wave fronts. Only the caustic light varies around each circle."""
    x, y = grid()
    r, theta = np.hypot(x, y), np.arctan2(y, x)
    rings = np.zeros_like(r)
    for i, (radius, strength) in enumerate(((.302, .91), (.462, .79),
                                           (.638, .65), (.816, .48))):
        d = r - radius
        # A fine crest and its dim reflected caustic bound a translucent shelf.
        phase = 4 * theta + 1.7 * i
        light = .5 + .29 * np.cos(phase) + .15 * np.sin(3 * phase + .7)
        light += .09 * np.sin(7 * phase - 1.1) + .04 * np.cos(12 * phase)
        echo = .027 + .008 * np.cos(2 * phase - .6)
        crest = gauss(d, .006 + .004 * light) * (.57 + .88 * light)
        reflection = gauss(d + echo, .005) * (.18 + .7 * (1 - light))
        rings += strength * (crest + reflection + .21 * gauss(d + .012, .024))

    # Radial jets rise from a shallow central crater. A second, finer lip
    # follows the inside of each scallop, leaving the impact point open.
    phase = 4 * theta
    bent = theta + .042 * np.sin(phase) - .021 * np.sin(2 * phase)
    lobes = .5 + .5 * np.cos(16 * bent)
    lift = .047 + .018 * np.cos(phase - .6) + .015 * np.cos(2 * phase)
    rim = .127 + lift * lobes ** 2 + .008 * np.sin(phase)
    sheen = .64 + .27 * np.cos(phase + .7) + .17 * np.sin(3 * phase)
    crown = (.60 + .68 * sheen) * gauss(r - rim, .008)
    crown += .68 * sheen * gauss(r - .78 * rim, .005)
    crown += .36 * gauss(r - .89 * rim, .024)
    crown += .58 * gauss(r - .063, .008) * (1 - sheen) + .59 * gauss(r, .027)
    crown += .84 * gauss(r - rim - .018, .012) * lobes ** 9
    spray = np.zeros_like(r)
    for angle, distance, width, length, strength in (
            (.031, .243, .009, .013, 1.25), (.57, .207, .007, .009, 1.2),
            (.252, .363, .010, .015, 1.15), (.202, .386, .005, .007, .86),
            (.422, .553, .007, .010, .86), (.135, .717, .005, .008, .70)):
        # Mirror each small group across the four axes and their diagonals.
        a = np.abs((theta + PI / 4) % (PI / 2) - PI / 4) - angle
        u, v = r * np.sin(a) / width, (r * np.cos(a) - distance) / length
        bead = np.hypot(u, v)
        spray += strength * (.64 * gauss(bead, .81) + .55 * gauss(bead - .76, .22)
                             + .51 * gauss(u + .27, .34) * gauss(v - .26, .38))
    energy = rings + .91 * crown + spray
    halo = .38 * blur(energy, 2.4) + .29 * blur(energy, 8)
    return finish(energy + halo, ramp(energy + .14 * halo, [
        (0, "8ae3ff"), (.50, "b9efff"), (.88, "dff8ff"), (1.24, "fcffff")
    ]), (.775, .914))


def lightning():
    rng = np.random.default_rng(967)
    size = (512 * SS, 128 * SS)
    plates = [Image.new("L", size) for _ in range(3)]
    pens = [ImageDraw.Draw(p) for p in plates]

    def fracture(a, b, depth, swing):
        if depth == 0:
            return [a]
        u, v = b - a
        mid = a + (b - a) * rng.uniform(.42, .58)
        mid += np.array([-v, u]) * rng.normal(0., swing)
        return (fracture(a, mid, depth - 1, swing * .94)
                + fracture(mid, b, depth - 1, swing * .94))

    def trace(points, level):
        path = [(int(px * SS), int(py * SS)) for px, py in points]
        width = (2.12, 1.10, .67, .4)[level]
        for pen, scale, opacity in zip(pens, (1, 2.25, 4.5), (255, 195, 115)):
            pen.line(path, round(opacity * .89 ** level), round(width * SS * scale), joint="curve")

    def branch(start, length, angle, level):
        end = start + length * np.array([math.cos(angle), math.sin(angle)])
        end[1] = np.clip(end[1], 11, 117)
        points = fracture(start, end, (0, 5, 4, 3)[level], .19) + [end]
        if level < 3:
            for direction in (-1, 1):
                node = points[int(len(points) * rng.uniform(.22, .79))]
                branch(node, length * rng.uniform(.28, .53),
                       angle + direction * rng.uniform(.42, 1.35), level + 1)
        trace(points, level)

    nodes = np.array([(6., 65.), (87., 51.), (143., 74.), (193., 44.),
                      (219., 66.), (304., 78.), (361., 49.), (414., 71.), (507., 63.)])
    main = []
    for a, b in zip(nodes, nodes[1:]):
        main.extend(fracture(a, b, 5, .145))
    main.append(nodes[-1])
    for i, loc in enumerate((.17, .24, .3, .44, .49, .57, .68, .75, .81, .86)):
        angle = (-1 if i % 2 else 1) * rng.uniform(.49, 1.45)
        branch(main[round(loc * len(main))], rng.uniform(31, 84), angle, 1)
    trace(main, 0)
    core, corona, envelope = (np.asarray(p, dtype=np.float32) / 255 for p in plates)
    halo = .65 * blur(corona, 1.1) + 1.04 * blur(envelope, 4) + .84 * blur(envelope, 12)
    alpha = sat(core + .69 * corona + .39 * envelope + halo)
    # The long ribbon uses U for distance along the bolt. Ease its core and
    # the blurred envelope together to avoid a hard endpoint at either seam.
    u = (np.arange(size[0], dtype=np.float32) + .5) / size[0]
    alpha *= smooth(.010, .093, np.minimum(u, 1 - u))
    return finish(alpha, ramp(core + .43 * corona + .29 * halo, [
        (0, "633afa"), (.18, "8754f8"), (.43, "b897ff"), (.8, "e6dfff"), (1.18, "ffffff")
    ]), (.74, .998))


def rune():
    x, y = grid(512, 512)
    x, y = x / .90, y / .90
    r = np.hypot(x, y)
    angle = np.arctan2(x, y)

    def fold(count):
        phi = np.abs((angle + PI / count) % (2 * PI / count) - PI / count)
        return r * np.sin(phi), r * np.cos(phi)

    def line(distance, width=.003):
        return smooth(width + .0011, width - .0011, np.abs(distance))

    ink = np.zeros_like(r)

    def etch(f):
        np.maximum(ink, f, out=ink)

    def stroke(p, q, width=.003, end_width=None):
        etch(smooth(-.001, .001, segment(u, v, p, q, width, end_width)))

    # Raised double band with narrow beaded lines and a toothed inner edge.
    for radius, width in [(.855, .003), (.838, .007), (.773, .004), (.759, .002),
                          (.378, .005), (.359, .0025), (.31, .0035), (.128, .003)]:
        etch(line(r - radius, width))
    u, v = fold(144)
    etch(line(u, .0021) * smooth(.776, .781, v) * smooth(.795, .79, v))
    u, v = fold(72)
    etch(line(np.hypot(u, v - .817), .0046))
    etch(line(u, .002) * smooth(.354, .346, v) * smooth(.31, .32, v))
    u, v = fold(12)
    # Twelve ogival lights. Each pair of circular arcs meets at a pointed cusp.
    for rad, weight in [(.365, .005), (.35, .0024)]:
        arc = np.hypot(u + .221, v - .407) - rad
        etch(line(arc, weight) * smooth(.404, .42, v))
    # Recessed lancets, trefoils, and open tracery between the arch shoulders.
    etch(line(np.hypot(u, v - .578) - .027))
    etch(line(np.hypot(u - .028, v - .533) - .027))
    etch(line(np.hypot(u, v - .475) - .033, .004))
    stroke((0, .507), (0, .552), .0023)
    stroke((0, .612), (0, .672), .007, .0005)
    stroke((0, .395), (0, .447), .001, .008)
    stroke((.021, .379), (.107, .449), .003)
    stroke((.107, .449), (.07, .535), .003)
    stroke((.07, .535), (0, .625), .003)
    stroke((.107, .449), (.161, .604), .003, .008)
    stroke((.161, .604), (0, .725), .006, .002)
    etch(line(np.hypot(u - .168, v - .635) - .029, .004))
    etch(line(np.hypot(u - .168, v - .635), .009))
    # Faceted finials alternating with the smaller subordinate rays.
    stroke((.0, .682), (.046, .77), .004, .011)
    stroke((.046, .77), (.0, .94), .011, .001)
    stroke((.0, .715), (.0, .918), .0035, .0015)
    etch(smooth(.001, -.001, u + .45 * np.abs(v - .786) - .022))
    stroke((.198, .739), (.172, .646), .014, .002)
    stroke((.0, .85), (.0, .953), .009, .0006)
    # Six paired inner petals around a hollow lozenge, with a dark field between.
    u, v = fold(6)
    stroke((0, .302), (.066, .20), .003, .006)
    stroke((.066, .20), (0, .128), .006, .003)
    stroke((0, .285), (0, .16), .0005, .01)
    stroke((.066, .20), (.149, .258), .003, .006)
    etch(line(np.hypot(u - .131, v - .227) - .018))
    etch(line(np.abs(x) + np.abs(y) * .69 - .081, .007))
    etch(line(np.abs(x) + np.abs(y) * .69 - .05, .003))
    etch(line(r, .013))
    # Hammered finish. Noise only breaks the glaze, retaining continuous silhouettes.
    patina = fbm(x, y, 621, 9, 5)
    key = .5 + .5 * np.cos(3 * angle + .56 + 4 * r)
    glaze = sat(.56 + .27 * key + .12 * patina + .074 * np.sin(650 * r))
    hot = ink * (.67 + .33 * glaze)
    haze = .63 * blur(hot, 2.5) + .46 * blur(hot, 10)
    # The shader supplies the entire hue, including the blue channel.
    silver = 178 + 77 * sat(ink * glaze + .30 * haze)
    return finish(sat(hot + haze), (silver,) * 3, (.851, .88))


def smoke():
    x, y = grid()
    u, v = x.copy(), y.copy()
    # Advect the density backwards through two counter-rotating rolls and their eddies.
    for cx, cy, radius, spin in [(-.29, .28, .18, 1.7), (.31, .24, .2, -1.82),
                                 (.13, -.24, .12, 1.43), (-.42, .45, .15, -1.23)]:
        dx, dy = u - cx, v - cy
        turn = spin * gauss(np.hypot(dx, dy), radius)
        c, s = np.cos(turn), np.sin(turn)
        u, v = cx + dx * c - dy * s, cy + dy * c + dx * s
    wind = fbm(u, v, 22, 3.3)
    draught = fbm(u, v, 346, 3.1)
    a, b = u + .093 * wind, v + .078 * draught
    cloud = fbm(a, b, 519, 4.2, 7, .55)
    veil = fbm(a + .048 * cloud, b - .038 * cloud, 833, 7, 6)
    wisps = fbm(x + .064 * veil, y + .043 * wind, 442, 8, 5)
    body = np.zeros_like(x)
    for side in (-1, 1):
        t = sat((v + .78) / 1.42)
        axis = side * (.051 + .36 * t + .035 * np.sin(8 * t + .55 * side))
        ribbon = gauss(a - axis, .025 + .21 * t) * gauss(b - .03, .526)
        body += ribbon * (.6 + .32 * gauss(b - .2, .18))
        cap = gauss(a - .33 * side, .248) * gauss(b - .315 - .065 * side, .227)
        body += .49 * cap
    shape = body * (.65 + .24 * cloud + .17 * veil + .065 * wisps)
    density = sat(.58 * shape + .13 * body + .19 * gauss(shape - .47, .119))
    density *= smooth(.92, .57, np.hypot(x, y)) * smooth(-.82, -.46, y)
    light = .44 * density + .29 * blur(density, 2) + .46 * blur(density, 9)
    return finish(light, ramp(.64 + .16 * cloud + .14 * veil + .20 * y, [
        (0, "8097b1"), (.66, "c7e1f5"), (1, "e0f6ff")]), (.69, .91))


def prism():
    x, y = grid()
    r = np.hypot(x, y)
    facets = np.zeros_like(x)
    beams = np.zeros_like(x)
    chroma = np.zeros_like(x)
    for i, length in enumerate((.943, .616, .81, .616)):
        length *= .945
        theta = i * PI / 4
        u = x * math.cos(theta) - y * math.sin(theta)
        v = np.abs(x * math.sin(theta) + y * math.cos(theta))
        t = sat(1 - v / length)
        span = (.104 if i % 2 == 0 else .072) * t ** 3.7
        plane = smooth(span + .002, span - .002, np.abs(u)) * smooth(0, .25, t)
        cut = .47 + .48 * smooth(-.001, .001, u * (-1) ** i)
        facets = np.maximum(facets, plane * cut)
        beams += (1.28 * gauss(u, .005) + .53 * gauss(u, .018)) * t ** .79
        dispersion = (gauss(u - span - .009, .007) - gauss(u + span + .009, .007))
        chroma += dispersion * smooth(0, .33, t) * (-1) ** i
    spark = dust(x, y, 174, 174)
    fire = facets + beams + spark + 1.8 * gauss(r, .092)
    halo = .51 * blur(fire, 4.7) + .51 * blur(fire, 16) + .31 * gauss(r, .35)
    alpha = sat(fire + halo + .8 * np.abs(chroma))

    def color():
        gold = ramp(fire + .27 * halo, [(0, "9043b1"), (.46, "f6d783"), (2.27, "ffffff")])
        for base, cyan, violet in zip(gold, (135, 231, 255), (201, 109, 255)):
            split = sat(np.abs(chroma) * 1.4) * smooth(1.55, .30, fire)
            yield base + (np.where(chroma > 0, cyan, violet) - base) * split

    return finish(alpha, color(), (.78, .947))


def glow():
    x, y = grid()
    r = np.hypot(x, y)
    return finish(.81 * gauss(r, .12) + .34 * gauss(r, .335), (255, 255, 255), (.59, .89))


PARTICLES = {
    "fire_ember": fire, "frost_crystal": frost, "water_ripple": water,
    "lightning_arc": lightning, "arcane_rune": rune, "smoke_steam": smoke,
    "prism_star": prism, "soft_glow": glow,
}


def controlled(path):
    """Check the lexical path and each existing component before following links."""
    if ROOT.is_relative_to(Path(r"D:\放置小镇")):
        raise ValueError("Cannot write in the read-only source project")
    path = path.absolute()
    relative = path.relative_to(RUNTIME)
    if not relative.parts or any(p == ".." or p.endswith((" ", ".")) or ":" in p
                                 or Path(p).is_reserved() for p in relative.parts):
        raise ValueError(f"Invalid runtime output path: {path}")
    current = ROOT
    for part in ("", *path.relative_to(ROOT).parts):
        current = current / part
        try:
            info = current.lstat()
        except FileNotFoundError:
            break
        if (stat.S_ISLNK(info.st_mode)
                or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
                or (not stat.S_ISDIR(info.st_mode) and info.st_nlink != 1)):
            raise ValueError(f"Linked runtime path: {current}")
    if path.resolve() != path:
        raise ValueError(f"Runtime path resolves elsewhere: {path}")
    return path


def canonical_in_use():
    manifest = controlled(RUNTIME / "manifest.json")
    if not manifest.exists():
        return False
    # Include source paths as older manifests track the generated PNG as an input.
    data = json.loads(manifest.read_text(encoding="utf-8"))
    return "assets/runtime/vfx_textures/" in json.dumps(data["assets"]).casefold()


def save_png(image, path, *, optimize=False):
    # Never open an existing inode for writing. A failed encode leaves the old PNG intact.
    path = controlled(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    controlled(path)
    temp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    staged = Path(temp.name)
    try:
        with temp:
            image.save(temp, format="PNG", optimize=optimize)
        os.replace(controlled(staged), controlled(path))
    finally:
        controlled(staged).unlink(missing_ok=True)


def check_radius(name, image):
    limits = {"water_ripple": .46, "frost_crystal": .46, "arcane_rune": .44, "prism_star": .48}
    if name in limits:
        y, x = np.nonzero(np.asarray(image.getchannel("A")))
        radius = np.hypot((x + .5) / image.width - .5, (y + .5) / image.height - .5)
        if radius.max() >= limits[name]:
            raise ValueError(f"{name} exceeds its rotation margin")


def contact_sheet(sprites):
    width, side, title = 9 * 256, 256, 42
    sheet = Image.new("RGB", (width, title + side * 3), "#0c0a0f")
    y, x = np.indices((side, width))
    board = np.where((x // 16 + y // 16) % 2 == 0, 89, 132).astype(np.uint8)
    sheet.paste(Image.fromarray(board).convert("RGB"), (0, title + side))
    pen = ImageDraw.Draw(sheet)
    font = ImageFont.load_default(size=17)
    left = 0
    for name, img in sprites.items():
        tile = side * 2 if name == "lightning_arc" else side
        img.thumbnail((tile, side), Image.Resampling.LANCZOS)
        pen.text((left + tile / 2, title * .6), name.replace("_", " ").title(),
                 "#ddcba6", font=font, anchor="mm")
        for row in range(3):
            top = title + side * row + (side - img.height) // 2
            sheet.paste(img, (left, top), img.getchannel("A"))
        left += tile
    region = (0, title + 2 * side, width, title + 3 * side)
    sheet.paste(ImageOps.grayscale(sheet.crop(region)), region)
    return sheet


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", "--out", type=Path)
    proof = parser.add_mutually_exclusive_group()
    proof.add_argument("--contact-sheet", type=Path, default=PROOF)
    proof.add_argument("--no-contact-sheet", action="store_true")
    options = parser.parse_args()
    canonical = RUNTIME / "vfx_textures"
    output = controlled(options.output_dir or canonical)
    if output == canonical:
        if canonical_in_use():
            if options.output_dir:
                parser.error("Cannot replace textures referenced by the active manifest")
            output = controlled(SCRATCH / "vfx_textures")
            print(f"Canonical textures in use, staging in {output}", flush=True)
    elif not output.is_relative_to(SCRATCH):
        parser.error("Texture output must be the canonical directory or under runtime/_scratch")
    if not options.no_contact_sheet and controlled(options.contact_sheet) != PROOF:
        parser.error(f"Contact sheet must be {PROOF}")
    paths = {name: controlled(output / f"vfx_tex_{name}.png") for name in PARTICLES}
    sprites = {}
    for name, renderer in PARTICLES.items():
        image = renderer()
        check_radius(name, image)
        path = paths[name]
        save_png(image, path, optimize=True)
        sprites[name] = image
        print(f"{path.name} {image.width}x{image.height} {path.stat().st_size} B", flush=True)
    if not options.no_contact_sheet:
        save_png(contact_sheet(sprites), PROOF)
        print(f"Contact sheet: {PROOF}")


if __name__ == "__main__":
    main()
