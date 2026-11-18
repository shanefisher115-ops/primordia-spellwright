"""Atlas Earth's landscape as meshes: smooth terrain, shallow-to-deep water, trees and buildings.

Pure Python (no Unreal), so it runs and can be checked outside the editor. build_atlas_earth.py calls
build_world(snapshot, out_dir), which writes four .glb files and returns a Ground for placing everything else on
the smoothed surface:

  terrain.glb    the land and seabed on a 1 m grid, coloured per vertex (biome, slope rock, snow, roads, farms)
  water.glb      the sea surface on a 2 m grid, turquoise in the shallows and deep blue further out
  trees.glb      low-poly conifers and broadleaf trees on forest, hills and scattered over plains
  buildings.glb  halls, houses, wells, market stalls and haystacks, with gable roofs

The snapshot's terrain is 4 m tiles in 1 m height steps. Heights are interpolated between tile centres and
blurred, so the steps become slopes; building plots are flattened so houses sit on level ground. Everything is
seeded from the snapshot, so the same snapshot always gives the same world.

Coordinates are Unreal's, in metres (+X east, +Y south, +Z up). glTF is +Y up and right-handed; Interchange
imports glTF (x, y, z) as Unreal (x, z, y) in centimetres, so the writer swaps y and z and orients every
triangle against its normal (the swap mirrors, which reverses winding).
"""
import json
import math
import os
import random
import struct

TILE = 4.0
STEP = 1.0  # terrain grid spacing, metres
MARGIN = 96.0  # sea floor around the known regions, out to where fog takes over
UNKNOWN_Z = -6.0  # height of tiles outside the regions: open sea
LAND_LIFT = 0.3

# Display (sRGB) colours; converted to linear when written.
BIOME = {
    "plains": (0.40, 0.55, 0.20),
    "forest": (0.22, 0.34, 0.12),
    "hills": (0.50, 0.50, 0.27),
    "mountain": (0.50, 0.48, 0.44),
    "beach": (0.86, 0.79, 0.58),
    "water": (0.66, 0.60, 0.44),
}
UNKNOWN_COLOR = (0.50, 0.46, 0.34)
DUNE = (0.60, 0.62, 0.36)
ROCK = (0.46, 0.43, 0.39)
SNOW = (0.93, 0.94, 0.96)
DIRT = (0.52, 0.41, 0.29)
PAVING = (0.66, 0.62, 0.55)
SOIL = (0.40, 0.29, 0.18)
CROP = (0.80, 0.68, 0.28)
SHALLOW = (0.22, 0.52, 0.50)
DEEP = (0.09, 0.22, 0.30)


def lin(rgb):
    """Display colour to linear; a fourth value (alpha) passes through unchanged."""
    return tuple(c ** 2.2 for c in rgb[:3]) + tuple(rgb[3:])


def mix(a, b, t):
    return tuple(x + (y - x) * t for x, y in zip(a, b))


def smoothstep(e0, e1, x):
    t = min(max((x - e0) / (e1 - e0), 0.0), 1.0)
    return t * t * (3 - 2 * t)


# ---------------------------------------------------------------- noise

def _hash(ix, iy, seed):
    h = (ix * 374761393 + iy * 668265263 + seed * 2246822519) & 0xFFFFFFFF
    h = ((h ^ (h >> 13)) * 1274126177) & 0xFFFFFFFF
    return ((h ^ (h >> 16)) & 0xFFFF) / 65535.0


def noise(x, y, seed=0):
    """Smooth value noise in 0..1."""
    ix, iy = math.floor(x), math.floor(y)
    fx, fy = x - ix, y - iy
    fx, fy = fx * fx * (3 - 2 * fx), fy * fy * (3 - 2 * fy)
    a, b = _hash(ix, iy, seed), _hash(ix + 1, iy, seed)
    c, d = _hash(ix, iy + 1, seed), _hash(ix + 1, iy + 1, seed)
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy


# ---------------------------------------------------------------- meshes

