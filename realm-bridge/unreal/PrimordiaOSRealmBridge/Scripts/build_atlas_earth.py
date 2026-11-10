"""Editor script: builds the Atlas Earth map from a realm snapshot.

Atlas Earth is a Masterplane realm (studio-wt: src/orchestrator/realms/atlas-earth) whose agents found settlements on
their own and record them in realm memory. That realm writes a render snapshot (run.mjs --snapshot <file>); this
script turns the snapshot into actors. Unreal only draws what the realm recorded: it makes no decisions, and
rebuilding from the same snapshot gives the same map.

    PRIM_ATLAS_SNAPSHOT=<snapshot.json> UnrealEditor-Cmd.exe <uproject> -run=pythonscript -script=build_atlas_earth.py

or with the look-dev skill's ue_run.ps1 -BuildScript (set PRIM_ATLAS_SNAPSHOT first). Builds
/PrimordiaOSRealmBridge/Maps/AtlasEarth with cameras HeroCamera (the whole realm), Settlement_<n> (each town) and
DayCamera (the first town's daily life).

A version 2 snapshot also carries the villagers' day: LS_AtlasDay plays it (2 seconds per game hour) with every
villager walking their recorded track and the sun crossing the sky, and the map's LevelSequenceActor loops it,
so pressing Play shows the day. Render it with the look-dev skill's render_sequence.py.

Snapshot units are metres: +X east (tile column), +Y south (tile row), +Z up. Terrain arrives as 1 m terraces;
runs of equal tiles along a row become one block, which keeps a 3-region realm to about a thousand actors.
"""
import json
import math
import os

import unreal

SNAPSHOT = os.environ.get("PRIM_ATLAS_SNAPSHOT")
PACKAGE_DIR = "/PrimordiaOSRealmBridge/AtlasEarth"
MAP = "/PrimordiaOSRealmBridge/Maps/AtlasEarth"

MEL = unreal.MaterialEditingLibrary
TOOLS = unreal.AssetToolsHelpers.get_asset_tools()
ACTORS = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
LEVELS = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)

CUBE = "/Engine/BasicShapes/Cube"
CONE = "/Engine/BasicShapes/Cone"
CYLINDER = "/Engine/BasicShapes/Cylinder"
SPHERE = "/Engine/BasicShapes/Sphere"
PLANE = "/Engine/BasicShapes/Plane"

LAND_LIFT = 0.3  # land sits just above the water plane at z = 0, so beaches don't flicker against it
FLOOR = -3.0  # bottom of every terrain block

SURFACES = {
    # name: (colour, roughness)
    "water": ((0.03, 0.16, 0.30), 0.06),
    "seabed": ((0.30, 0.27, 0.18), 0.9),
    "beach": ((0.70, 0.62, 0.40), 0.9),
    "plains": ((0.25, 0.42, 0.12), 0.85),
    "forest": ((0.07, 0.22, 0.07), 0.9),
    "hills": ((0.36, 0.32, 0.20), 0.9),
    "mountain": ((0.48, 0.48, 0.50), 0.8),
    "wall": ((0.72, 0.66, 0.54), 0.8),
    "hall_wall": ((0.80, 0.76, 0.66), 0.7),
    "roof": ((0.42, 0.14, 0.07), 0.6),
    "hall_roof": ((0.55, 0.10, 0.06), 0.5),
    "stone": ((0.42, 0.42, 0.42), 0.9),
    "farm": ((0.70, 0.56, 0.16), 0.95),
    "villager": ((0.10, 0.25, 0.62), 0.6),
    "elder": ((0.45, 0.10, 0.50), 0.6),
    "grower": ((0.45, 0.55, 0.10), 0.6),
    "crafter": ((0.62, 0.22, 0.08), 0.6),
    "market_stone": ((0.62, 0.58, 0.50), 0.85),
    "awning": ((0.90, 0.86, 0.72), 0.7),
    "skin": ((0.80, 0.58, 0.42), 0.6),
}


# ---------------------------------------------------------------- assets

