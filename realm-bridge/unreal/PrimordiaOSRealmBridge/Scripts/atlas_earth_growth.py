"""What Atlas Earth has grown since its map was built, as region tiles Unreal streams in while it plays.

Pure Python (no Unreal), next to atlas_earth_geometry.py and built from the very same generators, so a new town
looks as it will after the next full rebuild of the map:

    python atlas_earth_growth.py <built.snapshot.json> <current.snapshot.json> <out_dir>

`built` is the snapshot the map was built from (build_atlas_earth.py keeps a copy in Saved/AtlasEarth), `current`
the world now. Prints one JSON line:

    {"key": "...", "towns": [5], "buildings": 17, "generated": 3, "reused": 9,
     "parts": [{"name": "terrain", "region": [x0, y0, x1, y1], "key": "...", "file": "<abs>.atlasmesh",
                "look": "land", "collide": true}, ...]}

The growth is cut into tiles, one per realm region (128 m), so a renderer loads only the tiles near the viewer and
the world can grow without the map growing with it (UPrimordiaAtlasLiveSubsystem streams them by distance). A tile
is generated for:

  every new region     its terrain, the shallows' colour over its coast, its trees and its buildings
  every old region     that the world changed: new buildings or roads in it, or a new region beside it (the built
                       map ends in open sea there). Only the ground that differs from the built map, plus the new
                       buildings.

Each tile is generated from the region and its eight neighbours, so neighbouring tiles meet exactly. Terrain over the
built map is lifted LIFT metres so it sits just above what it replaces. A tile's key hashes everything that shapes
it: an unchanged tile keeps its key and its file, and is neither regenerated nor reloaded.

.atlasmesh, little-endian: b"ATM1", uint32 vertex count V, uint32 index count I, float32[V*3] positions in Unreal
centimetres, float32[V*3] normals, uint8[V*4] linear RGBA colours, uint32[I] indices. Triangles are wound the way
Unreal wants them for a front face (clockwise about the normal, seen from outside).
"""
import hashlib
import json
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import atlas_earth_geometry as geo  # noqa: E402

VERSION = 2  # bump when the generated meshes change, so cached tiles are remade
LIFT = 0.02  # metres the terrain sits above the built terrain where both exist
HEIGHT_EPS = 0.01
COLOUR_EPS = 0.004  # linear colour difference that counts as changed


def seed_of(snapshot):
    raw = snapshot.get("seed", "1")
    return int(raw or 1) if str(raw).lstrip("-").isdigit() else sum(map(ord, str(raw)))


def region_key(region):
    return (round(region["origin"]["x"]), round(region["origin"]["y"]))


def extent(region):
    return region["size"] * geo.TILE


def rect(region):
    ox, oy = region["origin"]["x"], region["origin"]["y"]
    return (ox, oy, ox + extent(region), oy + extent(region))


def inside(r, x, y, closed=True):
    x0, y0, x1, y1 = r
    return x0 <= x <= x1 and y0 <= y <= y1 if closed else x0 <= x < x1 and y0 <= y < y1


def building_key(town, building):
    return (town["index"], building.get("id"), round(building["x"], 2), round(building["y"], 2))


def road_key(road):
    return json.dumps([road.get("id"), [(round(p["x"], 2), round(p["y"], 2)) for p in road.get("points", [])]])


def neighbourhood(snapshot, region):
    """The snapshot cut down to a region and its eight neighbours: enough to generate the region exactly."""
    ext = extent(region)
    ox, oy = region["origin"]["x"], region["origin"]["y"]
    near = (ox - ext - 1, oy - ext - 1, ox + 2 * ext + 1, oy + 2 * ext + 1)
    terrain = [r for r in snapshot["terrain"] if inside(near, r["origin"]["x"], r["origin"]["y"])]
    settlements = []
    for town in snapshot["settlements"]:
        kept = [b for b in town["buildings"] if inside(near, b["x"], b["y"])]
        if kept:
            settlements.append({**town, "buildings": kept})
    return {**snapshot, "terrain": terrain, "settlements": settlements}