class Mesh:
    def __init__(self):
        self.p, self.n, self.c, self.i = [], [], [], []
        self.marks = []  # (kind, x, y, z): places other passes attach to, like chimney tops

    def vert(self, p, n, color):
        self.p.append(p)
        self.n.append(n)
        self.c.append(color)
        return len(self.p) - 1

    def tri(self, a, b, c, color, outward):
        """A flat-shaded triangle facing away from the point `outward` is measured from (its solid's centre)."""
        u = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
        v = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
        n = (u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])
        length = math.sqrt(n[0] ** 2 + n[1] ** 2 + n[2] ** 2)
        if length < 1e-9:
            return
        n = (n[0] / length, n[1] / length, n[2] / length)
        mid = ((a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3)
        if (mid[0] - outward[0]) * n[0] + (mid[1] - outward[1]) * n[1] + (mid[2] - outward[2]) * n[2] < 0:
            n = (-n[0], -n[1], -n[2])
        col = lin(color)
        self.i += [self.vert(a, n, col), self.vert(b, n, col), self.vert(c, n, col)]

    def quad(self, a, b, c, d, color, outward):
        self.tri(a, b, c, color, outward)
        self.tri(a, c, d, color, outward)


def write_glb(path, mesh, name):
    """Positions, normals and linear vertex colours; triangles wound counter-clockwise about their normals in glTF."""
    count = len(mesh.p)
    pos, nrm, col = [], [], []
    for (x, y, z), (nx, ny, nz), c in zip(mesh.p, mesh.n, mesh.c):
        pos += (x, z, y)
        nrm += (nx, nz, ny)
        col += (c[0], c[1], c[2], c[3] if len(c) > 3 else 1.0)
    idx = list(mesh.i)
    for t in range(0, len(idx), 3):
        a, b, c = idx[t], idx[t + 1], idx[t + 2]
        ax, ay, az = pos[3 * a:3 * a + 3]
        u = (pos[3 * b] - ax, pos[3 * b + 1] - ay, pos[3 * b + 2] - az)
        v = (pos[3 * c] - ax, pos[3 * c + 1] - ay, pos[3 * c + 2] - az)
        cross = (u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])
        n = [nrm[3 * a + k] + nrm[3 * b + k] + nrm[3 * c + k] for k in range(3)]
        if cross[0] * n[0] + cross[1] * n[1] + cross[2] * n[2] < 0:
            idx[t + 1], idx[t + 2] = c, b
    xs, ys, zs = pos[0::3], pos[1::3], pos[2::3]
    blobs = [struct.pack(f"<{len(pos)}f", *pos), struct.pack(f"<{len(nrm)}f", *nrm),
             struct.pack(f"<{len(col)}f", *col), struct.pack(f"<{len(idx)}I", *idx)]
    views, offset = [], 0
    for blob in blobs:
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(blob)})
        offset += len(blob)
    gltf = {
        "asset": {"version": "2.0", "generator": "atlas_earth_geometry"},
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0, "name": name}],
        "meshes": [{"name": name, "primitives": [{"attributes": {"POSITION": 0, "NORMAL": 1, "COLOR_0": 2}, "indices": 3}]}],
        "buffers": [{"byteLength": offset}],
        "bufferViews": views,
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": count, "type": "VEC3",
             "min": [min(xs), min(ys), min(zs)], "max": [max(xs), max(ys), max(zs)]},
            {"bufferView": 1, "componentType": 5126, "count": count, "type": "VEC3"},
            {"bufferView": 2, "componentType": 5126, "count": count, "type": "VEC4"},
            {"bufferView": 3, "componentType": 5125, "count": len(idx), "type": "SCALAR"},
        ],
    }
    head = json.dumps(gltf, separators=(",", ":")).encode()
    head += b" " * (-len(head) % 4)
    body = b"".join(blobs)
    with open(path, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(head) + 8 + len(body)))
        f.write(struct.pack("<II", len(head), 0x4E4F534A) + head)
        f.write(struct.pack("<II", len(body), 0x004E4942) + body)
    return count, len(idx) // 3


# ---------------------------------------------------------------- the ground

def blur(field, nx, ny, r):
    """Box blur of radius r (in grid cells) along rows, then columns; edges clamp."""
    w = 2 * r + 1
    tmp = [0.0] * len(field)
    for j in range(ny):
        base = j * nx
        s = sum(field[base + min(max(k, 0), nx - 1)] for k in range(-r, r + 1))
        for i in range(nx):
            tmp[base + i] = s / w
            s += field[base + min(i + r + 1, nx - 1)] - field[base + max(i - r, 0)]
    out = [0.0] * len(field)
    for i in range(nx):
        s = sum(tmp[min(max(k, 0), ny - 1) * nx + i] for k in range(-r, r + 1))
        for j in range(ny):
            out[j * nx + i] = s / w
            s += tmp[min(j + r + 1, ny - 1) * nx + i] - tmp[max(j - r, 0) * nx + i]
    return out


class Ground:
    """The finished terrain surface: height(x, y) in metres anywhere on the grid (bilinear)."""

    def __init__(self, x0, y0, nx, ny, h):
        self.x0, self.y0, self.nx, self.ny, self.h = x0, y0, nx, ny, h
        self.trees = []  # (x, y) of every tree planted, for keeping camera views clear

    def height(self, x, y):
        fx = min(max((x - self.x0) / STEP, 0.0), self.nx - 1.001)
        fy = min(max((y - self.y0) / STEP, 0.0), self.ny - 1.001)
        i, j = int(fx), int(fy)
        tx, ty = fx - i, fy - j
        h, nx = self.h, self.nx
        a, b = h[j * nx + i], h[j * nx + i + 1]
        c, d = h[(j + 1) * nx + i], h[(j + 1) * nx + i + 1]
        return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty


FOOTPRINT = {"hall": 2.6, "house": 2.2, "well": 1.4, "market": 2.6, "farm": 2.4}  # flattened radius, metres