def load_or_create(cls, name, factory):
    asset = unreal.load_asset(f"{PACKAGE_DIR}/{name}")
    if asset:
        if cls is unreal.Material:
            MEL.delete_all_material_expressions(asset)
        return asset
    return TOOLS.create_asset(name, PACKAGE_DIR, cls, factory)


def save(asset):
    path = asset.get_path_name().split(".")[0]
    if not unreal.EditorAssetLibrary.save_asset(path, only_if_is_dirty=False):
        raise RuntimeError(f"could not save {path}")


def build_surface_material():
    """One opaque material with Color and Roughness parameters; every surface is an instance of it."""
    m = load_or_create(unreal.Material, "M_AtlasSurface", unreal.MaterialFactoryNew())
    color = MEL.create_material_expression(m, unreal.MaterialExpressionVectorParameter, -400, 0)
    color.set_editor_property("parameter_name", "Color")
    color.set_editor_property("default_value", unreal.LinearColor(0.5, 0.5, 0.5, 1.0))
    rough = MEL.create_material_expression(m, unreal.MaterialExpressionScalarParameter, -400, 220)
    rough.set_editor_property("parameter_name", "Roughness")
    rough.set_editor_property("default_value", 0.8)
    MEL.connect_material_property(color, "", unreal.MaterialProperty.MP_BASE_COLOR)
    MEL.connect_material_property(rough, "", unreal.MaterialProperty.MP_ROUGHNESS)
    MEL.recompile_material(m)
    save(m)
    return m


def build_surfaces(parent):
    surfaces = {}
    for name, (rgb, roughness) in SURFACES.items():
        mi = load_or_create(unreal.MaterialInstanceConstant, f"MI_Atlas_{name}", unreal.MaterialInstanceConstantFactoryNew())
        MEL.set_material_instance_parent(mi, parent)
        MEL.clear_all_material_instance_parameters(mi)
        # The table is in display (sRGB) values; the material wants linear ones.
        linear = [channel ** 2.2 for channel in rgb]
        MEL.set_material_instance_vector_parameter_value(mi, "Color", unreal.LinearColor(*linear, 1.0))
        MEL.set_material_instance_scalar_parameter_value(mi, "Roughness", roughness)
        MEL.update_material_instance(mi)
        save(mi)
        surfaces[name] = mi
    return surfaces


# ---------------------------------------------------------------- level helpers

def m_to_cm(x, y, z):
    return unreal.Vector(x * 100.0, y * 100.0, z * 100.0)


def spawn(cls, loc_m, rotation=None, folder="AtlasEarth", label=None):
    actor = ACTORS.spawn_actor_from_class(cls, m_to_cm(*loc_m), rotation or unreal.Rotator())
    actor.set_folder_path(folder)
    if label:
        actor.set_actor_label(label)
    return actor


def shape(mesh, center_m, size_m, material, folder, label=None, yaw=0.0, shadows=True):
    """Engine basic shapes are 1 m across and centred, so scale is the size in metres."""
    actor = spawn(unreal.StaticMeshActor, center_m, unreal.Rotator(roll=0.0, pitch=0.0, yaw=yaw), folder, label)
    comp = actor.static_mesh_component
    comp.set_mobility(unreal.ComponentMobility.STATIC)
    comp.set_static_mesh(unreal.load_asset(mesh))
    comp.set_material(0, material)
    comp.set_cast_shadow(shadows)
    actor.set_actor_scale3d(unreal.Vector(*size_m))
    return actor


def look_at(src_m, dst_m):
    return unreal.MathLibrary.find_look_at_rotation(m_to_cm(*src_m), m_to_cm(*dst_m))


def open_map():
    if unreal.load_asset(MAP):
        if not LEVELS.load_level(MAP):
            raise RuntimeError(f"could not load {MAP}")
        for actor in ACTORS.get_all_level_actors():
            if not isinstance(actor, (unreal.WorldSettings, unreal.Brush)):
                ACTORS.destroy_actor(actor)
    elif not LEVELS.new_level(MAP):
        raise RuntimeError(f"could not create {MAP}")


# ---------------------------------------------------------------- the realm

