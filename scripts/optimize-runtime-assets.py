"""Build and verify immutable runtime releases. Run with system Python."""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import os
import posixpath
import re
import secrets
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

import numpy as np
from PIL import Image, ImageCms, JpegImagePlugin
from scipy.spatial import cKDTree
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

ROOT = Path(__file__).absolute().parents[1]
PUBLIC = ROOT / "public"
ASSETS = PUBLIC / "assets"
RUNTIME = ASSETS / "runtime"
MANIFEST = RUNTIME / "manifest.json"
SCRATCH = RUNTIME / "_scratch"
VERSIONS = RUNTIME / "versions"
GENERATOR = ROOT / "scripts/generate-vfx-textures.py"
CATALOG = ROOT / "src/data/assets.ts"
BLENDER = Path(r"C:\Program Files\Blender Foundation\Blender 5.3\blender.exe")
FFMPEG = shutil.which("ffmpeg") or (
    r"C:\Users\Administrator\AppData\Local\Microsoft\WinGet\Packages"
    r"\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\ffmpeg-9.1-full_build\bin\ffmpeg.exe"
)
VERSION = "2.1.0"
WELD = 1e-7
STATIC = {"enemy": (6500, 1024), "boss": (14000, 1024), "part": (10000, 1024)}
BASE_COLOR_JPEG = dict(quality=92, subsampling=0, optimize=True)
STATIC_ENV_INTENSITY = 1.05
VFX = "blossom_canopy breath_cone dome_shield pillar_vortex shock_crown slash_crescent thrust_lance".split()
PARTICLES = {
    "fire_ember": (512, 512), "frost_crystal": (512, 512), "water_ripple": (512, 512),
    "lightning_arc": (1024, 256), "arcane_rune": (512, 512), "smoke_steam": (512, 512),
    "prism_star": (512, 512), "soft_glow": (512, 512),
}
SPRITES = {f"vfx_tex_{name}.png": size for name, size in PARTICLES.items()}
AAC = ["-vn", "-c:a", "aac", "-profile:a", "aac_low", "-b:a", "128k", "-movflags", "+faststart"]


def require(ok, message):
    if not ok:
        raise ValueError(message)


def checked(path, base=RUNTIME):
    """Check every existing ancestor, including reparse points whose target is still in-tree."""
    require(path.is_absolute() and base.is_relative_to(ROOT) and path.is_relative_to(base),
            f"path outside {base}: {path}")
    require(not ROOT.is_relative_to(Path(r"D:\放置小镇")), "read-only source project")
    current = Path(path.anchor)
    for name in path.parts[1:]:
        require(name not in (".", "..") and name == name.rstrip(" .") and ":" not in name and not Path(name).is_reserved(),
                f"noncanonical path: {path}")
        current /= name
        try:
            info = current.lstat()
        except FileNotFoundError:
            continue
        require(not stat.S_ISLNK(info.st_mode) and
                not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT,
                f"link or reparse point: {current}")
        if current == path and stat.S_ISREG(info.st_mode) and base == RUNTIME:
            require(info.st_nlink == 1, f"hard-linked runtime file: {path}")
    require(path.resolve() == path, f"redirected path: {path}")
    return path


def tree_files(directory, base=RUNTIME):
    def fail(error):
        raise error

    for folder, children, filenames in os.walk(checked(directory, base), onerror=fail):
        for name in children:
            checked(Path(folder) / name, base)
        for name in filenames:
            yield checked(Path(folder) / name, base)


def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def encode(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def digest(obj):
    return hashlib.sha256(encode(obj)).hexdigest()


def run(command):
    result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(f"{command[0]} exited {result.returncode}\n{result.stdout[-2000:]}\n{result.stderr[-2000:]}")


class Glb:
    """The project uses self-contained GLB 2.0 with one indexed triangle primitive."""

    def __init__(self, path):
        data = path.read_bytes()
        magic, version, length, n, tag = struct.unpack_from("<4sIII4s", data)
        require((magic, version, length, tag) == (b"glTF", 2, len(data), b"JSON"), f"GLB header: {path}")
        self.doc = g = json.loads(data[20:20+n])
        size, tag = struct.unpack_from("<I4s", data, 20+n)
        self.bin = data[28+n:]
        require(tag == b"BIN\0" and len(self.bin) == size and len(g["buffers"]) == 1
                and "uri" not in g["buffers"][0] and 0 <= size - g["buffers"][0]["byteLength"] < 4,
                f"GLB buffer: {path}")
        require(len(g["meshes"]) == len(g["meshes"][0]["primitives"]) == 1, f"mesh count: {path}")
        self.prim = g["meshes"][0]["primitives"][0]
        require(self.prim.get("mode", 4) == 4, f"triangle mode: {path}")
        for v in g["bufferViews"]:
            start = v.get("byteOffset", 0)
            require(v["buffer"] == 0 and 0 <= start < start + v["byteLength"] <= g["buffers"][0]["byteLength"],
                    f"view range: {path}")
        for image in g.get("images", []):
            require("uri" not in image and "bufferView" in image, f"external image: {path}")
        self.attrs = self.prim["attributes"]
        self.pos = self.attr("POSITION", 3)
        self.uv = self.attr("TEXCOORD_0", 2)
        self.normal = self.attr("NORMAL", 3)
        ii = self.access(self.prim["indices"], "SCALAR").ravel()
        require(ii.dtype.kind == "u" and len(ii) % 3 == 0 and ii.max() < len(self.pos), f"indices: {path}")
        self.tris = ii.astype(np.int32).reshape(-1, 3)
        pa = g["accessors"][self.attrs["POSITION"]]
        require(np.allclose(self.pos.min(0), pa["min"], atol=1e-6) and
                np.allclose(self.pos.max(0), pa["max"], atol=1e-6) and np.all(np.ptp(self.pos, axis=0) > 0),
                f"invalid bounds: {path}")

    def access(self, index, kind):
        a = self.doc["accessors"][index]
        v = self.doc["bufferViews"][a["bufferView"]]
        dtype = np.dtype({5121: "u1", 5123: "<u2", 5125: "<u4", 5126: "<f4"}[a["componentType"]])
        width = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[kind]
        step = dtype.itemsize * width
        stride = v.get("byteStride", step)
        offset = a.get("byteOffset", 0)
        count = a["count"]
        require(a["type"] == kind and "sparse" not in a and stride >= step and count > 0 and
                offset >= 0 and offset + (count-1)*stride + step <= v["byteLength"], "accessor layout")
        return np.ndarray((count, width), dtype, self.bin, v.get("byteOffset", 0) + offset,
                          strides=(stride, dtype.itemsize))

    def attr(self, key, width):
        arr = self.access(self.attrs[key], f"VEC{width}")
        require(np.isfinite(arr).all() and (key == "POSITION" or len(arr) == len(self.pos)),
                f"{key} invalid or incomplete")
        return arr

    def image(self, ref):
        require(ref.get("texCoord", 0) == 0 and "extensions" not in ref, "unexpected texture coordinates")
        image = self.doc["images"][self.doc["textures"][ref["index"]]["source"]]
        v = self.doc["bufferViews"][image["bufferView"]]
        start = v.get("byteOffset", 0)
        im = Image.open(io.BytesIO(self.bin[start:start+v["byteLength"]]))
        require(image["mimeType"] == Image.MIME[im.format], "incorrect MIME type")
        return im

    def save(self, path, payload):
        self.doc["buffers"] = [{"byteLength": len(payload)}]
        obj = encode(self.doc)
        obj += b" " * (-len(obj) % 4)
        payload += b"\0" * (-len(payload) % 4)
        checked(path).write_bytes(struct.pack("<4sIII4s", b"glTF", 2, 28+len(obj)+len(payload), len(obj), b"JSON")
                         + obj + struct.pack("<I4s", len(payload), b"BIN\0") + payload)

    def geometry_only(self, path):
        # The synchronized static GLBs store all vertex and index data before the three image views.
        g = self.doc
        views = {a["bufferView"] for a in g["accessors"]}
        require(views == set(range(len(views))) and len(views) == 4, "unexpected geometry layout")
        g["bufferViews"] = g["bufferViews"][:len(views)]
        end = max(v.get("byteOffset", 0) + v["byteLength"] for v in g["bufferViews"])
        for key in ("textures", "materials", "images", "samplers"):
            g.pop(key, None)
        del self.prim["material"]
        self.save(path, self.bin[:end])

    def embed(self, path, jpeg, pbr):
        g = self.doc
        require(not g.get("images") and not g.get("materials"), "geometry export retained materials")
        payload = self.bin
        g["images"] = [{"bufferView": len(g["bufferViews"]), "mimeType": "image/jpeg"}]
        g["bufferViews"].append({"buffer": 0, "byteOffset": len(payload), "byteLength": len(jpeg)})
        g["textures"] = [{"source": 0}]
        g["materials"] = [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0},
                           "metallicFactor": pbr["metallicFactor"], "roughnessFactor": pbr["roughnessFactor"]},
                           "extras": {"envMapIntensity": pbr["envMapIntensity"]}}]
        self.prim["material"] = 0
        self.save(path, payload + jpeg)