def build_ground(snapshot, seed):
    tiles = {}
    for region in snapshot["terrain"]:
        size, ox, oy = region["size"], region["origin"]["x"], region["origin"]["y"]
        for k, tile in enumerate(region["tiles"]):
            gc, gr = int(round(ox / TILE)) + k % size, int(round(oy / TILE)) + k // size
            tiles[(gc, gr)] = tile
    xs = [r["origin"]["x"] for r in snapshot["terrain"]]
    ys = [r["origin"]["y"] for r in snapshot["terrain"]]
    ext = max(r["size"] for r in snapshot["terrain"]) * TILE
    x0, y0 = min(xs) - MARGIN, min(ys) - MARGIN
    nx = int((max(xs) + ext + MARGIN - x0) / STEP) + 1
    ny = int((max(ys) + ext + MARGIN - y0) / STEP) + 1

    def tile_value(gc, gr):
        tile = tiles.get((gc, gr))
        if tile is None:
            return UNKNOWN_Z, UNKNOWN_COLOR
        z = tile["z"]
        if tile["biome"] == "beach" and z >= 1:
            return z + LAND_LIFT, DUNE  # beach above the waterline is grassy dune, not open sand
        return (z + LAND_LIFT if z >= 0 else z * 1.6 - 0.6), BIOME.get(tile["biome"], BIOME["plains"])

    h = [0.0] * (nx * ny)
    cr, cg, cb = [0.0] * (nx * ny), [0.0] * (nx * ny), [0.0] * (nx * ny)
    for j in range(ny):
        y = y0 + j * STEP
        gy = y / TILE - 0.5
        r0 = math.floor(gy)
        ty = gy - r0
        for i in range(nx):
            x = x0 + i * STEP
            gx = x / TILE - 0.5
            c0 = math.floor(gx)
            tx = gx - c0
            (h00, k00), (h10, k10) = tile_value(c0, r0), tile_value(c0 + 1, r0)
            (h01, k01), (h11, k11) = tile_value(c0, r0 + 1), tile_value(c0 + 1, r0 + 1)
            w00, w10, w01, w11 = (1 - tx) * (1 - ty), tx * (1 - ty), (1 - tx) * ty, tx * ty
            n = j * nx + i
            h[n] = h00 * w00 + h10 * w10 + h01 * w01 + h11 * w11
            cr[n] = k00[0] * w00 + k10[0] * w10 + k01[0] * w01 + k11[0] * w11
            cg[n] = k00[1] * w00 + k10[1] * w10 + k01[1] * w01 + k11[1] * w11
            cb[n] = k00[2] * w00 + k10[2] * w10 + k01[2] * w01 + k11[2] * w11
    for _ in range(2):
        h = blur(h, nx, ny, 2)
    cr, cg, cb = (blur(blur(ch, nx, ny, 2), nx, ny, 2) for ch in (cr, cg, cb))

    # Natural unevenness: more on high ground than on low.
    for j in range(ny):
        for i in range(nx):
            n = j * nx + i
            if h[n] > 0.4:
                x, y = x0 + i * STEP, y0 + j * STEP
                rough = noise(x / 14.0, y / 14.0, seed) - 0.5 + 0.35 * (noise(x / 4.0, y / 4.0, seed + 1) - 0.5)
                h[n] += rough * (0.5 + 0.06 * h[n]) * smoothstep(0.4, 1.5, h[n])

    # Level plots for every building, blending back into the slope around them.
    ground = Ground(x0, y0, nx, ny, h)
    pads = []
    for town in snapshot["settlements"]:
        for b in town["buildings"]:
            radius = FOOTPRINT.get(b["type"], 2.0)
            pads.append((b["x"], b["y"], radius, max(ground.height(b["x"], b["y"]), 0.5)))
    for bx, by, radius, level in pads:
        reach = radius + 1.8
        for j in range(max(0, int((by - reach - y0) / STEP)), min(ny, int((by + reach - y0) / STEP) + 2)):
            for i in range(max(0, int((bx - reach - x0) / STEP)), min(nx, int((bx + reach - x0) / STEP) + 2)):
                x, y = x0 + i * STEP, y0 + j * STEP
                d = max(abs(x - bx), abs(y - by))
                t = 1.0 - smoothstep(radius, reach, d)
                n = j * nx + i
                h[n] += (level - h[n]) * t
    return ground, (cr, cg, cb), pads


def normal_at(ground, i, j):
    h, nx, ny = ground.h, ground.nx, ground.ny
    l, r = h[j * nx + max(i - 1, 0)], h[j * nx + min(i + 1, nx - 1)]
    u, d = h[max(j - 1, 0) * nx + i], h[min(j + 1, ny - 1) * nx + i]
    n = (l - r, u - d, 2.0 * STEP)
    length = math.sqrt(n[0] ** 2 + n[1] ** 2 + n[2] ** 2)
    return (n[0] / length, n[1] / length, n[2] / length)