def top_of(tile_z):
    return tile_z + LAND_LIFT if tile_z >= 0 else float(tile_z)


def build_terrain(snapshot, surfaces):
    tile = snapshot["tile_m"]
    blocks = 0
    for region in snapshot["terrain"]:
        folder = f"AtlasEarth/Terrain/Region_{region['id']}"
        size, ox, oy = region["size"], region["origin"]["x"], region["origin"]["y"]
        tiles = region["tiles"]
        for row in range(size):
            col = 0
            while col < size:
                first = tiles[row * size + col]
                key = (first["biome"], first["z"])
                end = col + 1
                while end < size and (tiles[row * size + end]["biome"], tiles[row * size + end]["z"]) == key:
                    end += 1
                top = top_of(first["z"])
                material = surfaces["seabed" if first["biome"] == "water" else first["biome"]]
                length = (end - col) * tile
                shape(CUBE, (ox + col * tile + length / 2, oy + (row + 0.5) * tile, (top + FLOOR) / 2),
                      (length, tile, top - FLOOR), material, folder, shadows=first["z"] > 0)
                blocks += 1
                col = end
        # The sea: one plane over the region at z = 0.
        extent = size * tile
        shape(PLANE, (ox + extent / 2, oy + extent / 2, 0.0), (extent, extent, 1.0), surfaces["water"], folder,
              label=f"Water_{region['id']}", shadows=False)
    return blocks


def building(kind, base, surfaces, folder, label):
    x, y, z = base["x"], base["y"], top_of(base["z"])
    if kind == "hall":
        shape(CUBE, (x, y, z + 2.25), (3.6, 3.6, 4.5), surfaces["hall_wall"], folder, label)
        shape(CONE, (x, y, z + 4.5 + 1.4), (4.4, 4.4, 2.8), surfaces["hall_roof"], folder, f"{label}_Roof")
    elif kind == "house":
        shape(CUBE, (x, y, z + 1.2), (2.8, 2.8, 2.4), surfaces["wall"], folder, label)
        shape(CONE, (x, y, z + 2.4 + 0.9), (3.4, 3.4, 1.8), surfaces["roof"], folder, f"{label}_Roof")
    elif kind == "well":
        shape(CYLINDER, (x, y, z + 0.5), (1.4, 1.4, 1.0), surfaces["stone"], folder, label)
        shape(CYLINDER, (x, y, z + 1.01), (1.0, 1.0, 0.02), surfaces["water"], folder, f"{label}_Water", shadows=False)
    elif kind == "farm":
        shape(CUBE, (x, y, z + 0.12), (3.8, 3.8, 0.24), surfaces["farm"], folder, label, shadows=False)
    elif kind == "market":
        shape(CUBE, (x, y, z + 0.06), (3.8, 3.8, 0.12), surfaces["market_stone"], folder, label, shadows=False)
        for n, (dx, dy) in enumerate(((-0.9, -0.9), (0.9, 0.9))):
            shape(CUBE, (x + dx, y + dy, z + 0.5), (1.1, 0.6, 0.8), surfaces["wall"], folder, f"{label}_Stall{n + 1}")
            shape(CONE, (x + dx, y + dy, z + 1.9), (1.6, 1.6, 0.9), surfaces["awning"], folder, f"{label}_Awning{n + 1}")


JOB_SURFACE = {"elder": "elder", "farmer": "grower", "miller": "grower", "mason": "crafter", "smith": "crafter"}
BODY_Z = 0.6  # the body cylinder's centre above the ground


def villager(person, surfaces, folder, label):
    """A body with its head attached, both movable, so a sequence can walk the body and the head follows."""
    x, y, z = person["x"], person["y"], top_of(person["z"])
    job = person.get("job", person.get("trade"))
    body = shape(CYLINDER, (x, y, z + BODY_Z), (0.5, 0.5, 1.2), surfaces[JOB_SURFACE.get(job, "villager")], folder, label)
    head = shape(SPHERE, (x, y, z + 1.42), (0.42, 0.42, 0.42), surfaces["skin"], folder, f"{label}_Head")
    for actor in (body, head):
        actor.static_mesh_component.set_mobility(unreal.ComponentMobility.MOVABLE)
    head.attach_to_actor(body, "", unreal.AttachmentRule.KEEP_WORLD, unreal.AttachmentRule.KEEP_WORLD,
                         unreal.AttachmentRule.KEEP_WORLD, False)
    return body