def faces(glb):
    a, b, c = glb.pos.astype(np.float64)[glb.tris].transpose(1, 0, 2)
    return np.cross(b-a, c-a)


def topology(glb):
    pairs = cKDTree(glb.pos).query_pairs(WELD, output_type="ndarray")
    links = coo_matrix((np.ones(len(pairs)), pairs.T), shape=(len(glb.pos),)*2)
    n, welded = connected_components(links, directed=False)
    t = welded[glb.tris]
    directed = np.vstack([t[:, [0, 1]], t[:, [1, 2]], t[:, [2, 0]]])
    _, counts = np.unique(np.sort(directed, axis=1), axis=0, return_counts=True)
    same = len(directed) - len(np.unique(directed, axis=0))
    u, v, w = glb.uv.astype(np.float64)[glb.tris].transpose(1, 0, 2)
    du, dv = v-u, w-u
    uv_area = du[:, 0]*dv[:, 1] - du[:, 1]*dv[:, 0]
    # UV and normal splits must not create separate shells. Reconstruct the same
    # welded geometry used to check winding and measure signed volume per shell.
    graph = coo_matrix((np.ones(len(directed)), directed.T), shape=(n, n))
    _, components = connected_components(graph, directed=False)
    labels = components[t[:, 0]]
    _, shell = np.unique(labels, return_inverse=True)
    vertices = np.zeros((n, 3))
    np.add.at(vertices, welded, glb.pos)
    vertices /= np.bincount(welded)[:, None]
    a, b, c = vertices[t].transpose(1, 0, 2)
    cross = np.cross(b-a, c-a)
    lengths = np.linalg.norm(cross, axis=1)
    unit = cross / np.maximum(lengths[:, None], 1e-30)
    dots = np.einsum("ij,ikj->ik", unit, glb.normal[glb.tris])
    mean = dots.mean(axis=1)
    volume6 = np.bincount(shell, weights=np.einsum("ij,ij->i", a, cross))
    alignment = np.bincount(shell, weights=mean * lengths)
    return {"boundaryEdges": int((counts == 1).sum()), "nonManifoldEdges": int((counts > 2).sum()),
            "zeroAreaFaces": int((lengths <= 1e-14).sum()),
            "zeroAreaUV": int((np.abs(uv_area) <= 1e-14).sum()), "duplicateDirectedEdges": same,
            "inverted_components": int((volume6 <= 0).sum()),
            "misaligned_normal_components": int((alignment <= 0).sum()),
            "negative_normal_corners": int((dots < 0).sum()),
            "negative_mean_normal_triangles": int((mean < 0).sum()),
            "fully_inverted_triangles": int((dots.max(axis=1) < 0).sum())}