def paint_masks(snapshot, ground):
    """Per-vertex weights for roads, farms, paving and trodden earth around buildings."""
    nx, ny, x0, y0 = ground.nx, ground.ny, ground.x0, ground.y0
    road = [0.0] * (nx * ny)
    lot = {}  # vertex -> (kind, weight)

    def stamp(px, py, radius, soft, fn):
        reach = radius + soft
        for j in range(max(0, int((py - reach - y0) / STEP)), min(ny, int((py + reach - y0) / STEP) + 2)):
            for i in range(max(0, int((px - reach - x0) / STEP)), min(nx, int((px + reach - x0) / STEP) + 2)):
                fn(j * nx + i, x0 + i * STEP, y0 + j * STEP)

    for r in snapshot.get("roads", []):
        points = r.get("points", [])
        for a, b in zip(points, points[1:]):
            length = math.hypot(b["x"] - a["x"], b["y"] - a["y"])
            steps = max(1, int(length / 0.5))
            for s in range(steps + 1):
                px = a["x"] + (b["x"] - a["x"]) * s / steps
                py = a["y"] + (b["y"] - a["y"]) * s / steps

                def mark(n, x, y, px=px, py=py):
                    w = 1.0 - smoothstep(1.0, 2.0, math.hypot(x - px, y - py))
                    road[n] = max(road[n], w)
                stamp(px, py, 1.0, 1.0, mark)
    for town in snapshot["settlements"]:
        for b in town["buildings"]:
            kind = b["type"]
            half = {"farm": 1.9, "market": 2.0}.get(kind, 2.4)
            soft = 0.6 if kind in ("farm", "market") else 1.0

            def mark(n, x, y, b=b, kind=kind, half=half, soft=soft):
                d = max(abs(x - b["x"]), abs(y - b["y"]))
                w = 1.0 - smoothstep(half, half + soft, d)
                if w > lot.get(n, (None, 0.0))[1]:
                    lot[n] = (kind, w)
            stamp(b["x"], b["y"], half, soft, mark)
    return road, lot


def build_terrain_mesh(ground, colors, road, lot, seed):
    nx, ny, x0, y0, h = ground.nx, ground.ny, ground.x0, ground.y0, ground.h
    cr, cg, cb = colors
    mesh = Mesh()
    for j in range(ny):
        y = y0 + j * STEP
        for i in range(nx):
            n = j * nx + i
            x, z = x0 + i * STEP, h[n]
            normal = normal_at(ground, i, j)
            c = (cr[n], cg[n], cb[n])
            v1, v2 = noise(x / 9.0, y / 9.0, seed + 7), noise(x / 2.5, y / 2.5, seed + 8)
            if z >= 0:
                if c[1] > c[0]:  # grassy: patches drift toward dry yellow-green
                    c = mix(c, (0.58, 0.60, 0.26), 0.35 * smoothstep(0.45, 0.85, noise(x / 23.0, y / 23.0, seed + 9)))
                steep = 1.0 - normal[2]
                c = mix(c, ROCK, smoothstep(0.12, 0.32, steep))
                c = mix(c, SNOW, smoothstep(16.0, 21.0, z) * (1.0 - smoothstep(0.25, 0.5, steep)))
                c = mix(c, DIRT, road[n] * 0.9)
                kind, w = lot.get(n, (None, 0.0))
                if kind == "farm":
                    c = mix(c, CROP if int(math.floor(x + 0.5)) % 2 == 0 else SOIL, w)
                elif kind == "market":
                    c = mix(c, PAVING, w)
                elif kind:
                    c = mix(c, DIRT, w * 0.55)
                c = mix(c, mix(c, (0.40, 0.34, 0.24), 0.6), 1.0 - smoothstep(0.3, 0.9, z))  # wet shore
            else:
                c = mix(c, (0.18, 0.22, 0.18), smoothstep(0.0, 5.0, -z))
            shade = 0.88 + 0.2 * v1 + 0.08 * (v2 - 0.5)
            mesh.vert((x, y, z), normal, lin(tuple(min(ch * shade, 1.0) for ch in c)))
    for j in range(ny - 1):
        for i in range(nx - 1):
            a, b = j * nx + i, j * nx + i + 1
            c, d = (j + 1) * nx + i, (j + 1) * nx + i + 1
            mesh.i += [a, b, d, a, d, c]
    return mesh


def build_water_mesh(ground):
    """The sea surface over the whole grid at z = 0, coloured by the depth beneath."""
    mesh = Mesh()
    step = 2
    cols = list(range(0, ground.nx, step))
    rows = list(range(0, ground.ny, step))
    for j in rows:
        for i in cols:
            x, y = ground.x0 + i * STEP, ground.y0 + j * STEP
            depth = -ground.h[j * ground.nx + i]
            c = mix(SHALLOW, DEEP, smoothstep(0.2, 3.5, depth))
            mesh.vert((x, y, 0.0), (0.0, 0.0, 1.0), lin(c))
    w = len(cols)
    for r in range(len(rows) - 1):
        for q in range(w - 1):
            a, b, c, d = r * w + q, r * w + q + 1, (r + 1) * w + q, (r + 1) * w + q + 1
            mesh.i += [a, b, d, a, d, c]
    return mesh