def shape_of(cut):
    """What a cut snapshot's meshes depend on, for the tile key."""
    return {
        "seed": cut.get("seed"),
        "terrain": [[region_key(r), r["size"], r["tiles"]] for r in cut["terrain"]],
        "buildings": sorted(str(building_key(t, b)) + b["type"] for t in cut["settlements"] for b in t["buildings"]),
        "roads": sorted(road_key(r) for r in cut.get("roads", [])),
    }


def terrain_grids(snapshot):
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


def terrain_tile(ground, mesh, area, old=None):
    """The grid quads inside `area`; over an old region only those touching ground that differs from the built map
    (`old` = its (ground, mesh)). Lifted a little, as their own mesh."""
    nx, ny = ground.nx, ground.ny

    def changed(n):
        if old is None:
            return True
        x, y, z = mesh.p[n]
        k = grid_index(old[0], x, y)
        if k is None:
            return True
        oz, oc = old[1].p[k][2], old[1].c[k]
        return abs(z - oz) > HEIGHT_EPS or max(abs(a - b) for a, b in zip(mesh.c[n], oc)) > COLOUR_EPS
    flags = {}

    def flag(n):
        if n not in flags:
            flags[n] = changed(n)
        return flags[n]
    tile = geo.Mesh()
    remap = {}

    def take(n):
        if n not in remap:
            x, y, z = mesh.p[n]
            remap[n] = tile.vert((x, y, z + LIFT), mesh.n[n], mesh.c[n])
        return remap[n]
    x0, y0, x1, y1 = area
    i0, i1 = max(0, round((x0 - ground.x0) / geo.STEP)), min(nx - 1, round((x1 - ground.x0) / geo.STEP))
    j0, j1 = max(0, round((y0 - ground.y0) / geo.STEP)), min(ny - 1, round((y1 - ground.y0) / geo.STEP))
    for j in range(j0, j1):
        for i in range(i0, i1):
            a, b = j * nx + i, j * nx + i + 1
            c, d = (j + 1) * nx + i, (j + 1) * nx + i + 1
            if flag(a) or flag(b) or flag(c) or flag(d):
                tile.i += [take(a), take(b), take(d), take(a), take(d), take(c)]
    return tile


def water_tile(ground, area):
    """The sea's colour (shallow to deep) inside `area`, just above the built map's sea."""
    full = geo.build_water_mesh(ground)
    tile = geo.Mesh()
    remap = {}
    for t in range(0, len(full.i), 3):
        tri = full.i[t:t + 3]
        if not all(inside(area, full.p[v][0], full.p[v][1]) for v in tri):
            continue
        for v in tri:
            if v not in remap:
                x, y, _ = full.p[v]
                remap[v] = tile.vert((x, y, LIFT / 2), full.n[v], full.c[v])
            tile.i.append(remap[v])
    return tile


def write_atlasmesh(path, mesh):
    """See the module docstring."""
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


PARTS = (("terrain", "land", True), ("water", "water", False), ("trees", "foliage", False), ("buildings", "building", False))


def generate_tile(region, is_new, current, built, new_buildings):
    """{part name: Mesh} for one region tile."""
    cut = neighbourhood(current, region)
    ground, mesh, road, pads, seed = terrain_grids(cut)
    area = rect(region)
    old = None
    if not is_new:
        old_cut = neighbourhood(built, region)
        old_ground, old_mesh, _, _, _ = terrain_grids(old_cut)
        old = (old_ground, old_mesh)
    meshes = {"terrain": terrain_tile(ground, mesh, area, old)}
    if is_new:
        meshes["water"] = water_tile(ground, area)
        meshes["trees"], _ = geo.build_trees({**cut, "terrain": [region]}, ground, road, pads, seed, salt=region_key(region))
    here = [{**t, "buildings": [b for b in t["buildings"] if inside(area, b["x"], b["y"], closed=False)]} for t in new_buildings]
    here = [t for t in here if t["buildings"]]
    if here:
        meshes["buildings"], _ = geo.build_buildings({**cut, "settlements": here}, ground, seed)
    return meshes