def source_material(glb, side):
    g = glb.doc
    require(len(g["nodes"]) == 1 and g["scenes"][g["scene"]]["nodes"] == [0] and
            g["nodes"][0]["mesh"] == 0 and not g.get("skins") and not g.get("animations") and
            not set(g["nodes"][0]).intersection(("matrix", "scale", "rotation", "skin", "children")) and
            np.isfinite(np.array(g["nodes"][0].get("translation", [0]*3)).reshape(3)).all(),
            "unexpected static mesh transform or rig")
    mat = g["materials"][glb.prim["material"]]
    p = mat["pbrMetallicRoughness"]
    refs = [p["baseColorTexture"], mat["normalTexture"], p["metallicRoughnessTexture"]]
    require(mat.get("alphaMode", "OPAQUE") == "OPAQUE" and "occlusionTexture" not in mat and
            len(g["images"]) == len({g["textures"][ref["index"]]["source"] for ref in refs}) == 3,
            "unexpected material or image roles")
    glb.image(refs[1]).verify()
    base = glb.image(refs[0])
    require(base.mode == "RGB", "nonopaque base color")
    if profile := base.info.get("icc_profile"):
        base = ImageCms.profileToProfile(base, ImageCms.ImageCmsProfile(io.BytesIO(profile)),
                                        ImageCms.createProfile("sRGB"), outputMode="RGB")
    stream = io.BytesIO()
    base.resize((side, side), Image.Resampling.LANCZOS).save(stream, "JPEG", **BASE_COLOR_JPEG)

    # Three symmetric quadrature points per visible surface triangle. glTF uses top-left UVs.
    orm = np.asarray(glb.image(refs[2]).convert("RGB"))
    uv = glb.uv.astype(np.float64)[glb.tris]
    weight = np.linalg.norm(faces(glb), axis=1)
    points = (uv + uv.mean(axis=1, keepdims=True)) * 0.5
    h, w = orm.shape[:2]
    x = np.clip((points[:, :, 0]*w).astype(int), 0, w-1)
    y = np.clip((points[:, :, 1]*h).astype(int), 0, h-1)
    if weight.sum():
        rough, metal = np.average(orm[y, x, 1:3].mean(axis=1), axis=0, weights=weight) / 255
        metal *= p.get("metallicFactor", 1)
        rough *= p.get("roughnessFactor", 1)
    else:
        metal, rough = 0.02, 0.72
    return stream.getvalue(), {"metallicFactor": round(float(np.clip(metal, 0, .25)), 6),
                               "roughnessFactor": round(float(np.clip(rough, .25, 1)), 6),
                               "envMapIntensity": STATIC_ENV_INTENSITY}


# Standalone Blender Python. No dependency on the system interpreter or its image packages.
GEOMETRY = r"""
import sys
import bpy
import bmesh

src, dst, target, tolerance = sys.argv[sys.argv.index("--")+1:]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src, merge_vertices=False, import_shading='NORMALS')
obj, = [o for o in bpy.context.scene.objects if o.type == 'MESH']
bpy.context.view_layer.objects.active = obj
obj.select_set(True)
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
mesh = obj.data
bm = bmesh.new()
bm.from_mesh(mesh)
bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=float(tolerance))
bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
bm.to_mesh(mesh)
bm.free()
mesh.update()
modifier = obj.modifiers.new("Surface reduction", 'DECIMATE')
modifier.decimate_type = 'COLLAPSE'
modifier.use_collapse_triangulate = True
modifier.ratio = min(1.0, int(target) / len(mesh.polygons))
bpy.ops.object.modifier_apply(modifier=modifier.name)
mesh = obj.data
if not mesh.uv_layers or not mesh.polygons:
    raise ValueError("missing UVs or triangles")
# Collapse can change both the winding and the adjacent smooth-normal fans.
if mesh.has_custom_normals:
    bpy.ops.mesh.customdata_custom_splitnormals_clear()
bm = bmesh.new()
bm.from_mesh(mesh)
bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
# Rebuild continuous shading across welded UV seams without merging loop UVs.
for face in bm.faces:
    face.smooth = True
for edge in bm.edges:
    edge.smooth = True
bm.to_mesh(mesh)
bm.free()
# Blender Z is glTF Y. Bake only the vertical correction, leaving XZ anchors intact.
floor = min(v.co.z for v in mesh.vertices)
for v in mesh.vertices:
    v.co.z -= floor
mesh.update()
# Splitting a smooth fan changes the reference frame for its neighbours.
# Re-read the encoded normals and leave a small margin for GLB quantization.
for _ in range(3):
    normals = [corner.vector.copy() for corner in mesh.corner_normals]
    changed = False
    for face in mesh.polygons:
        for index in face.loop_indices:
            normal = normals[index]
            dot = normal.dot(face.normal)
            if dot < 0.002:
                normals[index] = (normal + (0.5 - dot) * face.normal).normalized()
                changed = True
    if not changed:
        break
    mesh.normals_split_custom_set(normals)
    mesh.update()
bpy.ops.export_scene.gltf(filepath=dst, export_format='GLB', export_yup=True,
    use_selection=True, export_materials='NONE', export_texcoords=True,
    export_normals=True, export_animations=False, export_skins=False)
"""


def optimize(src, dst, role, scratch):
    target, side = STATIC[role]
    raw = Glb(src)
    jpeg, pbr = source_material(raw, side)
    before, after = (scratch / (src.stem + s) for s in (".input.glb", ".output.glb"))
    raw.geometry_only(before)
    run([BLENDER, "--background", "--factory-startup", "--python-exit-code", "1",
         "--python", checked(scratch / "geometry.py"), "--", before, checked(after), str(target), str(WELD)])
    output = Glb(after)
    output.embed(dst, jpeg, pbr)
    return pbr



def model_info(path, role):
    mesh = Glb(path)
    g = mesh.doc
    bbox = {"min": mesh.pos.min(0).tolist(), "max": mesh.pos.max(0).tolist()}
    info = {"bbox": bbox, "triangleCount": len(mesh.tris), "pivot": "original"}
    if role == "vfx":
        colors = mesh.attr("COLOR_0", 4)
        require(not colors[:, 2].any() and colors[:, 3].max() > 0, f"invalid VFX mask: {path}")
        info["pivot"] = "original -Z"
    elif role in ("hero", "pet"):
        require(g.get("skins") and any("skin" in n for n in g["nodes"]) and
                {"JOINTS_0", "WEIGHTS_0"} <= mesh.attrs.keys(), f"missing rig: {path}")
        info["textureSize"] = list(mesh.image({"index": 0}).size)
    else:
        target, side = STATIC[role]
        require(len(g["nodes"]) == 1 and g["nodes"][0]["mesh"] == 0 and
                not ({"matrix", "translation", "rotation", "scale", "skin"} & g["nodes"][0].keys()) and
                g["scenes"][g["scene"]]["nodes"] == [0] and not g.get("skins"), f"transform: {path}")
        require(abs(bbox["min"][1]) <= .0001 and abs(len(mesh.tris)-target) <= target * .05,
                f"floor or triangle budget: {path}")
        require(np.allclose(np.linalg.norm(mesh.normal, axis=1), 1, atol=.001), f"non-unit normal: {path}")
        counts = topology(mesh)
        require(not any(counts.values()), f"welded topology: {path.name} {counts}")
        require(len(g["images"]) == len(g["textures"]) == len(g["materials"]) == 1 and
                mesh.prim["material"] == 0 and g["textures"][0]["source"] == 0, f"image references: {path}")
        mat = g["materials"][0]
        p = mat["pbrMetallicRoughness"]
        require("normalTexture" not in mat and "occlusionTexture" not in mat and
                "metallicRoughnessTexture" not in p and p["baseColorTexture"]["index"] == 0 and
                mat.get("alphaMode", "OPAQUE") == "OPAQUE", f"unexpected texture: {path}")
        base = mesh.image(p["baseColorTexture"])
        require(base.size == (side, side) and base.format == "JPEG" and base.mode == "RGB" and
                JpegImagePlugin.get_sampling(base) == BASE_COLOR_JPEG["subsampling"],
                f"base color size, format or chroma sampling: {path}")
        base.load()
        pbr = {"metallicFactor": p["metallicFactor"], "roughnessFactor": p["roughnessFactor"],
               "envMapIntensity": mat["extras"]["envMapIntensity"]}
        require(0 <= pbr["metallicFactor"] <= .25 and .25 <= pbr["roughnessFactor"] <= 1 and
                pbr["envMapIntensity"] == STATIC_ENV_INTENSITY, f"material calibration: {path}")
        info.update(pivot="minY=0", textureSize=list(base.size), pbr=pbr, topology=counts)
    return info


