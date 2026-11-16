"""Atlas Earth's visible life: where animals gather, how they wander, and the signs that people live here.

Pure Python like atlas_earth_geometry.py; build_atlas_earth.py calls build_life() after the landscape exists.

  plan_life()     herds and flocks of Creature Forge species (atlas_bestiary.mjs) placed by habitat: deer, boar,
                  foxes and wolves in forest, bison and horses on open grass, goats on hills, ducks on the lakes,
                  herons on the shore, sheep and cows in the farms, chickens around the houses
  wander()        a day of simple wandering for one animal: idle, walk somewhere near its group, idle again; the
                  group's gathering point drifts now and then, so herds stay together as they move
  village_path()  a villager's recorded day (the realm's own schedule) as walk and idle stretches
  caravan_path()  this year's caravans travelling their road, there and back over the day
  props           campfires (stones and logs), signposts naming each town, chimney smoke, flames, bird flocks

Nothing here decides anything about the realm: animals and smoke are scenery, and townsfolk and caravans move
exactly where the snapshot says they went.
"""
import math
import random

from atlas_earth_geometry import Mesh, TIMBER, TILE, blob, box, cone, write_glb

FPS = 30
FRAMES_PER_HOUR = 60
DAY_FRAMES = 24 * FRAMES_PER_HOUR

# Herds per habitat tile: how thinly each species spreads over its ground (a group per N tiles).
SPREAD = {"deer": 150, "boar": 260, "fox": 260, "wolf": 520, "bison": 420, "horse": 480, "goat": 170}
LAKE_GROUPS = {"duck": 14, "heron": 30}  # a group per N water tiles
TOWN_CLEAR = 24.0  # wild animals keep this far from a town's centre


def town_centres(snapshot):
    out = []
    for town in snapshot["settlements"]:
        xs = [b["x"] for b in town["buildings"]] or [town["hall"]["x"]]
        ys = [b["y"] for b in town["buildings"]] or [town["hall"]["y"]]
        out.append((sum(xs) / len(xs), sum(ys) / len(ys)))
    return out


