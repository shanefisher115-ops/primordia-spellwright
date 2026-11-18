"""What Atlas Earth has grown since its map was built, as meshes Unreal adds while it plays.

Pure Python (no Unreal), next to atlas_earth_geometry.py and built from the very same generators, so a new town
looks as it will after the next full rebuild of the map:

    python atlas_earth_growth.py <built.snapshot.json> <current.snapshot.json> <out_dir>

`built` is the snapshot the map was built from (build_atlas_earth.py keeps a copy in Saved/AtlasEarth), `current`
the world now. Prints one JSON line:

    {"key": "...", "parts": [{"name": "terrain", "file": "<abs path>.atlasmesh", "look": "land", "collide": true,
                              "vertices": n, "triangles": n}, ...], "towns": [5], "buildings": 17}

and writes each part as a small binary .atlasmesh file (layout below) that UPrimordiaAtlasLiveSubsystem reads into
a procedural mesh. The parts:

  terrain    every patch of ground that differs from the built map: the new towns' regions, the shore the built
             map had left as open sea next to them, level plots under new buildings and new roads painted into old
             land. Lifted LIFT metres so it sits just over the built terrain it replaces.
  water      the shallows' colour over new land's coast (the built map's sea is one colour beyond its own coast)
  trees      trees on the new regions
  buildings  every building the built map lacks, in new towns and old ones alike

The key names this growth (a hash of the new buildings and regions): the same key always means the same files.

.atlasmesh, little-endian: b"ATM1", uint32 vertex count V, uint32 index count I, float32[V*3] positions in Unreal
centimetres, float32[V*3] normals, uint8[V*4] linear RGBA colours, uint32[I] indices. Triangles are wound the way
Unreal wants them for a front face (clockwise about the normal, seen from outside).
"""
import hashlib
import json
import math
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import atlas_earth_geometry as geo  # noqa: E402

LIFT = 0.02  # metres the terrain patch sits above the built terrain where both exist
HEIGHT_EPS = 0.01
COLOUR_EPS = 0.004  # linear colour difference that counts as changed


def seed_of(snapshot):
    raw = snapshot.get("seed", "1")
    return int(raw or 1) if str(raw).lstrip("-").isdigit() else sum(map(ord, str(raw)))


def region_key(region):
    return (round(region["origin"]["x"]), round(region["origin"]["y"]))


def building_key(town, building):
    return (town["index"], building.get("id"), round(building["x"], 2), round(building["y"], 2))


def growth(built, current):
    """The new regions and the buildings the built map lacks."""
    old_regions = {region_key(r) for r in built["terrain"]}
    new_regions = [r for r in current["terrain"] if region_key(r) not in old_regions]
    old_buildings = {building_key(t, b) for t in built["settlements"] for b in t["buildings"]}
    new_towns, buildings = [], 0
    old_towns = {t["index"] for t in built["settlements"]}
    settlements = []
    for town in current["settlements"]:
        fresh = [b for b in town["buildings"] if building_key(town, b) not in old_buildings]
        if town["index"] not in old_towns:
            new_towns.append(town["index"])
        if fresh:
            settlements.append({**town, "buildings": fresh})
            buildings += len(fresh)
    return new_regions, settlements, new_towns, buildings


def terrain_grids(snapshot):
    """The ground and the finished terrain mesh (a full grid, one vertex per grid point) for a snapshot."""
    seed = seed_of(snapshot)
    ground, colors, pads = geo.build_ground(snapshot, seed)
    road, lot = geo.paint_masks(snapshot, ground)
    mesh = geo.build_terrain_mesh(ground, colors, road, lot, seed)
    return ground, mesh, road, pads, seed


def grid_index(ground, x, y):
    i, j = round((x - ground.x0) / geo.STEP), round((y - ground.y0) / geo.STEP)
    if 0 <= i < ground.nx and 0 <= j < ground.ny:
        return j * ground.nx + i
    return None


def changed_vertices(new_ground, new_mesh, old_ground, old_mesh, new_regions):
    """Per new grid vertex: does the built map show something different here?"""
    inside = []
    for r in new_regions:
        ox, oy, ext = r["origin"]["x"], r["origin"]["y"], r["size"] * geo.TILE
        inside.append((ox, oy, ox + ext, oy + ext))
    changed = [False] * len(new_mesh.p)
    for n, (x, y, z) in enumerate(new_mesh.p):
        if any(x0 <= x <= x1 and y0 <= y <= y1 for x0, y0, x1, y1 in inside):
            changed[n] = True
            continue
        k = grid_index(old_ground, x, y)
        if k is None:
            changed[n] = True
            continue
        oz = old_mesh.p[k][2]
        oc = old_mesh.c[k]
        nc = new_mesh.c[n]
        if abs(z - oz) > HEIGHT_EPS or max(abs(a - b) for a, b in zip(nc, oc)) > COLOUR_EPS:
            changed[n] = True
    return changed