def sprite_info(path):
    with Image.open(path) as im:
        require(im.format == "PNG" and im.mode == "RGBA" and im.size == SPRITES[path.name],
                f"particle dimensions or format: {path}")
        rgba = np.asarray(im)
        alpha = rgba[:, :, 3]
        border = max(int(alpha[[0, -1], :].max()), int(alpha[:, [0, -1]].max()))
        require(border == 0 and alpha.max() > 0, f"particle alpha: {path} border={border}")
        info = {"textureSize": list(im.size), "borderAlphaMax": border}
        radius = {"water_ripple": .46, "frost_crystal": .46, "arcane_rune": .48,
                  "prism_star": .48}.get(path.stem.removeprefix("vfx_tex_"))
        if radius:
            y, x = np.ogrid[:im.height, :im.width]
            r = np.hypot((x + .5) / im.width - .5, (y + .5) / im.height - .5)
            outside = int(alpha[r >= radius].max())
            require(outside == 0, f"particle exceeds r={radius}: {path}")
            info.update(fadeRadius=radius, outerAlphaMax=outside)
        if path.stem == "vfx_tex_arcane_rune":
            x0, y0, x1, y1 = im.getchannel("A").getbbox()
            margin = min(x0, y0, im.width-x1, im.height-y1)
            require(margin >= .06 * im.width, "rune diamond margin below 6%")
            require(np.ptp(rgba[alpha > 0, :3], axis=1).max() <= 8, "rune is not neutral")
            info["marginPixels"] = margin
        return info


def file_info(path, role):
    if path.suffix == ".glb":
        return model_info(path, role)
    if role == "particle":
        return sprite_info(path)
    if path.suffix == ".png":
        with Image.open(path) as im:
            im.verify()
            return {"textureSize": list(im.size)}
    if path.suffix == ".svg":
        check_text(path.read_text(encoding="utf-8"), path)
    return {}


def audio_sources():
    # Accept only literal arrays. A changed declaration must not silently shrink the release.
    source = checked(CATALOG, ROOT).read_text(encoding="utf-8")
    for name, prefix in (("AUDIO_TRACK_IDS", "bgm|amb"), ("AUDIO_SFX_IDS", "jingle|sfx")):
        arrays = re.findall(rf"^\s*export\s+const\s+{name}\s*=\s*\[([^\]]*)\]\s*(?:as\s+const)?\s*;?\s*$",
                            source, re.MULTILINE)
        require(len(arrays) == 1, f"expected one literal {name} array in {CATALOG}")
        for token in arrays[0].strip().removesuffix(",").split(","):
            match = re.fullmatch(rf"""(['"])((?:{prefix})_[a-z0-9_-]+)\1""", token.strip())
            require(match, f"invalid or empty {name} entry: {token!r}")
            path = checked(ASSETS / "audio" / f"{match[2]}.ogg", ASSETS)
            require(path.is_file() and path.stat().st_size, f"missing or empty audio source: {path}")
            yield path


def inventory():
    # A filename is never taken from an old runtime manifest or the upstream sync index.
    files = {}
    def add(role, names, expected=None):
        names = sorted(names)
        if expected is not None:
            require(len(names) == expected, f"{role}: expected {expected}, found {len(names)}")
        for path in names:
            checked(path, ASSETS)
            key = f"portrait-{path.stem}" if role == "portrait" else path.stem
            require(key not in files, f"duplicate assetId: {key}")
            files[key] = (role, path)

    models = ASSETS / "models"
    add("enemy", (models / "enemies").glob("enemy-*.glb"), 9)
    add("boss", (models / "bosses").glob("enemy-*.glb"), 4)
    add("part", (models / "bosses").glob("part-*.glb"), 6)
    add("hero", [models / "heroes/hero-4.glb"])
    add("pet", [models / f"pets/pet-{i}.glb" for i in range(6)])
    add("vfx", [models / f"vfx/vfx_{name}.glb" for name in VFX])
    portraits = ASSETS / "portraits"
    add("portrait", [portraits / "hero-4.png", *portraits.glob("boss_*.png")], 5)
    for folder, role in [("equipment", "equipment"), ("icons", "icon")]:
        add(role, (p for p in (ASSETS / folder).rglob("*") if p.suffix.lower() in {".png", ".svg"}))
    add("audio", audio_sources())
    add("particle", [RUNTIME / "vfx_textures" / name for name in SPRITES])
    return files


def parameters(role):
    params = {"optimizer": VERSION, "role": role}
    if role in STATIC:
        target, side = STATIC[role]
        params.update(triangles=target, weld=WELD, geometry=digest(GEOMETRY), blender="5.3",
                      baseColor=["sRGB", "Lanczos", side, "JPEG", BASE_COLOR_JPEG],
                      pbr=["area-quadrature-3", .25, .72, STATIC_ENV_INTENSITY])
    if role == "audio":
        params["aac"] = AAC
    if role == "particle":
        params["generator"] = sha(GENERATOR)
        params["dimensions"] = PARTICLES
    return digest(params)