def tiles(snapshot):
    for region in snapshot["terrain"]:
        size, ox, oy = region["size"], region["origin"]["x"], region["origin"]["y"]
        for k, tile in enumerate(region["tiles"]):
            yield ox + (k % size + 0.5) * TILE, oy + (k // size + 0.5) * TILE, tile


def slope_ok(ground, x, y, limit=0.6):
    dz = math.hypot(ground.height(x + 1, y) - ground.height(x - 1, y), ground.height(x, y + 1) - ground.height(x, y - 1)) / 2
    return dz < limit


def plan_life(snapshot, ground, bestiary, seed):
    """Groups of animals: {species, members: [(x, y, z)], roam, speed, floats}."""
    rng = random.Random(f"{seed}-life")
    towns = town_centres(snapshot)
    by_biome = {}
    water = set()
    for x, y, tile in tiles(snapshot):
        by_biome.setdefault(tile["biome"], []).append((x, y))
        if tile["z"] < 0:
            water.add((round(x, 1), round(y, 1)))
    shore = [(x, y) for x, y in by_biome.get("beach", []) + by_biome.get("plains", [])
             if any((round(x + dx, 1), round(y + dy, 1)) in water for dx, dy in ((TILE, 0), (-TILE, 0), (0, TILE), (0, -TILE)))]
    lakes = [(x, y) for x, y in by_biome.get("water", []) if ground.height(x, y) < -0.6]
    species = bestiary["species"]
    groups = []

    def far_from_towns(x, y, clear=TOWN_CLEAR):
        return all(math.hypot(x - tx, y - ty) > clear for tx, ty in towns)

    def add_group(name, cx, cy, count=None):
        spec = species[name]
        lo, hi = spec["group"]
        count = count or rng.randint(lo, hi)
        members = []
        floats = spec.get("floats", False)
        for _ in range(count * 4):
            if len(members) >= count:
                break
            a, r = rng.uniform(0, 2 * math.pi), rng.uniform(0.5, 1.2 + 0.7 * count)
            x, y = cx + math.cos(a) * r, cy + math.sin(a) * r
            h = ground.height(x, y)
            if floats and h > -0.4:
                continue
            if not floats and (h < 0.3 or not slope_ok(ground, x, y)):
                continue
            members.append((x, y, -0.08 if floats else h))
        if members:
            groups.append({"species": name, "centre": (cx, cy), "members": members, "roam": spec["roam"],
                           "speed": spec["speed"], "floats": floats})

    for name, per in SPREAD.items():
        habitat = species[name]["habitat"]
        spots = [p for p in by_biome.get(habitat, []) if far_from_towns(*p) and ground.height(*p) > 0.6]
        for _ in range(max(1, len(by_biome.get(habitat, [])) // per)):
            if spots:
                add_group(name, *rng.choice(spots))
    for name, per in LAKE_GROUPS.items():
        spots = lakes if species[name]["habitat"] == "lake" else shore
        spots = [p for p in spots if far_from_towns(*p, 14.0)]
        for _ in range(min(8, max(1, len(lakes) // per))):
            if spots:
                add_group(name, *rng.choice(spots))

    # Every town has animals in view: a herd grazing in the open just beyond its houses.
    for tx, ty in towns:
        for _ in range(40):
            a, r = rng.uniform(0, 2 * math.pi), rng.uniform(26, 40)
            x, y = tx + math.cos(a) * r, ty + math.sin(a) * r
            h = ground.height(x, y)
            if h > 0.8 and slope_ok(ground, x, y, 0.35) and far_from_towns(x, y, 22.0):
                biome = biome_at(snapshot, x, y)
                pick = {"forest": "deer", "hills": "goat", "mountain": "goat"}.get(biome, rng.choice(("horse", "bison", "deer")))
                add_group(pick, x, y)
                break

    # Livestock: sheep or cows in the farms, chickens around a house in each town.
    for town in snapshot["settlements"]:
        houses = [b for b in town["buildings"] if b["type"] == "house"]
        for b in town["buildings"]:
            if b["type"] == "farm":
                name = "sheep" if rng.random() < 0.65 else "cow"
                lo, hi = species[name]["group"]
                count = rng.randint(lo, hi)
                members = [(b["x"] + rng.uniform(-1.3, 1.3), b["y"] + rng.uniform(-1.2, 1.2)) for _ in range(count)]
                groups.append({"species": name, "centre": (b["x"], b["y"]), "roam": species[name]["roam"],
                               "speed": species[name]["speed"], "floats": False,
                               "members": [(x, y, ground.height(x, y)) for x, y in members]})
        if houses:
            b = rng.choice(houses)
            cx, cy = b["x"] + rng.choice((-2.6, 2.6)), b["y"] + rng.choice((-2.6, 2.6))
            lo, hi = species["chicken"]["group"]
            members = [(cx + rng.uniform(-1.2, 1.2), cy + rng.uniform(-1.2, 1.2)) for _ in range(rng.randint(lo, hi))]
            groups.append({"species": "chicken", "centre": (cx, cy), "roam": species["chicken"]["roam"],
                           "speed": species["chicken"]["speed"], "floats": False,
                           "members": [(x, y, ground.height(x, y)) for x, y in members]})
    return groups


def biome_at(snapshot, x, y):
    for region in snapshot["terrain"]:
        size, ox, oy = region["size"], region["origin"]["x"], region["origin"]["y"]
        col, row = int((x - ox) // TILE), int((y - oy) // TILE)
        if 0 <= col < size and 0 <= row < size:
            return region["tiles"][row * size + col]["biome"]
    return None


def heading(x0, y0, x1, y1):
    return math.degrees(math.atan2(y1 - y0, x1 - x0))


def wander(group, start, ground, rng):
    """One animal's day: [(frame0, frame1, 'idle'|'walk', (x0, y0, z0), (x1, y1, z1), heading_degrees)]."""
    cx, cy = group["centre"]
    focus = [cx, cy]
    roam, speed, floats = group["roam"], group["speed"], group["floats"]
    x, y, z = start
    face = rng.uniform(-180, 180)
    frame = 0
    next_drift = rng.randint(300, 700)
    out = []
    while frame < DAY_FRAMES:
        idle = rng.randint(70, 260)
        out.append((frame, min(frame + idle, DAY_FRAMES), "idle", (x, y, z), (x, y, z), face))
        frame += idle
        if frame >= DAY_FRAMES:
            break
        if frame > next_drift:  # the herd moves on together
            a, r = rng.uniform(0, 2 * math.pi), rng.uniform(0, roam)
            fx, fy = cx + math.cos(a) * r, cy + math.sin(a) * r
            if floats == (ground.height(fx, fy) < -0.4) and (floats or ground.height(fx, fy) > 0.3):
                focus = [fx, fy]
            next_drift = frame + rng.randint(400, 800)
        for _ in range(8):
            a, r = rng.uniform(0, 2 * math.pi), rng.uniform(0.6, 2.5 + min(roam, 4.0) * 0.4)
            nx, ny = focus[0] + math.cos(a) * r, focus[1] + math.sin(a) * r
            h = ground.height(nx, ny)
            if (floats and h < -0.4) or (not floats and h > 0.3 and slope_ok(ground, nx, ny)):
                break
        else:
            continue
        nz = -0.08 if floats else h
        dist = math.hypot(nx - x, ny - y)
        if dist < 0.3:
            continue
        frames = max(15, int(dist / speed * FPS))
        face = heading(x, y, nx, ny)
        out.append((frame, min(frame + frames, DAY_FRAMES), "walk", (x, y, z), (nx, ny, nz), face))
        frame += frames
        x, y, z = nx, ny, nz
    return out


def village_path(person, ground, offset):
    """A villager's day from the snapshot track, shifted by `offset` so people sharing a spot stand apart."""
    track = person.get("track") or []
    ox, oy = offset
    out = []
    for a, b in zip(track, track[1:]):
        f0, f1 = round(a["h"] * FRAMES_PER_HOUR), round(b["h"] * FRAMES_PER_HOUR)
        if f1 <= f0:
            continue
        p0 = (a["x"] + ox, a["y"] + oy)
        p1 = (b["x"] + ox, b["y"] + oy)
        moving = math.hypot(p1[0] - p0[0], p1[1] - p0[1]) > 0.2
        face = heading(*p0, *p1) if moving else None
        out.append((f0, f1, "walk" if moving else "idle", (*p0, ground.height(*p0)), (*p1, ground.height(*p1)), face))
    last = None
    for k, seg in enumerate(out):  # standing still keeps the way you last walked
        if seg[5] is None:
            out[k] = seg[:5] + (last if last is not None else 90.0,)
        last = out[k][5]
    return out


def position_at(path, frame):
    for f0, f1, _, p0, p1, face in path:
        if f0 <= frame <= f1:
            t = 0 if f1 == f0 else (frame - f0) / (f1 - f0)
            return tuple(a + (b - a) * t for a, b in zip(p0, p1)), face
    return (path[-1][4], path[-1][5]) if path else ((0, 0, 0), 0)


def road_polyline(road, ground):
    pts = [(p["x"], p["y"]) for p in road.get("points", [])]
    lengths = [0.0]
    for a, b in zip(pts, pts[1:]):
        lengths.append(lengths[-1] + math.hypot(b[0] - a[0], b[1] - a[1]))

    def at(u):
        d = u * lengths[-1]
        for k in range(1, len(pts)):
            if lengths[k] >= d:
                t = (d - lengths[k - 1]) / max(lengths[k] - lengths[k - 1], 1e-6)
                x = pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * t
                y = pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * t
                return x, y, max(ground.height(x, y), 0.55)
        x, y = pts[-1]
        return x, y, max(ground.height(x, y), 0.55)
    return at, lengths[-1]


def caravan_path(road, ground, phase, side):
    """A caravan's day on its road: out to the far town and back, `phase` (0..1) through the trip at midnight."""
    at, length = road_polyline(road, ground)
    if length < 4:
        return []
    out = []
    step = 20
    prev = None
    for f in range(0, DAY_FRAMES + step, step):
        w = (phase + f / DAY_FRAMES) % 1.0
        u = 2 * w if w < 0.5 else 2 - 2 * w
        x, y, z = at(min(max(u, 0.0), 1.0))
        # Keep to one side of the road, on the side of travel.
        ahead = at(min(max(u + (0.01 if w < 0.5 else -0.01), 0.0), 1.0))
        face = heading(x, y, ahead[0], ahead[1])
        rad = math.radians(face + 90)
        x, y = x + math.cos(rad) * side, y + math.sin(rad) * side
        cur = (f, (x, y, z), face)
        if prev:
            out.append((prev[0], min(cur[0], DAY_FRAMES), "walk", prev[1], cur[1], cur[2]))
        prev = cur
    return out


# ---------------------------------------------------------------- props

def campfire_sites(snapshot, ground, rng):
    """One fire at each town's edge, and a travellers' camp beside each road a caravan used this year."""
    sites = []
    pads = ground.pads
    for (tx, ty), town in zip(town_centres(snapshot), snapshot["settlements"]):
        for _ in range(60):
            a, r = rng.uniform(0, 2 * math.pi), rng.uniform(8.0, 12.0)
            x, y = tx + math.cos(a) * r, ty + math.sin(a) * r
            if ground.height(x, y) > 0.6 and slope_ok(ground, x, y, 0.25) and all(math.hypot(x - px, y - py) > rr + 2.5 for px, py, rr, _ in pads):
                sites.append({"kind": "town", "town": town["name"], "x": x, "y": y, "z": ground.height(x, y)})
                break
    for road in caravan_roads(snapshot):
        at, length = road_polyline(road, ground)
        for u in (0.5, 0.42, 0.58, 0.35, 0.65):
            x, y, _ = at(u)
            ahead = at(min(u + 0.02, 1.0))
            rad = math.radians(heading(x, y, ahead[0], ahead[1]) + 90)
            x, y = x + math.cos(rad) * 4.5, y + math.sin(rad) * 4.5
            if ground.height(x, y) > 0.6 and slope_ok(ground, x, y, 0.3):
                sites.append({"kind": "camp", "road": road["id"], "x": x, "y": y, "z": ground.height(x, y)})
                break
    return sites


def caravan_roads(snapshot):
    caravans = snapshot.get("caravans") or []
    if not caravans:
        return []
    latest = max(c.get("year", 0) for c in caravans)
    ids = {c.get("road") for c in caravans if c.get("year") == latest}
    return [r for r in snapshot.get("roads", []) if r["id"] in ids]


def campfire(mesh, fire, x, y, z, rng):
    for k in range(9):
        a = 2 * math.pi * k / 9
        blob(mesh, x + math.cos(a) * 0.55, y + math.sin(a) * 0.55, z + 0.06, 0.14, 0.14, 0.1, (0.45, 0.43, 0.40), rng)
    for k in range(4):
        a = rng.uniform(0, math.pi)
        box(mesh, x, y, z + 0.06 + 0.08 * k, 0.9, 0.11, 0.11, a, (0.32, 0.22, 0.14))
    for k, (h, r, c) in enumerate(((0.9, 0.32, (1.0, 0.45, 0.08)), (0.7, 0.22, (1.0, 0.72, 0.18)), (0.45, 0.14, (1.0, 0.92, 0.55)))):
        cone(fire, x + rng.uniform(-0.05, 0.05), y + rng.uniform(-0.05, 0.05), z + 0.15, r, h, 6, c, yaw=rng.uniform(0, 6))
    fire.marks.append(("fire", x, y, z + 0.6))
    # Two logs to sit on.
    for s in (-1, 1):
        box(mesh, x + s * 1.3, y, z, 0.35, 1.5, 0.35, 0.0, (0.36, 0.25, 0.15))


def signpost(mesh, x, y, z, yaw):
    """A board on two posts; build_atlas_earth.py writes the town's name on both faces."""
    r = (math.cos(yaw), math.sin(yaw))
    for s in (-1, 1):
        box(mesh, x + r[0] * s * 1.0, y + r[1] * s * 1.0, z - 0.3, 0.14, 0.14, 2.6, yaw, TIMBER)
    box(mesh, x, y, z + 1.45, 2.4, 0.08, 0.75, yaw, (0.55, 0.40, 0.24))


def sign_sites(snapshot, ground):
    """Where the road into each town reaches its edge, beside the road, board across the way in."""
    out = []
    for (tx, ty), town in zip(town_centres(snapshot), snapshot["settlements"]):
        best = None
        for road in snapshot.get("roads", []):
            for p in road.get("points", []):
                d = math.hypot(p["x"] - tx, p["y"] - ty)
                if 9.0 <= d <= 14.0 and (best is None or abs(d - 11) < best[0]):
                    best = (abs(d - 11), p["x"], p["y"])
        if best:
            _, px, py = best
            out_dir = math.atan2(py - ty, px - tx)
        else:
            out_dir = math.radians(135)
            px, py = tx + math.cos(out_dir) * 11, ty + math.sin(out_dir) * 11
        side = out_dir + math.pi / 2
        x, y = px + math.cos(side) * 2.8, py + math.sin(side) * 2.8
        out.append({"town": town["name"], "x": x, "y": y, "z": ground.height(x, y), "yaw": side,
                    "faces": math.degrees(out_dir)})
    return out


def smoke(mesh, x, y, z, rng, wind=(0.5, -0.25)):
    """Puffs rising from a chimney and drifting downwind, fading as they go."""
    for k in range(7):
        t = k / 6
        r = 0.22 + 0.55 * t
        px = x + wind[0] * 3.2 * t * t + rng.uniform(-0.1, 0.1)
        py = y + wind[1] * 3.2 * t * t + rng.uniform(-0.1, 0.1)
        grey = 0.78 + 0.12 * t
        blob(mesh, px, py, z + 0.25 + 3.6 * t, r, r, r * 0.9, (grey, grey, grey * 1.02, 0.55 * (1 - t) ** 1.2 + 0.05), rng, bottom_dark=0.92)


def bird(mesh, x, y, z, yaw, span):
    """A gliding bird: two swept wings in a shallow V, faces on both sides."""
    c, s = math.cos(yaw), math.sin(yaw)

    def P(u, v, h):
        return (x + u * c - v * s, y + u * s + v * c, z + h)
    body = (0.10, 0.09, 0.08)
    for side in (-1, 1):
        a, b, tip = P(0.12, 0, 0), P(-0.15, 0, 0), P(-0.18, side * span / 2, span * 0.12)
        mesh.tri(a, b, tip, body, (x, y, z - 1))
        mesh.tri(a, b, tip, body, (x, y, z + 1))


def flock_mesh(rng, birds=14, radius=9.0):
    mesh = Mesh()
    for k in range(birds):
        a = 2 * math.pi * k / birds + rng.uniform(-0.2, 0.2)
        r = radius * rng.uniform(0.7, 1.1)
        # Flying anticlockwise around the flock's centre: heading is the tangent.
        bird(mesh, math.cos(a) * r, math.sin(a) * r, rng.uniform(-1.5, 1.5), a + math.pi / 2, rng.uniform(0.7, 1.0))
    return mesh


def flock_sites(snapshot, ground, groups, rng, count=7):
    """Over forests and lakes, high enough to read against the sky from the town cameras."""
    spots = [g["centre"] for g in groups if g["species"] in ("deer", "duck", "heron", "goat", "boar")]
    rng.shuffle(spots)
    out = []
    for cx, cy in spots[:count]:
        out.append((cx, cy, max(ground.height(cx, cy), 0.0) + rng.uniform(26.0, 40.0), rng.uniform(0.6, 1.0)))
    return out


def build_life(snapshot, ground, bestiary, out_dir, seed):
    """Props meshes and the plan for every moving thing. Returns (files, plan)."""
    import os
    rng = random.Random(f"{seed}-props")
    props, fire, puffs = Mesh(), Mesh(), Mesh()
    fires = campfire_sites(snapshot, ground, rng)
    for site in fires:
        campfire(props, fire, site["x"], site["y"], site["z"], rng)
    signs = sign_sites(snapshot, ground)
    for sign in signs:
        signpost(props, sign["x"], sign["y"], sign["z"], sign["yaw"])
    chimneys = [m for m in ground.marks if m[0] == "chimney"]
    for _, x, y, z in chimneys:
        smoke(puffs, x, y, z, rng)
    for site in fires:
        smoke(puffs, site["x"], site["y"], site["z"] + 0.8, rng)
    groups = plan_life(snapshot, ground, bestiary, seed)
    flocks = flock_sites(snapshot, ground, groups, rng)
    files = {}
    for name, mesh in (("props", props), ("fire", fire), ("smoke", puffs), ("flock", flock_mesh(rng))):
        if mesh.i:
            files[name] = os.path.join(out_dir, f"{name}.glb")
            write_glb(files[name], mesh, name)
    plan = {"groups": groups, "fires": fires, "signs": signs, "flocks": flocks, "chimneys": len(chimneys),
            "caravan_roads": caravan_roads(snapshot)}
    return files, plan