# ---------------------------------------------------------------- solids

def rot(yaw):
    ca, sa = math.cos(yaw), math.sin(yaw)
    return lambda u, v: (u * ca - v * sa, u * sa + v * ca)


def box(mesh, cx, cy, z0, w, d, height, yaw, color, top=None):
    r = rot(yaw)
    corners = [r(u, v) for u, v in ((-w / 2, -d / 2), (w / 2, -d / 2), (w / 2, d / 2), (-w / 2, d / 2))]
    lo = [(cx + u, cy + v, z0) for u, v in corners]
    hi = [(cx + u, cy + v, z0 + height) for u, v in corners]
    centre = (cx, cy, z0 + height / 2)
    for k in range(4):
        mesh.quad(lo[k], lo[(k + 1) % 4], hi[(k + 1) % 4], hi[k], color, centre)
    mesh.quad(*hi, top or color, centre)


def prism(mesh, cx, cy, z0, radius, height, sides, color, top_radius=None, cap=True, yaw=0.0):
    tr = radius if top_radius is None else top_radius
    lo = [(cx + radius * math.cos(yaw + 2 * math.pi * k / sides), cy + radius * math.sin(yaw + 2 * math.pi * k / sides), z0) for k in range(sides)]
    hi = [(cx + tr * math.cos(yaw + 2 * math.pi * k / sides), cy + tr * math.sin(yaw + 2 * math.pi * k / sides), z0 + height) for k in range(sides)]
    centre = (cx, cy, z0 + height / 2)
    for k in range(sides):
        mesh.quad(lo[k], lo[(k + 1) % sides], hi[(k + 1) % sides], hi[k], color, centre)
    if cap:
        top = (cx, cy, z0 + height)
        for k in range(sides):
            mesh.tri(hi[k], hi[(k + 1) % sides], top, color, (cx, cy, z0))


def cone(mesh, cx, cy, z0, radius, height, sides, color, yaw=0.0, under=None):
    ring = [(cx + radius * math.cos(yaw + 2 * math.pi * k / sides), cy + radius * math.sin(yaw + 2 * math.pi * k / sides), z0) for k in range(sides)]
    apex = (cx, cy, z0 + height)
    inside = (cx, cy, z0 + height * 0.3)
    base = (cx, cy, z0)
    for k in range(sides):
        a, b = ring[k], ring[(k + 1) % sides]
        mesh.tri(a, b, apex, color, inside)
        mesh.tri(a, b, base, under or color, (cx, cy, z0 + 1.0))


ICO = None


def icosahedron():
    global ICO
    if ICO is None:
        t = (1 + math.sqrt(5)) / 2
        v = [(-1, t, 0), (1, t, 0), (-1, -t, 0), (1, -t, 0), (0, -1, t), (0, 1, t), (0, -1, -t), (0, 1, -t),
             (t, 0, -1), (t, 0, 1), (-t, 0, -1), (-t, 0, 1)]
        s = math.sqrt(1 + t * t)
        v = [(a / s, b / s, c / s) for a, b, c in v]
        f = [(0, 11, 5), (0, 5, 1), (0, 1, 7), (0, 7, 10), (0, 10, 11), (1, 5, 9), (5, 11, 4), (11, 10, 2), (10, 7, 6),
             (7, 1, 8), (3, 9, 4), (3, 4, 2), (3, 2, 6), (3, 6, 8), (3, 8, 9), (4, 9, 5), (2, 4, 11), (6, 2, 10),
             (8, 6, 7), (9, 8, 1)]
        ICO = (v, f)
    return ICO


def blob(mesh, cx, cy, cz, rx, ry, rz, color, rng, bottom_dark=0.7):
    verts, faces = icosahedron()
    jitter = [1.0 + rng.uniform(-0.12, 0.12) for _ in verts]
    pts = [(cx + x * rx * j, cy + y * ry * j, cz + z * rz * j) for (x, y, z), j in zip(verts, jitter)]
    for a, b, c in faces:
        zmid = (verts[a][2] + verts[b][2] + verts[c][2]) / 3  # -1 bottom .. 1 top
        shade = bottom_dark + (1 - bottom_dark) * (zmid + 1) / 2
        mesh.tri(pts[a], pts[b], pts[c], tuple(ch * shade for ch in color), (cx, cy, cz))


# ---------------------------------------------------------------- trees

TRUNK = (0.30, 0.21, 0.13)


def conifer(mesh, x, y, z, rng):
    height = rng.uniform(6.0, 11.0)
    green = mix((0.11, 0.24, 0.13), (0.18, 0.32, 0.16), rng.random())
    prism(mesh, x, y, z - 0.3, 0.22 * height / 8, height * 0.3 + 0.3, 5, TRUNK, cap=False)
    layers = 3 if height > 7.5 else 2
    base = z + height * 0.22
    radius = height * 0.3
    for k in range(layers):
        tier = (height * 0.85) / layers * 1.35
        shade = 0.8 + 0.2 * k / max(layers - 1, 1)
        cone(mesh, x, y, base, radius, tier, 7, tuple(ch * shade for ch in green), yaw=rng.uniform(0, 6.3),
             under=tuple(ch * 0.55 for ch in green))
        base += tier * 0.55
        radius *= 0.72