def check_text(content, path):
    rules = {
        "U+00B7": chr(183) + r"|\\u0{2}b7|\\xb7|&#(?:183|x0*b7);|&middot;",
        "debug global": r"__DARK_SANCTUM__",
        "bundled font": r"\.ttf\b",
        "unused hero": r"cutin_hero_[0-5](?!\d)|hero[-_][01235]\.(?:glb|png|webp|jpg)|assets/(?:models/heroes|portraits)/hero[-_][01235](?!\d)",
    }
    findings = [f"{label} x{len(matches)}" for label, pattern in rules.items()
                if (matches := re.findall(pattern, content, re.I))]
    require(not findings, f"{path}: {', '.join(findings)}")


def file_record(path, url, codec):
    return {"url": url, "codec": codec, "sha256": sha(path), "byteLength": path.stat().st_size}


def audio_info(ogg, url):
    m4a = checked(ogg.with_suffix(".m4a"))
    with ogg.open("rb") as f:
        header = f.read(64)
    data = m4a.read_bytes()
    require(header.startswith(b"OggS") and b"\x01vorbis" in header, f"invalid Ogg Vorbis: {ogg}")
    require(data[4:8] == b"ftyp" and b"mp4a" in data and 0 < data.find(b"moov") < data.find(b"mdat"),
            f"invalid AAC/faststart: {m4a}")
    return {"ogg": file_record(ogg, url, "vorbis"),
            "m4a": file_record(m4a, url[:-4]+".m4a", "mp4a.40.2")}


def relative(src, role):
    return src.relative_to(RUNTIME if role == "particle" else ASSETS).as_posix()


def entry(asset_id, role, src, dest, url):
    # Generated PNGs have no external source image. Bind their provenance to
    # the generator, never to mutable standalone previews in vfx_textures.
    if role == "particle":
        src = GENERATOR
    item = {"assetId": asset_id, "role": role, "optimizerVersion": VERSION, "parametersHash": parameters(role),
            "sourcePath": src.relative_to(ROOT if role == "particle" else PUBLIC).as_posix(), "sourceSha256": sha(src),
            "runtimePath": url, "runtimeSha256": sha(dest), "byteLength": dest.stat().st_size,
            "triangleCount": None, "bbox": None, "pivot": None, "textureSize": None, "pbr": None, "variants": {}}
    require(item["byteLength"] > 0, f"empty asset: {dest}")
    if role in STATIC:
        require(item["sourceSha256"] != item["runtimeSha256"], f"raw mesh: {dest}")
    elif role != "particle":
        require(item["sourceSha256"] == item["runtimeSha256"], f"pass-through mismatch: {dest}")
    if role == "audio":
        item["variants"] = audio_info(dest, url)
    item.update(file_info(dest, role))
    return item


def release_id(items, nonce):
    require(isinstance(nonce, str) and re.fullmatch("[0-9a-f]{32}", nonce), "invalid release nonce")
    return digest([nonce, [(i["assetId"], i["parametersHash"], i["sourceSha256"], i["runtimeSha256"],
                           i["variants"].get("m4a", {}).get("sha256")) for i in items]])[:20]


def verify(manifest, directory=None):
    files = inventory()
    items = manifest["assets"]
    version = manifest["release"]
    require(manifest["optimizerVersion"] == VERSION and version == release_id(items, manifest["releaseNonce"]),
            "wrong version or release")
    require([i["assetId"] for i in items] == list(files), "inventory mismatch, duplicate or missing assetId")
    require(set(manifest) == {"optimizerVersion", "release", "releaseNonce", "assets"}, "unknown manifest fields")
    check_text(encode(manifest).decode(), "manifest.json")
    directory = checked(directory or VERSIONS / version)
    expected_paths = set()
    for item in items:
        key = item["assetId"]
        role, src = files[key]
        rel = relative(src, role)
        dest = directory / rel
        url = f"assets/runtime/versions/{version}/{rel}"
        expected = entry(key, role, src, checked(dest), url)
        require(expected == item, f"hash, path or metadata mismatch: {key}")
        expected_paths.add(dest)
        if role == "audio":
            expected_paths.add(checked(dest.with_suffix(".m4a")))
    require(expected_paths == set(tree_files(directory)), "runtime dependency closure")
    return expected_paths



def previous_entries():
    if not checked(MANIFEST).exists():
        return {}
    old = json.loads(MANIFEST.read_bytes())
    if old["optimizerVersion"] != VERSION:
        return {}
    require(re.fullmatch("[0-9a-f]{20}", old["release"]), "invalid previous release ID")
    prefix = f"assets/runtime/versions/{old['release']}/"
    return {item["assetId"]: item for item in old["assets"] if item["runtimePath"].startswith(prefix)}


def cached_file(item, role, src):
    if (not item or item["role"] != role or item["parametersHash"] != parameters(role)
            or item["sourceSha256"] != sha(GENERATOR if role == "particle" else src)):
        return None
    rel = relative(src, role)
    url = item["runtimePath"]
    if not re.fullmatch(r"assets/runtime/versions/[0-9a-f]{20}/" + re.escape(rel), url):
        return None
    path = PUBLIC / url
    expected = item["runtimeSha256"]
    if role == "audio":
        path = path.with_suffix(".m4a")
        expected = item["variants"]["m4a"]["sha256"]
    if checked(path).is_file() and sha(path) == expected:
        return path
    return None


def inherit_acl(path):
    tool = shutil.which("icacls") if os.name == "nt" else None
    if not tool:
        return
    checked(path)
    try:
        args = [tool, str(path), "/reset", "/Q"]
        if path.is_dir():
            args += ["/T", "/C"]
        result = subprocess.run(args, capture_output=True, timeout=30)
        if result.returncode:
            print(f"ACL inheritance unavailable for {path.name} (exit {result.returncode})", file=sys.stderr)
    except (OSError, subprocess.TimeoutExpired) as exc:
        print(f"ACL inheritance unavailable: {exc}", file=sys.stderr)


def promote_manifest(pending):
    delays = (0, .05, .1, .2, .4, .8, 1.6)
    for attempt, delay in enumerate(delays):
        if delay:
            time.sleep(delay)
        checked(pending)
        checked(MANIFEST)
        try:
            os.replace(pending, MANIFEST)
            return
        except OSError as exc:
            if attempt == len(delays)-1 or getattr(exc, "winerror", None) not in (5, 32, 33):
                raise