def label(text, loc_m, face_m, folder, size_cm=280.0):
    actor = spawn(unreal.TextRenderActor, loc_m, folder=folder, label=f"Label_{text.split(' ')[0]}")
    comp = actor.text_render
    comp.set_editor_property("text", text)
    comp.set_editor_property("world_size", size_cm)
    comp.set_editor_property("horizontal_alignment", unreal.HorizTextAligment.EHTA_CENTER)
    comp.set_editor_property("text_render_color", unreal.Color(r=255, g=244, b=214, a=255))
    # Text faces +X; turn it toward the viewpoint.
    actor.set_actor_rotation(unreal.Rotator(roll=0.0, pitch=0.0, yaw=look_at(loc_m, face_m).yaw), False)


def build_settlements(snapshot, surfaces, hero_eye):
    walkers = []
    for town in snapshot["settlements"]:
        folder = f"AtlasEarth/Settlements/{town['name']}"
        counts = {}
        for b in town["buildings"]:
            counts[b["type"]] = counts.get(b["type"], 0) + 1
            building(b["type"], b, surfaces, folder, f"{town['name']}_{b['type'].capitalize()}{counts[b['type']]}")
        for n, person in enumerate(town["villagers"]):
            body = villager(person, surfaces, f"{folder}/People", f"{town['name']}_{person['name']}_{n}")
            walkers.append((body, person))
        hall = town["hall"]
        label(f"{town['name']} ({town['population']})", (hall["x"], hall["y"], top_of(hall["z"]) + 11.0), hero_eye, folder)
    return walkers


def build_lighting():
    folder = "AtlasEarth/Sky"
    sun = spawn(unreal.DirectionalLight, (0, 0, 200), unreal.Rotator(roll=0.0, pitch=-38.0, yaw=-55.0), folder, "Sun")
    sc = sun.get_component_by_class(unreal.DirectionalLightComponent)
    sc.set_mobility(unreal.ComponentMobility.MOVABLE)
    sc.set_intensity(8.0)
    sc.set_light_color(unreal.LinearColor(1.0, 0.94, 0.84))
    sc.set_editor_property("atmosphere_sun_light", True)
    # A faint, cool moon so night is dim rather than black when the day sequence turns the sun under.
    moon = spawn(unreal.DirectionalLight, (0, 0, 210), unreal.Rotator(roll=0.0, pitch=-50.0, yaw=120.0), folder, "Moon")
    mc = moon.get_component_by_class(unreal.DirectionalLightComponent)
    mc.set_mobility(unreal.ComponentMobility.MOVABLE)
    mc.set_intensity(0.6)
    mc.set_light_color(unreal.LinearColor(0.55, 0.65, 1.0))
    mc.set_cast_shadows(False)
    spawn(unreal.SkyAtmosphere, (0, 0, 0), folder=folder, label="SkyAtmosphere")
    sky = spawn(unreal.SkyLight, (0, 0, 150), folder=folder, label="SkyLight")
    skc = sky.get_component_by_class(unreal.SkyLightComponent)
    skc.set_mobility(unreal.ComponentMobility.MOVABLE)
    skc.set_editor_property("real_time_capture", True)
    skc.set_intensity(1.0)
    fog = spawn(unreal.ExponentialHeightFog, (0, 0, 0), folder=folder, label="HeightFog")
    fc = fog.get_component_by_class(unreal.ExponentialHeightFogComponent)
    fc.set_fog_density(0.004)
    fc.set_fog_height_falloff(0.03)
    ppv = spawn(unreal.PostProcessVolume, (0, 0, 0), folder="AtlasEarth", label="AtlasLook")
    ppv.set_editor_property("unbound", True)
    s = ppv.get_editor_property("settings")
    for k, v in {
        "dynamic_global_illumination_method": unreal.DynamicGlobalIlluminationMethod.LUMEN,
        "reflection_method": unreal.ReflectionMethod.LUMEN,
        "auto_exposure_min_brightness": 1.0,
        "auto_exposure_max_brightness": 1.0,
    }.items():
        s.set_editor_property(k, v)
        s.set_editor_property(f"override_{k}", True)
    ppv.set_editor_property("settings", s)
    return sun