def broadleaf(mesh, x, y, z, rng, autumn=False):
    height = rng.uniform(5.0, 8.0)
    if autumn:
        green = mix((0.70, 0.45, 0.12), (0.62, 0.28, 0.10), rng.random())
    else:
        green = mix((0.27, 0.42, 0.13), (0.42, 0.52, 0.17), rng.random())
    trunk_h = height * 0.45
    prism(mesh, x, y, z - 0.3, 0.2 * height / 6, trunk_h + 0.6, 5, TRUNK, top_radius=0.13 * height / 6, cap=False)
    crown = height * 0.3
    blob(mesh, x, y, z + trunk_h + crown * 0.8, crown, crown, crown * 0.85, green, rng)
    for _ in range(rng.randint(1, 3)):
        a = rng.uniform(0, 6.3)
        off = crown * 0.6
        blob(mesh, x + math.cos(a) * off, y + math.sin(a) * off, z + trunk_h + crown * rng.uniform(0.4, 1.1),
             crown * 0.65, crown * 0.65, crown * 0.6, tuple(ch * rng.uniform(0.9, 1.1) for ch in green), rng)


def build_trees(snapshot, ground, road, pads, seed, salt=None):
    """`salt` gives a separately grown patch (atlas_earth_growth.py's region tiles) its own luck, so tiles differ."""
    mesh = Mesh()
    rng = random.Random(f"{seed}-trees" if salt is None else f"{seed}-trees-{salt}")
    planted = 0
    density = {"forest": (4, 1.0), "hills": (1, 0.22), "plains": (1, 0.06), "mountain": (1, 0.15)}
    for region in snapshot["terrain"]:
        size, ox, oy = region["size"], region["origin"]["x"], region["origin"]["y"]
        for k, tile in enumerate(region["tiles"]):
            per, chance = density.get(tile["biome"], (0, 0.0))
            for _ in range(per):
                if rng.random() > chance:
                    continue
                x = ox + (k % size + rng.random()) * TILE
                y = oy + (k // size + rng.random()) * TILE
                z = ground.height(x, y)
                if z < 0.9 or z > 17.0:
                    continue
                if any(abs(x - px) < r + 2.5 and abs(y - py) < r + 2.5 for px, py, r, _ in pads):
                    continue
                i, j = int(round((x - ground.x0) / STEP)), int(round((y - ground.y0) / STEP))
                if road[j * ground.nx + i] > 0.05 or normal_at(ground, i, j)[2] < 0.85:
                    continue
                conifers = {"forest": 0.6, "hills": 0.5, "mountain": 0.95}.get(tile["biome"], 0.15)
                if rng.random() < conifers:
                    conifer(mesh, x, y, z, rng)
                else:
                    broadleaf(mesh, x, y, z, rng, autumn=rng.random() < 0.06)
                planted += 1
                ground.trees.append((x, y))
    return mesh, planted


# ---------------------------------------------------------------- buildings

PLASTER = [(0.88, 0.82, 0.68), (0.84, 0.78, 0.62), (0.80, 0.74, 0.62)]
ROOFS = [(0.62, 0.50, 0.27), (0.58, 0.24, 0.14), (0.33, 0.34, 0.38), (0.55, 0.44, 0.24)]
TIMBER = (0.28, 0.19, 0.12)
STONE = (0.62, 0.59, 0.53)
DARK = (0.10, 0.08, 0.07)


def gable_roof(mesh, cx, cy, z, w, d, rise, overhang, yaw, roof, gable):
    """A pitched roof over a w (along the ridge) by d footprint whose walls end at height z."""
    r = rot(yaw)
    W, D = w / 2 + overhang, d / 2 + overhang
    drop = overhang * rise / (d / 2)

    def P(u, v, h):
        a, b = r(u, v)
        return (cx + a, cy + b, h)
    ridge_a, ridge_b = P(-W, 0, z + rise), P(W, 0, z + rise)
    centre = (cx, cy, z - 1.0)
    for side in (-1, 1):
        eave_a, eave_b = P(-W, side * D, z - drop), P(W, side * D, z - drop)
        mesh.quad(eave_a, eave_b, ridge_b, ridge_a, roof, centre)
        # The underside, a little lower, so the roof has thickness from below.
        mesh.quad(P(-W, side * D, z - drop - 0.12), P(W, side * D, z - drop - 0.12), P(W, 0, z + rise - 0.12),
                  P(-W, 0, z + rise - 0.12), tuple(ch * 0.5 for ch in roof), (cx, cy, z + rise + 5.0))
        # Fascia along the eave.
        mesh.quad(eave_a, eave_b, P(W, side * D, z - drop - 0.12), P(-W, side * D, z - drop - 0.12),
                  tuple(ch * 0.7 for ch in roof), (cx, cy, z))
    for end in (-1, 1):
        mesh.tri(P(end * w / 2, -d / 2, z), P(end * w / 2, d / 2, z), P(end * w / 2, 0, z + rise), gable, (cx, cy, z + rise / 3))
        mesh.quad(P(end * W, -D, z - drop), P(end * W, 0, z + rise), P(end * W, 0, z + rise - 0.12),
                  P(end * W, -D, z - drop - 0.12), tuple(ch * 0.7 for ch in roof), (cx, cy, z))
        mesh.quad(P(end * W, D, z - drop), P(end * W, 0, z + rise), P(end * W, 0, z + rise - 0.12),
                  P(end * W, D, z - drop - 0.12), tuple(ch * 0.7 for ch in roof), (cx, cy, z))


def facade(mesh, cx, cy, z, w, d, yaw, wall_h, door=True, windows=2):
    """Door and windows as thin dark panels just proud of the long walls, with timber posts at the corners."""
    r = rot(yaw)

    def panel(u, side, v0, width, height, color):
        v = side * (d / 2 + 0.03)
        a, b = r(u - width / 2, v), r(u + width / 2, v)
        mesh.quad((cx + a[0], cy + a[1], z + v0), (cx + b[0], cy + b[1], z + v0),
                  (cx + b[0], cy + b[1], z + v0 + height), (cx + a[0], cy + a[1], z + v0 + height), color,
                  (cx, cy, z + v0 + height / 2))
    if door:
        panel(0.0, 1, 0.0, 0.8, 1.6, (0.30, 0.20, 0.12))
    for k in range(windows):
        u = (k - (windows - 1) / 2) * (w * 0.55) if windows > 1 else w * 0.3
        for side in (1, -1):
            if door and side == 1 and abs(u) < 0.6:
                continue
            panel(u, side, wall_h * 0.5, 0.5, 0.5, DARK)
    for su in (-1, 1):
        for sv in (-1, 1):
            a = r(su * (w / 2 - 0.06), sv * (d / 2 - 0.06))
            box(mesh, cx + a[0], cy + a[1], z - 0.2, 0.16, 0.16, wall_h + 0.2, yaw, TIMBER)
    a = r(0, 0)
    box(mesh, cx + a[0], cy + a[1], z + wall_h - 0.15, w + 0.06, d + 0.06, 0.15, yaw, TIMBER)


def house(mesh, b, z, rng):
    yaw = (math.pi / 2 if rng.random() < 0.5 else 0.0) + rng.uniform(-0.06, 0.06)
    w, d, wall = rng.uniform(3.0, 3.4), rng.uniform(2.3, 2.6), rng.uniform(2.0, 2.4)
    plaster = rng.choice(PLASTER)
    roof = rng.choice(ROOFS)
    box(mesh, b["x"], b["y"], z - 0.8, w, d, wall + 0.8, yaw, plaster)
    box(mesh, b["x"], b["y"], z - 0.8, w + 0.12, d + 0.12, 1.1, yaw, STONE)  # stone footing
    facade(mesh, b["x"], b["y"], z, w, d, yaw, wall)
    gable_roof(mesh, b["x"], b["y"], z + wall, w, d, rng.uniform(1.3, 1.7), 0.35, yaw, roof, plaster)
    if rng.random() < 0.6:
        u = rng.choice((-1, 1)) * w * 0.3
        a = rot(yaw)(u, d * 0.18)
        box(mesh, b["x"] + a[0], b["y"] + a[1], z + wall, 0.45, 0.45, 1.9, yaw, STONE, top=DARK)
        mesh.marks.append(("chimney", b["x"] + a[0], b["y"] + a[1], z + wall + 1.9))


def hall(mesh, b, z, rng):
    yaw = rng.uniform(-0.04, 0.04)
    w, d, wall = 3.8, 3.2, 3.2
    box(mesh, b["x"], b["y"], z - 0.8, w, d, wall + 0.8, yaw, STONE)
    facade(mesh, b["x"], b["y"], z, w, d, yaw, wall, windows=3)
    gable_roof(mesh, b["x"], b["y"], z + wall, w, d, 2.3, 0.35, yaw, (0.30, 0.31, 0.36), STONE)
    # A small bell tower at one end.
    a = rot(yaw)(-w / 2 + 0.6, 0)
    tx, ty = b["x"] + a[0], b["y"] + a[1]
    box(mesh, tx, ty, z + wall, 1.1, 1.1, 3.4, yaw, STONE)
    box(mesh, tx, ty, z + wall + 2.4, 1.16, 1.16, 0.7, yaw, DARK)
    prism(mesh, tx, ty, z + wall + 3.4, 0.9, 2.0, 4, (0.30, 0.31, 0.36), top_radius=0.0, cap=False, yaw=yaw + math.pi / 4)


def well(mesh, b, z, rng):
    prism(mesh, b["x"], b["y"], z - 0.3, 0.75, 1.1, 8, STONE, yaw=0.2)
    prism(mesh, b["x"], b["y"], z + 0.78, 0.55, 0.03, 8, (0.08, 0.20, 0.26), yaw=0.2)
    for s in (-1, 1):
        box(mesh, b["x"] + s * 0.65, b["y"], z, 0.12, 0.12, 1.9, 0.0, TIMBER)
    gable_roof(mesh, b["x"], b["y"], z + 1.9, 0.3, 1.5, 0.5, 0.15, math.pi / 2, (0.58, 0.24, 0.14), TIMBER)


AWNINGS = [(0.78, 0.22, 0.16), (0.90, 0.84, 0.66), (0.24, 0.38, 0.62), (0.80, 0.62, 0.18)]


def market(mesh, b, z, rng):
    for n, (dx, dy) in enumerate(((-0.9, -0.9), (0.9, 0.9))):
        x, y = b["x"] + dx, b["y"] + dy
        box(mesh, x, y, z, 1.3, 0.7, 0.85, 0.0, TIMBER, top=(0.62, 0.48, 0.30))
        for sx in (-0.6, 0.6):
            for sy in (-0.35, 0.35):
                box(mesh, x + sx, y + sy, z, 0.07, 0.07, 1.9 if sy < 0 else 1.6, 0.0, TIMBER)
        cloth = AWNINGS[(n + rng.randint(0, 3)) % len(AWNINGS)]
        a, bb = (x - 0.75, y - 0.5, z + 1.95), (x + 0.75, y - 0.5, z + 1.95)
        c, d = (x + 0.75, y + 0.5, z + 1.55), (x - 0.75, y + 0.5, z + 1.55)
        mesh.quad(a, bb, c, d, cloth, (x, y, z))
        mesh.quad(a, bb, c, d, tuple(ch * 0.6 for ch in cloth), (x, y, z + 4.0))
        for k in range(3):  # goods on the table
            blob(mesh, x - 0.4 + 0.4 * k, y, z + 0.95, 0.16, 0.16, 0.12, rng.choice(((0.72, 0.30, 0.12), (0.76, 0.62, 0.20), (0.40, 0.52, 0.18))), rng)


def farm(mesh, b, z, rng):
    for _ in range(rng.randint(0, 2)):
        x, y = b["x"] + rng.uniform(-1.3, 1.3), b["y"] + rng.uniform(-1.3, 1.3)
        prism(mesh, x, y, z - 0.1, 0.55, 0.7, 8, (0.80, 0.66, 0.30), top_radius=0.45, cap=False)
        cone(mesh, x, y, z + 0.6, 0.48, 0.55, 8, (0.84, 0.70, 0.34))
    # A low fence on two sides.
    for side in (-1, 1):
        box(mesh, b["x"], b["y"] + side * 1.95, z + 0.45, 3.9, 0.06, 0.06, 0.0, TIMBER)
        for k in range(5):
            box(mesh, b["x"] - 1.9 + 0.95 * k, b["y"] + side * 1.95, z - 0.2, 0.08, 0.08, 0.85, 0.0, TIMBER)


BUILDERS = {"house": house, "hall": hall, "well": well, "market": market, "farm": farm}


def build_buildings(snapshot, ground, seed):
    mesh = Mesh()
    count = 0
    for town in snapshot["settlements"]:
        for b in town["buildings"]:
            fn = BUILDERS.get(b["type"])
            if not fn:
                continue
            rng = random.Random(f"{seed}-{town['name']}-{b.get('id')}-{b['x']}-{b['y']}")
            fn(mesh, b, ground.height(b["x"], b["y"]), rng)
            count += 1
    return mesh, count


# ---------------------------------------------------------------- everything

def build_world(snapshot, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    seed = int(snapshot.get("seed") or 1) if str(snapshot.get("seed", "1")).lstrip("-").isdigit() else sum(map(ord, str(snapshot.get("seed"))))
    ground, colors, pads = build_ground(snapshot, seed)
    road, lot = paint_masks(snapshot, ground)
    files, stats = {}, {}
    for name, mesh in (("terrain", build_terrain_mesh(ground, colors, road, lot, seed)), ("water", build_water_mesh(ground))):
        path = os.path.join(out_dir, f"{name}.glb")
        stats[name] = write_glb(path, mesh, name)
        files[name] = path
    trees, planted = build_trees(snapshot, ground, road, pads, seed)
    buildings, built = build_buildings(snapshot, ground, seed)
    for name, mesh in (("trees", trees), ("buildings", buildings)):
        path = os.path.join(out_dir, f"{name}.glb")
        stats[name] = write_glb(path, mesh, name)
        files[name] = path
    stats["trees_planted"], stats["buildings_built"] = planted, built
    ground.marks = buildings.marks
    ground.road, ground.pads = road, pads
    return ground, files, stats


if __name__ == "__main__":
    import sys
    import time
    started = time.time()
    with open(sys.argv[1], encoding="utf-8") as f:
        snap = json.load(f)
    _, written, info = build_world(snap, sys.argv[2])
    print(json.dumps(info), f"{time.time() - started:.1f}s")
    for k, v in written.items():
        print(k, v, os.path.getsize(v))
