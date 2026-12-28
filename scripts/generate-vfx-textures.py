"""Bake straight-alpha spell particles with 2x supersampling and a three-view proof."""

import argparse
import json
import math
import os
import stat
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps
from scipy.ndimage import gaussian_filter


ROOT = Path(__file__).absolute().parents[1]
RUNTIME = ROOT / "public/assets/runtime"
SCRATCH = RUNTIME / "_scratch"
PROOF = SCRATCH / "vfx_textures_contact_sheet.png"
SIZE = 512
ARC_SIZE = (2 * SIZE, SIZE // 2)
SS = 2
PI = math.pi


def sat(a):
    return np.clip(a, 0, 1)


def smooth(a, b, t):
    u = sat((t - a) / (b - a))
    return u * u * (3 - 2 * u)


def gauss(x, width):
    return np.exp(-.5 * (x / width) ** 2)


def grid(width=SIZE, height=SIZE):
    """Pixel centers in units of half the texture height, including wide ribbons."""
    y, x = np.indices((height * SS, width * SS), dtype=np.float32)
    return ((x + .5) / (height * SS * .5) - width / height,
            1 - (y + .5) / (height * SS * .5))


def blur(mask, radius):
    """Use the same units as grid() so the halo stays proportional at any resolution."""
    h, w = mask.shape
    sigma = radius * h * .5
    d = 1
    while d < 16 and sigma >= 6 * d and h % (2 * d) == 0 and w % (2 * d) == 0:
        d *= 2
    if d == 1:
        return gaussian_filter(mask, sigma, mode="constant")
    mip = mask.reshape(h // d, d, w // d, d).mean((1, 3))
    mip = gaussian_filter(mip, sigma / d, mode="constant")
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
    x = (np.arange(w, dtype=np.float32) + .5) * (2 / w) - 1
    y = (np.arange(h, dtype=np.float32) + .5) * (2 / h) - 1
    alpha = sat(alpha) * smooth(*reversed(feather), np.hypot(x, y[:, None]))

    def resolve(a):
        return a.reshape(h // SS, SS, w // SS, SS).mean((1, 3))

    opacity = resolve(alpha)
    rgba = np.empty((*opacity.shape, 4), dtype=np.uint8)
    for i, plane in enumerate(palette):
        if np.isscalar(plane):
            rgba[:, :, i] = plane
        else:
            # Keep the palette under transparent texels for linear filtering at the edge.
            color = np.divide(resolve(plane * alpha), opacity, out=plane[::SS, ::SS].copy(),
                              where=opacity > 1.e-8)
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


def dust(x, y, accents, elongate=False):
    """Place a few designed glints or rising embers instead of a random speckle field."""
    field = np.zeros_like(x)
    h, w = field.shape
    for cx, cy, size in accents:
        ix, iy = int((cx + w / h) * h / 2), int((1 - cy) * h / 2)
        radius = math.ceil(h * size * 7)
        box = np.s_[max(0, iy - radius):iy + radius, max(0, ix - radius):ix + radius]
        u, v = (x[box] - cx) / size, (y[box] - cy) / size
        if elongate:
            u = u - v * (.35 * cy - .25 * cx)
            v *= .36
        mote = gauss(u, .72) * gauss(v, 1.)
        if not elongate:
            mote += .75 * (gauss(u, .4) * gauss(v, 3.5) + gauss(v, .4) * gauss(u, 3))
        field[box] += mote
    return field


def fire():
    x, y = grid()
    # A continuous curved spine per tongue keeps the tips readable after mip filtering.
    flame = np.full_like(x, -1)
    heat = np.zeros_like(x)

    def tongue(bottom, tip, center, drift, wave, width, phase, intensity):
        t = sat((y - bottom) / (tip - bottom))
        axis = center + drift * t + wave * np.sin(2.2 * PI * t + phase) * np.sin(PI * t)
        radius = width * np.sqrt(t) * (1 - t) ** .98
        depth = radius - np.abs(x - axis) - np.maximum(0, np.maximum(bottom - y, y - tip))
        np.maximum(flame, depth, out=flame)
        body = smooth(-.006, .29 * width + .012, depth) * (.71 + .29 * smooth(0, .24, t))
        np.maximum(heat, intensity * body * (1 - .68 * t), out=heat)

    tongue(-.69, .90, -.07, .23, .169, .76, -.19, .75)
    tongue(-.59, .56, -.12, -.33, -.112, .40, .72, .56)
    tongue(-.57, .39, .105, .305, .135, .44, .17, .55)
    tongue(-.48, .64, .13, .11, .102, .22, .90, .61)
    tongue(-.61, .45, -.038, -.082, .101, .425, .14, 1.16)
    tongue(-.56, .15, .06, .22, .054, .31, .64, .94)
    sparks = dust(x, y, [(-.54, .20, .018), (-.33, .67, .012), (.44, .57, .012),
                         (.56, -.12, .017), (.64, .13, .010), (-.48, -.31, .011)], True)
    solid = smooth(-.004, .005, flame)
    halo = .35 * blur(solid, .038) + .41 * blur(solid, .155)
    core = gauss(x - .047 * np.cos(9 * y), .137) * gauss(y + .22, .265)
    alpha = solid + (1 - solid) * halo + 1.15 * sparks
    heat += .38 * core + .04 * gauss(flame - .011, .008) + .85 * sparks
    return finish(alpha, ramp(heat, [
        (0, "d41d24"), (.15, "ff4629"), (.36, "ff772c"), (.58, "ffae29"),
        (.80, "ffe16f"), (1.03, "fff9c6"), (1.20, "fffef3")]))


def frost():
    x, y = grid()
    r = np.hypot(x, y) / .94
    sector = (np.arctan2(x, y) + PI / 6) % (PI / 3) - PI / 6
    u, v = r * np.sin(sector), r * np.cos(sector)
    q = np.abs(u)
    # A split bevel on each lance and fork catches the key light on opposing faces.
    blade = .086 * np.minimum(sat((v - .05) / .26), sat((.895 - v) / .38)) - q
    main = np.maximum(blade, segment(q, v, (0, 0), (0, .87), .022, .004))
    ridges = gauss(u, .006) * smooth(.887, .82, v)
    facets = smooth(-.003, .002, u)
    # Cut the tip and base against the shaft, reversing the key across the bevel.
    cap = smooth(-.002, .002, v - .53 - 1.6 * q)
    root = smooth(-.002, .002, .32 - v - .9 * q)
    facets = facets + (.94 - 1.62 * facets) * (cap + root)
    for start, dx, slope, width in [(.255, .195, .128, .044), (.42, .208, .152, .04),
                                    (.59, .143, .115, .029)]:
        arm = segment(q, v, (0, start), (dx, start + slope), width, .001)
        centerline = (v - start) - q * slope / dx
        facets = np.where(arm > main, smooth(-.002, .002, centerline), facets)
        ridges = np.maximum(ridges, gauss(centerline, .005) * (arm > main))
        main = np.maximum(main, arm)
    # Open hexagonal tracery around the central jewel, with fine detached crystals.
    hexagon = v * .866 + q * .5
    bridge = .015 - np.abs(hexagon - .213)
    star = segment(q, v, (.0, .354), (.119, .209), .014, .007)
    shard = .036 - np.abs(v - .408) * .62 - np.abs(q - .171)
    main = np.maximum.reduce([main, bridge, star, shard, .119 - v])
    main = np.minimum(main, v + .96 * q - .067)
    main = np.maximum(main, .024 - hexagon)
    solid = smooth(-.002, .002, main)
    edge = gauss(main - .004, .004)
    brilliance = .12 + .45 * facets + .19 * v + .10 * np.cos(13 * v + 6 * q)
    brilliance += .66 * ridges + .72 * edge + .32 * gauss(r, .093)
    motes = dust(x, y, [(-.415, .583, .011), (.435, .58, .009), (.66, -.09, .012),
                         (-.62, -.12, .008), (.29, -.63, .009)])
    mist = .40 * blur(solid, .015) + .27 * blur(solid, .076)
    alpha = solid * (.78 + .22 * sat(brilliance)) + (1 - solid) * mist + motes
    return finish(alpha, ramp(brilliance * solid + .18 * mist + motes, [
        (0, "308aff"), (.21, "48b6fb"), (.48, "72e1ff"), (.72, "b9f3ff"),
        (1., "f9ffff")]), (.825, .914))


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
        light = .5 + .33 * np.cos(phase) + .16 * np.sin(2 * phase + .7)
        echo = .034 + .009 * np.cos(phase - .6)
        crest = gauss(d, .007 + .005 * light) * (.57 + .96 * light)
        reflection = gauss(d + echo, .005) * (.12 + .65 * (1 - light))
        rings += strength * (crest + reflection + .26 * gauss(d + .014, .020))

    # Radial jets rise from a shallow central crater. A second, finer lip
    # follows the inside of each scallop, leaving the impact point open.
    phase = 4 * theta
    bent = theta + .042 * np.sin(phase) - .021 * np.sin(2 * phase)
    lobes = .5 + .5 * np.cos(8 * bent)
    lift = .047 + .018 * np.cos(phase - .6) + .015 * np.cos(2 * phase)
    rim = .127 + lift * lobes ** 2 + .008 * np.sin(phase)
    sheen = .64 + .27 * np.cos(phase + .7) + .17 * np.sin(3 * phase)
    crown = (.60 + .68 * sheen) * gauss(r - rim, .008)
    crown += .68 * sheen * gauss(r - .78 * rim, .005)
    crown += .36 * gauss(r - .89 * rim, .024)
    crown += .58 * gauss(r - .063, .008) * (1 - sheen) + .59 * gauss(r, .027)
    crown += .71 * gauss(r - rim - .018, .012) * lobes ** 5
    spray = np.zeros_like(r)
    for angle, distance, width, length, strength in (
            (.067, .246, .012, .019, 1.1), (.252, .363, .011, .017, .95)):
        # Mirror each small group across the four axes and their diagonals.
        a = np.abs((theta + PI / 4) % (PI / 2) - PI / 4) - angle
        u, v = r * np.sin(a) / width, (r * np.cos(a) - distance) / length
        bead = np.hypot(u, v)
        spray += strength * (.64 * gauss(bead, .81) + .55 * gauss(bead - .76, .22)
                             + .51 * gauss(u + .27, .34) * gauss(v - .26, .38))
    energy = rings + .91 * crown + spray
    halo = .29 * blur(energy, .021) + .25 * blur(energy, .072)
    return finish(energy + halo, ramp(energy + .14 * halo, [
        (0, "2f89f4"), (.4, "50c7ff"), (.79, "98eaff"), (1.24, "f6ffff")
    ]), (.775, .914))


def lightning():
    x, y = grid(*ARC_SIZE)
    h, w = x.shape
    aa = 1 / h
    core = np.zeros_like(x)

    rng = np.random.default_rng(967)

    def trace(nodes, start_width, end_width, gain):
        # The horizontal coordinate runs along the cast. Measure stroke width
        # perpendicular to each segment so steep forks stay as thin as their roots.
        joints = [((2 * u - 1) * w / h, v) for u, v in nodes]
        points = [joints[0]]
        for a, b in zip(joints, joints[1:]):
            dx, dy = b[0] - a[0], b[1] - a[1]
            if math.hypot(dx, dy) > .31:
                t = rng.uniform(.33, .64)
                bend = rng.choice((-.095, .095))
                points.append((a[0] + t * dx - bend * dy, a[1] + t * dy + bend * dx))
            points.append(b)
        widths = np.linspace(start_width, end_width, len(points), dtype=np.float32)
        for i, (a, b) in enumerate(zip(points, points[1:])):
            pad = max(widths[i], widths[i + 1]) + aa
            left = math.floor((min(a[0], b[0]) - pad) * h / 2 + w / 2)
            right = math.ceil((max(a[0], b[0]) + pad) * h / 2 + w / 2)
            top = math.floor((1 - max(a[1], b[1]) - pad) * h / 2)
            bottom = math.ceil((1 - min(a[1], b[1]) + pad) * h / 2)
            box = np.s_[max(0, top):bottom, max(0, left):right]
            depth = segment(x[box], y[box], a, b, widths[i], widths[i + 1])
            np.maximum(core[box], gain * smooth(-aa, aa, depth), out=core[box])

    main = [(.008, .00), (.079, .085), (.111, .034), (.174, .22), (.219, .12),
            (.204, .062), (.284, -.048), (.268, -.126), (.343, -.18), (.397, .15),
            (.43, .097), (.424, .021), (.511, -.148), (.555, -.086), (.625, .219),
            (.651, .116), (.691, .203), (.751, -.11), (.802, -.144), (.819, -.083),
            (.880, .055), (.921, .008), (.992, .00)]
    trace(main, .022, .018, 1.)
    # Place forks at existing joints. Only the longest forks have a secondary split.
    for nodes in [
        [main[3], (.202, .382), (.230, .357), (.266, .61)],
        [main[8], (.332, -.236), (.354, -.267), (.321, -.378), (.38, -.67)],
        [main[9], (.422, .414), (.449, .403), (.445, .526), (.494, .78)],
        [main[12], (.536, -.35), (.561, -.312), (.591, -.568)],
        [main[14], (.665, .405), (.701, .367), (.733, .628)],
        [main[17], (.772, -.37), (.805, -.306), (.842, -.513)],
        [main[20], (.897, .221), (.92, .253)],
    ]:
        trace(nodes, .0135, .001, .92)
    trace([(.422, .414), (.404, .542), (.412, .595), (.394, .72)], .0075, .001, .82)
    trace([(.321, -.378), (.300, -.421), (.306, -.512)], .007, .001, .80)
    trace([(.701, .367), (.724, .301), (.762, .366)], .007, .001, .82)
    corona = blur(core, .023)
    halo = 1.04 * blur(core, .077) + 1.25 * blur(core, .18)
    alpha = core + (1 - core) * (.86 * corona + halo)
    u = (np.arange(w, dtype=np.float32) + .5) / w
    alpha *= smooth(.010, .080, np.minimum(u, 1 - u))
    return finish(alpha, ramp(core + .71 * corona + .38 * halo, [
        (0, "5d28ed"), (.16, "8850fe"), (.40, "b897ff"), (.78, "dfdfff"),
        (1.21, "ffffff")]), (.74, .998))


def rune():
    x, y = grid()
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
    u, v = fold(72)
    etch(line(u, .003) * smooth(.776, .781, v) * smooth(.795, .79, v))
    u, v = fold(36)
    etch(line(np.hypot(u, v - .817), .0058))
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
    # Grazing light glides along the silverwork without eroding its fine strokes.
    key = .5 + .5 * np.cos(3 * angle + .56 + 4 * r)
    glaze = .70 + .30 * key
    hot = ink * (.67 + .33 * glaze)
    haze = .31 * blur(hot, .011) + .21 * blur(hot, .041)
    # The shader supplies the entire hue, including the blue channel.
    silver = 178 + 77 * sat(ink * glaze + .30 * haze)
    return finish(hot + (1 - hot) * haze, (silver,) * 3, (.851, .88))


def smoke():
    x, y = grid()
    u, v = x + .029 * np.cos(8 * y + 3 * x), y + .052 * np.sin(6 * x - 2 * y)
    # Two smooth rolls pull the lit edges of the rising vapour into curls.
    for cx, cy, radius, spin in [(-.31, .32, .191, 4.08), (.34, .135, .164, -3.67),
                                 (.04, -.30, .18, .97)]:
        dx, dy = u - cx, v - cy
        turn = spin * gauss(np.hypot(dx, dy), radius)
        c, s = np.cos(turn), np.sin(turn)
        u, v = cx + dx * c - dy * s, cy + dy * c + dx * s
    body = np.zeros_like(x)
    wisps = np.zeros_like(x)
    t = sat((v + .78) / 1.42)
    for side in (-1, 1):
        axis = side * (.011 + .39 * t + .050 * np.sin(7 * t + .88 * side))
        width = .046 + .165 * t
        across = (u - axis) / width
        body += gauss(across, 1.) * gauss(v + .04, .478)
        body += .45 * gauss(u - .34 * side, .221) * gauss(v - .29 - .063 * side, .209)
        wisps += gauss(across + .62 * side, .24) * gauss(v - .04, .39)
        wisps += .58 * gauss(across - 1.13 * side, .34) * gauss(v - .165, .23)
    density = (.51 * body + .27 * wisps) * smooth(-.82, -.47, y)
    return finish(density, ramp(.28 + .24 * body + .37 * wisps + .29 * y, [
        (0, "738bb0"), (.54, "b1cfeb"), (1, "e0f6ff")]), (.60, .91))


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
    spark = dust(x, y, [(-.49, .27, .014), (.20, .54, .011), (.54, -.17, .012),
                         (-.23, -.53, .010), (-.58, -.15, .007)])
    fire = facets + beams + spark + 1.23 * gauss(r, .074)
    halo = .39 * blur(fire, .031) + .31 * blur(fire, .102) + .21 * gauss(r, .31)
    alpha = sat(fire + halo + .73 * np.abs(chroma))

    def color():
        gold = ramp(fire + .27 * halo, [(0, "9043b1"), (.46, "f6d783"), (2.27, "ffffff")])
        for base, cyan, violet in zip(gold, (135, 231, 255), (201, 109, 255)):
            split = sat(np.abs(chroma) * 1.4) * smooth(1.55, .30, fire)
            yield base + (np.where(chroma > 0, cyan, violet) - base) * split

    return finish(alpha, color(), (.78, .947))


def glow():
    x, y = grid()
    r = np.hypot(x, y)
    light = .48 * gauss(r, .081) + .34 * gauss(r, .17) + .18 * gauss(r, .37)
    return finish(light, (255, 255, 255), (.63, .95))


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
    side, title = SIZE // 2, 42
    width = 9 * side
    sheet = Image.new("RGB", (width, title + side * 3), "#0c0a0f")
    y, x = np.indices((side, width))
    board = np.where((x // 16 + y // 16) % 2 == 0, 89, 132).astype(np.uint8)
    sheet.paste(Image.fromarray(board).convert("RGB"), (0, title + side))
    pen = ImageDraw.Draw(sheet)
    font = ImageFont.load_default(size=17)
    left = 0
    for name, img in sprites.items():
        tile = side * 2 if name == "lightning_arc" else side
        img = ImageOps.contain(img, (tile, side), method=Image.Resampling.LANCZOS)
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