def realm_center(snapshot):
    halls = [town["hall"] for town in snapshot["settlements"]]
    if not halls:
        region = snapshot["terrain"][0]
        extent = region["size"] * snapshot["tile_m"]
        return (region["origin"]["x"] + extent / 2, region["origin"]["y"] + extent / 2, 0.0)
    return (sum(h["x"] for h in halls) / len(halls), sum(h["y"] for h in halls) / len(halls), 0.0)


def build_cameras(snapshot, hero_eye, center):
    cam = spawn(unreal.CameraActor, hero_eye, look_at(hero_eye, center), label="HeroCamera")
    cam.camera_component.set_editor_property("field_of_view", 70.0)
    cam.set_editor_property("auto_activate_for_player", unreal.AutoReceiveInput.PLAYER0)
    spawn(unreal.PlayerStart, hero_eye, look_at(hero_eye, center), label="PlayerStart")
    for town in snapshot["settlements"]:
        hall = town["hall"]
        target = (hall["x"], hall["y"], top_of(hall["z"]) + 1.5)
        eye = (hall["x"] - 22.0, hall["y"] + 26.0, target[2] + 16.0)
        shot = spawn(unreal.CameraActor, eye, look_at(eye, target), label=f"Settlement_{town['index'] + 1}")
        shot.camera_component.set_editor_property("field_of_view", 60.0)
    if snapshot["settlements"]:
        # Higher and wider than Settlement_1, so the farms, the market and the walks between them are in view.
        hall = snapshot["settlements"][0]["hall"]
        target = (hall["x"], hall["y"] + 2.0, top_of(hall["z"]))
        eye = (hall["x"] - 26.0, hall["y"] + 30.0, target[2] + 24.0)
        day = spawn(unreal.CameraActor, eye, look_at(eye, target), label="DayCamera")
        day.camera_component.set_editor_property("field_of_view", 65.0)


# ---------------------------------------------------------------- the day, as a sequence

FPS = 30
FRAMES_PER_HOUR = 60  # two seconds of sequence per game hour: a day plays in 48 seconds
DAY_FRAMES = 24 * FRAMES_PER_HOUR
SEQUENCE = "LS_AtlasDay"
TRANSFORM_CHANNELS = ("Location.X", "Location.Y", "Location.Z", "Rotation.X", "Rotation.Y", "Rotation.Z",
                      "Scale.X", "Scale.Y", "Scale.Z")


def day_sequence():
    seq = unreal.load_asset(f"{PACKAGE_DIR}/{SEQUENCE}")
    if seq:
        # Bindings point at the previous build's actors, which open_map destroyed: start clean.
        for binding in seq.get_bindings():
            binding.remove()
    else:
        seq = TOOLS.create_asset(SEQUENCE, PACKAGE_DIR, unreal.LevelSequence, unreal.LevelSequenceFactoryNew())
    seq.set_display_rate(unreal.FrameRate(FPS, 1))
    seq.set_playback_start(0)
    seq.set_playback_end(DAY_FRAMES)
    return seq


def transform_channels(seq, actor):
    """A transform track on the actor whose unkeyed channels hold the actor's current transform."""
    track = seq.add_possessable(actor).add_track(unreal.MovieScene3DTransformTrack)
    section = track.add_section()
    section.set_range(0, DAY_FRAMES)
    found = section.get_all_channels()
    names = [channel.get_name() for channel in found]
    channels = dict(zip(names, found)) if set(TRANSFORM_CHANNELS) <= set(names) else dict(zip(TRANSFORM_CHANNELS, found))
    loc, r, sc = actor.get_actor_location(), actor.get_actor_rotation(), actor.get_actor_scale3d()
    for name, value in zip(TRANSFORM_CHANNELS, (loc.x, loc.y, loc.z, r.roll, r.pitch, r.yaw, sc.x, sc.y, sc.z)):
        channels[name].set_default(value)
    return channels