def build(rebuild_textures):
    checked(SCRATCH).mkdir(parents=True, exist_ok=True)
    checked(VERSIONS).mkdir(exist_ok=True)
    previous = previous_entries()
    files = inventory()
    with tempfile.TemporaryDirectory(prefix="build-", dir=checked(SCRATCH)) as folder:
        scratch = checked(Path(folder))
        stage = checked(scratch / "payload")
        checked(scratch / "geometry.py").write_text(GEOMETRY, encoding="utf-8")
        sprites = {key: cached_file(previous.get(key), role, src)
                   for key, (role, src) in files.items() if role == "particle"}
        if rebuild_textures or not all(sprites.values()) or not checked(SCRATCH / "vfx_textures_contact_sheet.png").is_file():
            particles = checked(scratch / "vfx_textures")
            run([sys.executable, "-B", "-X", "utf8", GENERATOR, "--output-dir", particles])
            sprites = {key: checked(particles / files[key][1].name) for key in sprites}

        def prepare(key):
            role, src = files[key]
            rel = relative(src, role)
            dst = checked(stage / rel)
            dst.parent.mkdir(exist_ok=True, parents=True)
            if role == "particle":
                src = sprites[key]
            cached = cached_file(previous.get(key), role, src) if role in STATIC or role == "audio" else None
            try:
                if role in STATIC:
                    if cached:
                        shutil.copyfile(cached, checked(dst))
                    else:
                        pbr = optimize(src, dst, role, scratch)
                        require(model_info(dst, role)["pbr"] == pbr, f"PBR readback: {key}")
                else:
                    shutil.copyfile(src, checked(dst))
                    if role == "audio":
                        fallback = checked(dst.with_suffix(".m4a"))
                        if cached:
                            shutil.copyfile(cached, fallback)
                        else:
                            run([FFMPEG, "-nostdin", "-i", dst, *AAC, fallback])
                result = entry(key, role, src, dst, rel)
                return result, bool(cached)
            except Exception as exc:
                raise ValueError(f"{key}: {exc}") from exc

        # Bound concurrent 4096px decodes and Blender processes, keeping output order deterministic.
        with ThreadPoolExecutor(max_workers=2) as pool:
            prepared = list(pool.map(prepare, files))
        items = [item for item, _ in prepared]
        nonce = secrets.token_hex(16)
        version = release_id(items, nonce)
        prefix = f"assets/runtime/versions/{version}/"
        for item in items:
            item["runtimePath"] = prefix + item["runtimePath"]
            for variant in item["variants"].values():
                variant["url"] = prefix + variant["url"]
        manifest = {"optimizerVersion": VERSION, "release": version, "releaseNonce": nonce, "assets": items}
        pending = checked(scratch / "manifest.json")
        pending.write_bytes((json.dumps(manifest, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode())
        verify(json.loads(pending.read_bytes()), stage)
        # A release is never repaired in place. Even identical rebuilds use a
        # fresh namespace, so the active manifest remains usable on any failure.
        published = checked(VERSIONS / version)
        require(not published.exists(), f"immutable release already exists: {version}")
        checked(stage).rename(published)
        inherit_acl(published)
        inherit_acl(pending)
        verify(manifest)
        require(json.loads(checked(pending).read_bytes()) == manifest, "pending manifest changed")
        promote_manifest(pending)
        models = sum(hit for i, hit in prepared if i["role"] in STATIC)
        audio = sum(hit for i, hit in prepared if i["role"] == "audio")
        audio_count = sum(i["role"] == "audio" for i in items)
        print(f"BUILD {version}  cache hits: {models}/19 GLBs, {audio}/{audio_count} AAC")


class HtmlEntries(HTMLParser):
    """Comments are discarded by the HTML tokenizer before processing any tags."""

    def __init__(self):
        super().__init__()
        self.refs, self.scripts, self.styles = [], [], []
        self.inline = None
        self.inert = 0

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag in ("template", "noscript"):
            self.inert += 1
        if self.inert:
            return
        if tag == "script" and (attributes.get("type") or "").lower() in (
                "", "module", "text/javascript", "application/javascript"):
            if "src" in attributes:
                self.refs.append((attributes["src"], "script"))
            else:
                self.inline = self.scripts
        elif tag == "link" and "href" in attributes:
            self.refs.append((attributes["href"], "link"))
        elif tag == "style":
            self.inline = self.styles

    def handle_data(self, data):
        if self.inline is not None:
            self.inline.append(data)

    def handle_endtag(self, tag):
        if tag in ("template", "noscript"):
            self.inert = max(0, self.inert - 1)
        if tag in ("script", "style"):
            self.inline = None


# Parse without executing the bundle. TypeScript is already a build dependency.
JS_REFERENCES = r"""
import ts from 'typescript';
import { readFileSync } from 'node:fs';
const graph = {};
for (const [name, text] of Object.entries(JSON.parse(readFileSync(0, 'utf8')))) {
    const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    if (source.parseDiagnostics.length) throw Error('Invalid JavaScript in ' + name);
    const refs = graph[name] = [];
    function visit(node) {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
            refs.push([node.moduleSpecifier.text, 'module']);
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            const [arg] = node.arguments;
            if (!arg || !ts.isStringLiteralLike(arg)) throw Error('Unresolved dynamic import in ' + name);
            refs.push([arg.text, 'module']);
        } else if (ts.isNewExpression(node) && node.expression.getText(source) === 'URL') {
            const [url, base] = node.arguments ?? [];
            if (url && ts.isStringLiteralLike(url) && base?.getText(source) === 'import.meta.url')
                refs.push([url.text, 'url']);
        }
        ts.forEachChild(node, visit);
    }
    visit(source);
}
process.stdout.write(JSON.stringify(graph));
"""


def js_references(scripts):
    result = subprocess.run(["node", "--input-type=module", "-e", JS_REFERENCES], cwd=ROOT,
                            input=encode(scripts), capture_output=True)
    require(not result.returncode, "JS dependency parser: " + result.stderr.decode("utf-8", "replace")[:500])
    return json.loads(result.stdout)


def css_references(text):
    import tinycss2

    def walk(tokens):
        for token in tokens:
            if token.type == "error":
                raise ValueError(f"invalid CSS: {token.message}")
            if token.type == "url":
                yield token.value, "url"
            elif token.type == "function" and token.lower_name == "url":
                args = [t for t in token.arguments if t.type not in ("whitespace", "comment")]
                require(len(args) == 1 and args[0].type == "string", "invalid CSS url()")
                yield args[0].value, "url"
            elif token.type == "function":
                yield from walk(token.arguments)
            elif hasattr(token, "content") and token.content:
                yield from walk(token.content)

    for rule in tinycss2.parse_stylesheet(text, skip_comments=True, skip_whitespace=True):
        if rule.type == "error":
            raise ValueError(f"invalid stylesheet: {rule.message}")
        if rule.type == "at-rule" and rule.lower_at_keyword == "import":
            ref = next((t for t in rule.prelude if t.type not in ("whitespace", "comment")), None)
            if ref and ref.type == "string":
                yield ref.value, "url"
        yield from walk(rule.prelude)
        yield from walk(rule.content or [])


def dependency_errors(code, found):
    html = HtmlEntries()
    html.feed(code.get("index.html", ""))
    html.close()
    scripts = {name: text for name, text in code.items() if name.endswith(".js")}
    scripts["index.html"] = "\n".join(html.scripts)
    graph = js_references(scripts)
    graph["index.html"].extend(html.refs)
    graph["index.html"].extend(css_references("\n".join(html.styles)))
    for name, text in code.items():
        if name.endswith(".css"):
            graph[name] = list(css_references(text))

    errors, reachable, pending = [], set(), ["index.html"]
    entries = set()
    while pending:
        name = pending.pop()
        if name in reachable:
            continue
        reachable.add(name)
        for ref, kind in graph.get(name, []):
            if not isinstance(ref, str) or not ref.strip():
                errors.append(f"empty {kind} in {name}")
                continue
            ref = ref.strip()
            url = urlsplit(ref)
            if kind == "url" and (url.scheme == "data" or ref.startswith("#")):
                continue
            path = unquote(url.path, errors="strict")
            if (url.scheme or url.netloc or not path or "\\" in path or path.startswith("//")
                    or (kind == "module" and not path.startswith(("./", "../", "/")))):
                errors.append(f"nonlocal {kind} in {name}: {ref[:150]}")
                continue
            target = posixpath.normpath(path[1:] if path.startswith("/") else posixpath.join(posixpath.dirname(name), path))
            if target not in found or (kind in ("script", "module") and not target.endswith(".js")):
                errors.append(f"missing or invalid dependency {name} -> {target}")
                continue
            if name == "index.html" and kind in ("script", "module"):
                entries.add(target)
            if target in graph:
                pending.append(target)
    if not entries:
        errors.append("missing built JavaScript entry")
    errors.extend(f"orphan chunk: {name}" for name in sorted(code.keys() - reachable))
    return errors


def network_bytes(path, whitelist):
    """Validate a cold trace. Sum recorded transfers, including repeated requests."""
    log = json.loads(path.read_bytes())
    require(isinstance(log, dict) and type(log.get("fallbackCount")) is int and log["fallbackCount"] == 0,
            "network log requires fallbackCount = 0")
    requests = log.get("requests", log.get("urls"))
    require(isinstance(requests, list) and requests, "empty cold-start request log")
    base = urlsplit(log.get("baseUrl", "/"))
    require((not base.scheme and not base.netloc or base.scheme in ("http", "https") and base.hostname)
            and base.username is None and not base.query and not base.fragment
            and (not base.path or base.path.startswith("/") and base.path.endswith("/"))
            and ".." not in base.path.split("/"), "invalid network baseUrl")
    root = base.path or "/"
    origin = (base.scheme, base.netloc) if base.netloc else None
    sizes, urls = [], []
    for record in requests:
        if isinstance(record, str):
            record = {"url": record}
        require(isinstance(record, dict) and isinstance(record.get("url"), str) and record["url"].strip(),
                "each network request needs a URL")
        url = urlsplit(record["url"])
        require((not url.scheme and not url.netloc) or
                (url.scheme in ("http", "https") and url.netloc and url.username is None),
                f"invalid request URL: {record['url']}")
        if url.netloc:
            origin = origin or (url.scheme, url.netloc)
            require(origin == (url.scheme, url.netloc), f"unexpected origin: {record['url']}")
        name = unquote(url.path, errors="strict") or "/"
        if name.startswith("/"):
            require(name.startswith(root), f"outside deployment: {name}")
            name = name[len(root):]
        name = name.removeprefix("./") or "index.html"
        require(name in whitelist, f"request not whitelisted: {name}")
        require(200 <= record.get("status", 200) < 300 and not any(record.get(k) for k in
                ("failed", "fromCache", "fromDiskCache", "fromMemoryCache", "fromServiceWorker", "fallback", "fallbackCount")),
                f"failed, cached or fallback request: {name}")
        size = next((record[k] for k in ("transferSize", "encodedDataLength", "downloadedBytes", "bytes", "byteLength")
                     if k in record), None)
        if size is not None:
            require(type(size) is int and size >= 0, f"invalid transfer size: {name}")
            sizes.append(size)
        urls.append(record["url"])
    total = log.get("downloadedBytes")
    if sizes:
        require(len(sizes) == len(urls) and (total is None or total == sum(sizes)), "inconsistent transfer sizes")
        total = sum(sizes)
    require(type(total) is int and total > 0, "record transferSize per request or total downloadedBytes")
    print(f"Cold start: {len(urls)} requests, fallbackCount=0, URLs={json.dumps(urls, ensure_ascii=False)}")
    return total


def asset_totals(items):
    # All resident at once, RGBA8 with full mip chains and one copy of each
    # vertex/index buffer view. Excludes GPU driver overhead, audio and DOM SVG.
    sources, vram = set(), 0
    for item in items:
        sources.add((ROOT if item["role"] == "particle" else PUBLIC) / item["sourcePath"])
        if item["textureSize"]:
            w, h = item["textureSize"]
            while True:
                vram += w * h * 4
                if w == h == 1:
                    break
                w, h = max(1, w // 2), max(1, h // 2)
        if item["runtimePath"].endswith(".glb"):
            mesh = Glb(PUBLIC / item["runtimePath"])
            accessors = [*mesh.attrs.values(), mesh.prim["indices"]]
            views = {mesh.doc["accessors"][i]["bufferView"] for i in accessors}
            vram += sum(mesh.doc["bufferViews"][i]["byteLength"] for i in views)
    return sum(src.stat().st_size for src in sources), vram


def verify_dist(manifest, directory=ROOT / "dist", network_log=None):
    expected = verify(manifest)
    expected.add(MANIFEST)
    allowed = {f.relative_to(PUBLIC).as_posix(): f for f in expected}
    files = inventory()
    raw = [p for role, p in files.values() if role in STATIC]
    raw += list((ASSETS / "fonts").glob("*.ttf"))
    raw += list((ASSETS / "portraits").glob("cutin_hero_*.png"))
    raw += [p for p in (ASSETS / "audio").glob("*.ogg") if p.stem not in files]
    for n in (0, 1, 2, 3, 5):
        raw.extend([ASSETS / f"models/heroes/hero-{n}.glb", ASSETS / f"portraits/hero-{n}.png"])
    denied_hashes = {sha(p) for p in raw if p.is_file()}
    found, code, errors = set(), {}, []
    for path in tree_files(directory, directory):
        name = path.relative_to(directory).as_posix()
        found.add(name)
        checksum = sha(path)
        if checksum in denied_hashes:
            errors.append(f"forbidden content hash: {name}")
        try:
            check_text(name, name)
        except ValueError as exc:
            errors.append(str(exc))
        if name in allowed:
            if checksum != sha(allowed[name]):
                errors.append(f"hash mismatch: {name}")
        elif name == "index.html" or re.fullmatch(r"assets/[\w.-]+-[\w-]{8,}\.(?:js|css)", name):
            try:
                content = path.read_text(encoding="utf-8")
                code[name] = content
                if re.search(r"assets/models/(?:enemies|bosses)/", content):
                    errors.append(f"raw enemy or boss URL: {name}")
                check_text(content, name)
                require(not re.search(r"sourceMappingURL=|data:(?:model/gltf-binary|font/ttf)|Z2xURgIAAAA",
                                      content, re.I),
                        f"raw model, font or source map in {name}")
                for match in re.finditer(r"base64,([A-Za-z0-9+/=]{1000,})", content):
                    payload = base64.b64decode(match[1], validate=True)
                    require(hashlib.sha256(payload).hexdigest() not in denied_hashes, f"inline raw asset: {name}")
            except ValueError as exc:
                errors.append(str(exc))
        else:
            errors.append(f"not whitelisted: {name}")
    missing = (set(allowed) | {"index.html"}) - found
    if missing:
        errors.append(f"{len(missing)} missing files, first: {min(missing)}")
    errors.extend(dependency_errors(code, found))
    downloaded = "not measured (no cold-start log)"
    if network_log is not None:
        try:
            transferred = network_bytes(network_log, found & (allowed.keys() | code.keys()))
            downloaded = f"{transferred:,} B"
        except (OSError, ValueError, TypeError) as exc:
            errors.append(f"cold start: {exc}")
            downloaded = "invalid cold-start log"
    source, vram = asset_totals(manifest["assets"])
    dist_size = sum((directory / name).stat().st_size for name in found)
    print(f"Source assets: {source:,} B. Dist release: {dist_size:,} B. Downloaded: {downloaded}. "
          f"Estimated decoded VRAM (all textures with mips + geometry): {vram:,} B", flush=True)
    require(not errors, f"dist rejected ({len(errors)} findings): " + " | ".join(errors[:8] + errors[8:][-2:]))
    print(f"DIST OK: {len(found)} files, {len(allowed)} whitelisted file hashes verified")


def summary(manifest):
    items = manifest["assets"]
    models = [i for i in items if i["role"] in STATIC]
    before = sum((PUBLIC / i["sourcePath"]).stat().st_size for i in models)
    after = sum(i["byteLength"] for i in models)
    print(f"19 static GLBs: {before:,} -> {after:,} B ({before/2**20:.2f} -> {after/2**20:.2f} MiB), "
          f"saved {before-after:,} B ({1-after/before:.2%})")
    for key in ("metallicFactor", "roughnessFactor"):
        values = [i["pbr"][key] for i in models]
        print(f"{key}: {min(values):.6f} to {max(values):.6f}")
    print(f"max |minY|: {max(abs(i['bbox']['min'][1]) for i in models):.8f} m. "
          f"Triangles: {sum(i['triangleCount'] for i in models):,}")
    print("Welded totals:", {k: sum(i["topology"][k] for i in models) for k in models[0]["topology"]})
    print("GLB bytes:", ", ".join(f"{i['assetId']}={i['byteLength']}" for i in models))
    print("Byte-identical: 7 VFX, 1 mage, 6 pets")
    for i in items:
        if i["role"] == "particle":
            w, h = i["textureSize"]
            extra = f"  r>={i['fadeRadius']} alpha {i['outerAlphaMax']}" if "fadeRadius" in i else ""
            print(f"{i['assetId']}.png  {w}x{h}  {i['byteLength']:,} B  border alpha {i['borderAlphaMax']}{extra}")
    for variant in ("ogg", "m4a"):
        sizes = [i["variants"][variant]["byteLength"] for i in items if i["role"] == "audio"]
        print(f"{len(sizes)} {variant}: {sum(sizes):,} B")
    published = MANIFEST.stat().st_size + sum(i["byteLength"] + i["variants"].get("m4a", {}).get("byteLength", 0)
                                               for i in items)
    print(f"Whitelisted assets + manifest: {published:,} B ({len(items)} entries)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("build", "verify", "verify-dist", "rebuild-textures"):
        parser.add_argument("--" + name, action="store_true")
    parser.add_argument("--network-log", type=Path, help=(
        'Cold-start JSON for --verify-dist: {"fallbackCount":0,"requests":[{"url":"/","transferSize":123}]}. '
        'Optional baseUrl for subpaths, or use urls plus downloadedBytes.'))
    args = parser.parse_args()
    if args.network_log and not args.verify_dist:
        parser.error("--network-log requires --verify-dist")
    if not (args.build or args.verify or args.verify_dist) or (args.rebuild_textures and not args.build):
        parser.error("choose --build [--rebuild-textures], --verify or --verify-dist")
    if args.build:
        build(args.rebuild_textures)
    manifest = json.loads(checked(MANIFEST).read_bytes())
    if args.verify:
        verify(manifest)
        print("VERIFY OK")
    if args.verify_dist:
        verify_dist(manifest, network_log=args.network_log)
    summary(manifest)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, IndexError, TypeError, RuntimeError, struct.error) as exc:
        sys.exit(f"ERROR: {exc}")