def terrain_patch(new_ground, new_mesh, changed):
    """The grid quads that touch a changed vertex, lifted a little, as their own mesh."""
    nx, ny = new_ground.nx, new_ground.ny
    patch = geo.Mesh()
    remap = {}

    def take(n):
        if n not in remap:
            x, y, z = new_mesh.p[n]
            remap[n] = patch.vert((x, y, z + LIFT), new_mesh.n[n], new_mesh.c[n])
        return remap[n]
    for j in range(ny - 1):
        for i in range(nx - 1):
            a, b = j * nx + i, j * nx + i + 1
            c, d = (j + 1) * nx + i, (j + 1) * nx + i + 1
            if changed[a] or changed[b] or changed[c] or changed[d]:
                patch.i += [take(a), take(b), take(d), take(a), take(d), take(c)]
    return patch


def water_patch(new_ground, old_ground, new_regions):
    """The sea's shallows over the new regions (and the open sea the built map ended in next to them)."""
    full = geo.build_water_mesh(new_ground)
    boxes = []
    for r in new_regions:
        ox, oy, ext = r["origin"]["x"], r["origin"]["y"], r["size"] * geo.TILE
        boxes.append((ox - 8.0, oy - 8.0, ox + ext + 8.0, oy + ext + 8.0))
    patch = geo.Mesh()
    remap = {}
    for t in range(0, len(full.i), 3):
        tri = full.i[t:t + 3]
        if not any(any(x0 <= full.p[v][0] <= x1 and y0 <= full.p[v][1] <= y1 for x0, y0, x1, y1 in boxes) for v in tri):
            continue
        for v in tri:
            if v not in remap:
                x, y, _ = full.p[v]
                remap[v] = patch.vert((x, y, LIFT / 2), full.n[v], full.c[v])
            patch.i.append(remap[v])
    return patch


def write_atlasmesh(path, mesh):
    """See the module docstring. Returns (vertices, triangles)."""
    idx = list(mesh.i)
    for t in range(0, len(idx), 3):
        a, b, c = idx[t], idx[t + 1], idx[t + 2]
        pa, pb, pc = mesh.p[a], mesh.p[b], mesh.p[c]
        u = (pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2])
        v = (pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2])
        cross = (u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])
        n = [mesh.n[a][k] + mesh.n[b][k] + mesh.n[c][k] for k in range(3)]
        if cross[0] * n[0] + cross[1] * n[1] + cross[2] * n[2] > 0:  # Unreal's front face winds the other way
            idx[t + 1], idx[t + 2] = c, b
    count = len(mesh.p)
    pos = [coord * 100.0 for p in mesh.p for coord in p]
    nrm = [coord for n in mesh.n for coord in n]
    col = bytearray()
    for c in mesh.c:
        rgba = (c[0], c[1], c[2], c[3] if len(c) > 3 else 1.0)
        col += bytes(max(0, min(255, round(ch * 255))) for ch in rgba)
    tmp = f"{path}.tmp"
    with open(tmp, "wb") as f:
        f.write(b"ATM1" + struct.pack("<II", count, len(idx)))
        f.write(struct.pack(f"<{len(pos)}f", *pos))
        f.write(struct.pack(f"<{len(nrm)}f", *nrm))
        f.write(bytes(col))
        f.write(struct.pack(f"<{len(idx)}I", *idx))
    os.replace(tmp, path)
    return count, len(idx) // 3


def build_growth(built, current, out_dir):
    new_regions, settlements, new_towns, buildings = growth(built, current)
    ident = json.dumps([[region_key(r) for r in new_regions],
                        sorted(str(building_key(t, b)) for t in settlements for b in t["buildings"])])
    key = hashlib.sha1(ident.encode()).hexdigest()[:16]
    result = {"key": key, "parts": [], "towns": new_towns, "buildings": buildings}
    if not new_regions and not settlements:
        return result
    os.makedirs(out_dir, exist_ok=True)
    new_ground, new_mesh, road, pads, seed = terrain_grids(current)
    old_ground, old_mesh, _, _, _ = terrain_grids(built)
    meshes = [("terrain", "land", True, terrain_patch(new_ground, new_mesh,
                                                      changed_vertices(new_ground, new_mesh, old_ground, old_mesh, new_regions)))]
    if new_regions:
        meshes.append(("water", "water", False, water_patch(new_ground, old_ground, new_regions)))
        trees, _ = geo.build_trees({**current, "terrain": new_regions}, new_ground, road, pads, seed)
        meshes.append(("trees", "foliage", False, trees))
    if settlements:
        built_mesh, _ = geo.build_buildings({**current, "settlements": settlements}, new_ground, seed)
        meshes.append(("buildings", "building", False, built_mesh))
    for name, look, collide, mesh in meshes:
        if not mesh.i:
            continue
        path = os.path.abspath(os.path.join(out_dir, f"growth-{key}-{name}.atlasmesh"))
        vertices, triangles = write_atlasmesh(path, mesh)
        result["parts"].append({"name": name, "file": path, "look": look, "collide": collide,
                                "vertices": vertices, "triangles": triangles})
    return result


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("usage: atlas_earth_growth.py <built.snapshot.json> <current.snapshot.json> <out_dir>")
    with open(sys.argv[1], encoding="utf-8") as f:
        built_snapshot = json.load(f)
    with open(sys.argv[2], encoding="utf-8") as f:
        current_snapshot = json.load(f)
    print(json.dumps(build_growth(built_snapshot, current_snapshot, sys.argv[3])))