def add_keys(channel, keys):
    """keys: (frame, value) in time order; when two land on one frame, the later one wins."""
    for frame, value in dict(keys).items():
        channel.add_key(unreal.FrameNumber(frame), value, 0.0, unreal.SequenceTimeUnit.DISPLAY_RATE,
                        unreal.MovieSceneKeyInterpolation.LINEAR)


SUNRISE, SUNSET = 5.0, 21.0  # a long summer day, so the town's evening is still lit


def sun_angles(hour):
    """Pitch and yaw of the sun: up in the east at sunrise, highest at 13, down in the west at sunset."""
    span = SUNSET - SUNRISE
    elevation = math.sin(math.pi * (hour - SUNRISE) / span)
    return -max(elevation, -0.3) * 55.0, -100.0 + (hour - SUNRISE) / span * 160.0


def build_day_sequence(day, walkers, sun):
    seq = day_sequence()
    for body, person in walkers:
        track = person.get("track") or []
        if not track:
            continue
        channels = transform_channels(seq, body)
        frames = [round(key["h"] * FRAMES_PER_HOUR) for key in track]
        add_keys(channels["Location.X"], [(f, key["x"] * 100.0) for f, key in zip(frames, track)])
        add_keys(channels["Location.Y"], [(f, key["y"] * 100.0) for f, key in zip(frames, track)])
        add_keys(channels["Location.Z"], [(f, (top_of(key["z"]) + BODY_Z) * 100.0) for f, key in zip(frames, track)])
    channels = transform_channels(seq, sun)
    hours = range(25)
    add_keys(channels["Rotation.Y"], [(h * FRAMES_PER_HOUR, sun_angles(h)[0]) for h in hours])
    add_keys(channels["Rotation.Z"], [(h * FRAMES_PER_HOUR, sun_angles(h)[1]) for h in hours])
    save(seq)
    player = spawn(unreal.LevelSequenceActor, (0, 0, 0), folder="AtlasEarth", label="AtlasDayPlayer")
    player.set_sequence(seq)
    settings = player.get_editor_property("playback_settings")
    settings.set_editor_property("auto_play", True)
    loop = settings.get_editor_property("loop_count")
    loop.set_editor_property("value", -1)
    settings.set_editor_property("loop_count", loop)
    player.set_editor_property("playback_settings", settings)
    unreal.log(f"AtlasEarth: day {day} sequence {SEQUENCE}: {sum(1 for _, p in walkers if p.get('track'))} villagers walking")


def build():
    if not SNAPSHOT or not os.path.exists(SNAPSHOT):
        raise RuntimeError("set PRIM_ATLAS_SNAPSHOT to a snapshot written by Atlas Earth's run.mjs --snapshot")
    with open(SNAPSHOT, encoding="utf-8") as f:
        snapshot = json.load(f)
    if snapshot.get("version") not in (1, 2):
        raise RuntimeError(f"unsupported Atlas Earth snapshot version {snapshot.get('version')}")
    surfaces = build_surfaces(build_surface_material())
    open_map()
    center = realm_center(snapshot)
    hero_eye = (center[0] - 110.0, center[1] + 170.0, 135.0)
    blocks = build_terrain(snapshot, surfaces)
    walkers = build_settlements(snapshot, surfaces, hero_eye)
    sun = build_lighting()
    build_cameras(snapshot, hero_eye, center)
    if snapshot.get("day"):
        build_day_sequence(snapshot["day"], walkers, sun)
    if not LEVELS.save_current_level():
        raise RuntimeError(f"could not save {MAP}")
    people = sum(len(town["villagers"]) for town in snapshot["settlements"])
    unreal.log(f"AtlasEarth: built {MAP} from {SNAPSHOT}: {blocks} terrain blocks, "
               f"{len(snapshot['settlements'])} settlements, {people} villagers")


build()