def build_growth(built, current, out_dir):
    old_regions = {region_key(r) for r in built["terrain"]}
    old_buildings = {building_key(t, b) for t in built["settlements"] for b in t["buildings"]}
    old_roads = {road_key(r) for r in built.get("roads", [])}
    old_towns = {t["index"] for t in built["settlements"]}
    new_buildings = []
    for town in current["settlements"]:
        fresh = [b for b in town["buildings"] if building_key(town, b) not in old_buildings]
        if fresh:
            new_buildings.append({**town, "buildings": fresh})
    new_roads = [r for r in current.get("roads", []) if road_key(r) not in old_roads]
    new_regions = [r for r in current["terrain"] if region_key(r) not in old_regions]
    new_rects = [rect(r) for r in new_regions]

    def touched(region):
        """An old region the world changed: new buildings or road in it, or a new region beside it."""
        x0, y0, x1, y1 = rect(region)
        if any(inside((x0, y0, x1, y1), b["x"], b["y"]) for t in new_buildings for b in t["buildings"]):
            return True
        if any(inside((x0, y0, x1, y1), p["x"], p["y"]) for r in new_roads for p in r.get("points", [])):
            return True
        return any(nx0 <= x1 and nx1 >= x0 and ny0 <= y1 and ny1 >= y0 for nx0, ny0, nx1, ny1 in new_rects)

    tiles = [(r, True) for r in new_regions] + [(r, False) for r in current["terrain"] if region_key(r) in old_regions and touched(r)]
    result = {"towns": [t["index"] for t in current["settlements"] if t["index"] not in old_towns],
              "buildings": sum(len(t["buildings"]) for t in new_buildings), "generated": 0, "reused": 0, "parts": []}
    if tiles:
        os.makedirs(out_dir, exist_ok=True)
    for region, is_new in tiles:
        x0, y0, x1, y1 = rect(region)
        here = sorted(str(building_key(t, b)) for t in new_buildings for b in t["buildings"] if inside((x0, y0, x1, y1), b["x"], b["y"], closed=False))
        shape = {"v": VERSION, "region": region_key(region), "new": is_new, "now": shape_of(neighbourhood(current, region)),
                 "built": None if is_new else shape_of(neighbourhood(built, region)), "here": here}
        key = hashlib.sha1(json.dumps(shape, sort_keys=True).encode()).hexdigest()[:16]
        name_of = lambda part: os.path.abspath(os.path.join(out_dir, f"tile-{key}-{part}.atlasmesh"))  # noqa: E731
        done = os.path.join(out_dir, f"tile-{key}.done")
        if os.path.exists(done):
            result["reused"] += 1
        else:
            for part, mesh in generate_tile(region, is_new, current, built, new_buildings).items():
                if mesh.i:
                    write_atlasmesh(name_of(part), mesh)
            with open(done, "w", encoding="utf-8") as f:
                f.write("\n")
            result["generated"] += 1
        for part, look, collide in PARTS:
            if os.path.exists(name_of(part)):
                result["parts"].append({"name": part, "region": [x0, y0, x1, y1], "key": f"{key}-{part}",
                                        "file": name_of(part), "look": look, "collide": collide})
    result["key"] = hashlib.sha1("|".join(p["key"] for p in result["parts"]).encode()).hexdigest()[:16]
    return result


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("usage: atlas_earth_growth.py <built.snapshot.json> <current.snapshot.json> <out_dir>")
    with open(sys.argv[1], encoding="utf-8") as f:
        built_snapshot = json.load(f)
    with open(sys.argv[2], encoding="utf-8") as f:
        current_snapshot = json.load(f)
    print(json.dumps(build_growth(built_snapshot, current_snapshot, sys.argv[3])))
