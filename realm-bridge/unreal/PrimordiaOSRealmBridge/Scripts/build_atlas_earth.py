"""Editor script: builds the Atlas Earth map from a realm snapshot.

Atlas Earth is a Masterplane realm (studio-wt: src/orchestrator/realms/atlas-earth) whose agents found settlements on
their own and record them in realm memory. That realm writes a render snapshot (run.mjs --snapshot <file>); this
script turns the snapshot into actors. Unreal only draws what the realm recorded: it makes no decisions, and
rebuilding from the same snapshot gives the same map.

    PRIM_ATLAS_SNAPSHOT=<snapshot.json> UnrealEditor-Cmd.exe <uproject> -run=pythonscript -script=build_atlas_earth.py

or with the look-dev skill's ue_run.ps1 -BuildScript (set PRIM_ATLAS_SNAPSHOT first). Builds
/PrimordiaOSRealmBridge/Maps/AtlasEarth with cameras HeroCamera (low over the first town), OverviewCamera (the whole
realm), Settlement_<n> (each town) and
DayCamera (the first town's daily life).

A version 2 snapshot also carries the villagers' day: LS_AtlasDay plays it (2 seconds per game hour) with every
villager walking their recorded track and the sun crossing the sky, and the map's LevelSequenceActor loops it,
so pressing Play shows the day. Render it with the look-dev skill's render_sequence.py.

Snapshot units are metres: +X east (tile column), +Y south (tile row), +Z up. Terrain arrives as 4 m tiles in
1 m terraces; atlas_earth_geometry.py (next to this script) smooths it into a terrain mesh and generates the
water, trees and buildings as vertex-coloured meshes, which are imported as static meshes (Nanite) and placed at
the origin. Villagers stay separate actors so the day sequence can move them.
"""
import json
import math
import os
import random
import shutil
import sys

import unreal

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import atlas_earth_geometry as geo  # noqa: E402
import atlas_earth_life as life  # noqa: E402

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


SURFACES = {
    # name: (colour, roughness)
    "water": (geo.DEEP, 0.05),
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
    "road": ((0.55, 0.42, 0.28), 0.95),
    "bridge": ((0.42, 0.28, 0.16), 0.8),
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


VERTEX_LOOKS = {
    # instance: (roughness, specular)
    "land": (0.92, 0.35),
    "water": (0.04, 0.6),
    "foliage": (0.85, 0.3),
    "building": (0.8, 0.4),
    "creature": (0.7, 0.35),
}


def build_vertex_material():
    """The generated meshes carry their colour per vertex; instances only change roughness and specular."""
    m = load_or_create(unreal.Material, "M_AtlasVertex", unreal.MaterialFactoryNew())
    m.set_editor_property("used_with_skeletal_mesh", True)  # the forge's creatures are vertex-coloured too
    vc = MEL.create_material_expression(m, unreal.MaterialExpressionVertexColor, -400, 0)
    rough = MEL.create_material_expression(m, unreal.MaterialExpressionScalarParameter, -400, 220)
    rough.set_editor_property("parameter_name", "Roughness")
    rough.set_editor_property("default_value", 0.85)
    spec = MEL.create_material_expression(m, unreal.MaterialExpressionScalarParameter, -400, 340)
    spec.set_editor_property("parameter_name", "Specular")
    spec.set_editor_property("default_value", 0.4)
    MEL.connect_material_property(vc, "", unreal.MaterialProperty.MP_BASE_COLOR)
    MEL.connect_material_property(rough, "", unreal.MaterialProperty.MP_ROUGHNESS)
    MEL.connect_material_property(spec, "", unreal.MaterialProperty.MP_SPECULAR)
    MEL.recompile_material(m)
    save(m)
    looks = {}
    for name, (roughness, specular) in VERTEX_LOOKS.items():
        mi = load_or_create(unreal.MaterialInstanceConstant, f"MI_AtlasVertex_{name}", unreal.MaterialInstanceConstantFactoryNew())
        MEL.set_material_instance_parent(mi, m)
        MEL.clear_all_material_instance_parameters(mi)
        MEL.set_material_instance_scalar_parameter_value(mi, "Roughness", roughness)
        MEL.set_material_instance_scalar_parameter_value(mi, "Specular", specular)
        MEL.update_material_instance(mi)
        save(mi)
        looks[name] = mi
    return looks


# ---------------------------------------------------------------- realistic surfaces
#
# The generated meshes carry the realm's own colours per vertex (biomes, roads, farms, plaster, roofs), and those
# stay the base: they are what the simulation decided. These materials add what real ground, walls and water have
# on top of that: texture detail and relief from scanned or photographed surfaces, in world space so it tiles
# without UVs and continues across growth tiles. Every texture is optional; without one the material falls back
# to the plain vertex colour. Instances keep the MI_AtlasVertex_<look> names, which the live subsystem's growth
# tiles load by name, so streamed towns get the same surfaces.

TEX = {
    "grass": "/Game/StarterContent/Textures/T_Ground_Grass_D",
    "grass_n": "/Game/StarterContent/Textures/T_Ground_Grass_N",
    "rock": "/Game/ThirdParty/LumenneScans/Surfaces/T_LichenedRock_BaseColor",
    "rock_n": "/Game/ThirdParty/LumenneScans/Surfaces/T_LichenedRock_Normal",
    "rock_r": "/Game/ThirdParty/LumenneScans/Surfaces/T_LichenedRock_Roughness",
    "soil": "/Game/ThirdParty/LumenneScans/Surfaces/T_RockyGround_BaseColor",
    "soil_n": "/Game/ThirdParty/LumenneScans/Surfaces/T_RockyGround_Normal",
    "wall": "/Game/StarterContent/Textures/T_Concrete_Poured_D",
    "wall_n": "/Game/StarterContent/Textures/T_Concrete_Poured_N",
    "noise": "/Game/StarterContent/Textures/T_Perlin_Noise_M",
    "water_n": "/Game/StarterContent/Textures/T_Water_N",
}


def tex(name):
    return unreal.load_asset(TEX[name])


class Graph:
    """A small helper for building material graphs from Python, laid out left to right."""

    def __init__(self, material):
        self.m = material
        self.y = 0

    def node(self, cls, x=-1200, **props):
        expr = MEL.create_material_expression(self.m, cls, x, self.y)
        self.y += 140
        for k, v in props.items():
            expr.set_editor_property(k, v)
        return expr

    def link(self, src, dst, pin, out=""):
        MEL.connect_material_expressions(src, out, dst, pin)
        return dst

    def const(self, value):
        return self.node(unreal.MaterialExpressionConstant, r=value)

    def op(self, cls, a, b, x=-600):
        e = self.node(cls, x)
        self.link(a, e, "A")
        self.link(b, e, "B")
        return e

    def mul(self, a, b):
        return self.op(unreal.MaterialExpressionMultiply, a, b)

    def add(self, a, b):
        return self.op(unreal.MaterialExpressionAdd, a, b)

    def lerp(self, a, b, alpha):
        e = self.node(unreal.MaterialExpressionLinearInterpolate, -400)
        self.link(a, e, "A")
        self.link(b, e, "B")
        self.link(alpha, e, "Alpha")
        return e

    def world_uv(self, metres_per_tile, plane="xy"):
        """World position (cm) on a plane, as UVs that repeat every `metres_per_tile`."""
        wp = self.node(unreal.MaterialExpressionWorldPosition, -1600)
        mask = self.node(unreal.MaterialExpressionComponentMask, -1450,
                         r=("x" in plane), g=("y" in plane), b=("z" in plane), a=False)
        self.link(wp, mask, "")
        return self.mul(mask, self.const(1.0 / (metres_per_tile * 100.0)))

    def sample(self, texture, uv, normal=False):
        if texture is None:
            return None
        e = self.node(unreal.MaterialExpressionTextureSample, -900, texture=texture)
        # The sampler must match how the texture is compressed, or the whole material fails to compile.
        compression = texture.get_editor_property("compression_settings")
        srgb = texture.get_editor_property("srgb")
        types = unreal.MaterialSamplerType
        single = False
        if normal or compression == unreal.TextureCompressionSettings.TC_NORMALMAP:
            kind = types.SAMPLERTYPE_NORMAL
        elif compression == unreal.TextureCompressionSettings.TC_MASKS:
            kind, single = types.SAMPLERTYPE_MASKS, True
        elif compression in (unreal.TextureCompressionSettings.TC_GRAYSCALE, unreal.TextureCompressionSettings.TC_ALPHA):
            kind, single = (types.SAMPLERTYPE_GRAYSCALE if srgb else types.SAMPLERTYPE_LINEAR_GRAYSCALE), True
        else:
            kind = types.SAMPLERTYPE_COLOR if srgb else types.SAMPLERTYPE_LINEAR_COLOR
        e.set_editor_property("sampler_type", kind)
        self.link(uv, e, "UVs")
        if single:  # a mask or grey map: its first channel, as one value
            r = self.node(unreal.MaterialExpressionComponentMask, -750, r=True, g=False, b=False, a=False)
            self.link(e, r, "")
            return r
        return e

    def luma(self, colour):
        dot = self.node(unreal.MaterialExpressionDotProduct, -700)
        self.link(colour, dot, "A")
        self.link(self.node(unreal.MaterialExpressionConstant3Vector, -900, constant=unreal.LinearColor(0.3, 0.59, 0.11, 0.0)), dot, "B")
        return dot

    def luminance_detail(self, sample, strength, mean=None):
        """Brightness variation of a texture around 1.0 (its brightness over its own average, read from its smallest
        mip), so multiplying a vertex colour by it adds texture without changing the colour's hue or overall value."""
        if mean is None:
            avg = self.node(unreal.MaterialExpressionTextureSample, -900, texture=sample.get_editor_property("texture"))
            avg.set_editor_property("sampler_type", sample.get_editor_property("sampler_type"))
            avg.set_editor_property("mip_value_mode", unreal.TextureMipValueMode.TMVM_MIP_LEVEL)
            avg.set_editor_property("const_mip_value", 12)
            denom = self.add(self.luma(avg), self.const(0.01))
        else:
            denom = self.const(mean)
        ratio = self.op(unreal.MaterialExpressionDivide, self.luma(sample), denom)
        return self.lerp(self.const(1.0), ratio, self.const(strength))

    def steepness(self, flat=0.82, steep=0.62):
        """0 on level ground, 1 on cliffs: from the surface's world normal."""
        n = self.node(unreal.MaterialExpressionVertexNormalWS, -1600)
        z = self.node(unreal.MaterialExpressionComponentMask, -1450, r=False, g=False, b=True, a=False)
        self.link(n, z, "")
        t = self.mul(self.add(z, self.const(-flat)), self.const(1.0 / (steep - flat)))
        sat = self.node(unreal.MaterialExpressionSaturate, -500)
        self.link(t, sat, "")
        return sat


def finish(m):
    MEL.recompile_material(m)
    save(m)
    return m


def build_land_material():
    """Grass and soil detail on level ground, scanned lichened rock on slopes, all tinted by the realm's colours."""
    m = load_or_create(unreal.Material, "M_AtlasLand", unreal.MaterialFactoryNew())
    m.set_editor_property("used_with_nanite", True)
    g = Graph(m)
    vc = g.node(unreal.MaterialExpressionVertexColor, -1600)
    steep = g.steepness()
    near = g.world_uv(2.5)
    far = g.world_uv(11.0)
    grass, grass_n = g.sample(tex("grass"), near), g.sample(tex("grass_n"), near, normal=True)
    soil, soil_n = g.sample(tex("soil"), far), g.sample(tex("soil_n"), far, normal=True)
    rock, rock_n, rock_r = g.sample(tex("rock"), g.world_uv(6.0)), g.sample(tex("rock_n"), g.world_uv(6.0), normal=True), g.sample(tex("rock_r"), g.world_uv(6.0))
    base = vc
    if grass and soil:
        # Two scales of detail break the tiling: grass up close over soil's larger patches.
        detail = g.mul(g.luminance_detail(grass, 0.75), g.luminance_detail(soil, 0.45))
        base = g.mul(vc, detail)
    if rock:
        rock_col = g.mul(g.mul(vc, g.luminance_detail(rock, 0.9)), g.const(1.08))
        base = g.lerp(base, rock_col, steep)
    if tex("noise"):  # large, soft patches of lighter and darker ground
        patches = g.sample(tex("noise"), g.world_uv(70.0))
        base = g.mul(base, g.lerp(g.const(0.82), g.const(1.12), patches))
    MEL.connect_material_property(base, "", unreal.MaterialProperty.MP_BASE_COLOR)
    if grass_n and rock_n:
        flat_n = g.lerp(grass_n, soil_n, g.const(0.35)) if soil_n else grass_n
        MEL.connect_material_property(g.lerp(flat_n, rock_n, steep), "", unreal.MaterialProperty.MP_NORMAL)
    rough = g.const(0.93)
    if rock_r:
        rough = g.lerp(rough, rock_r, steep)
    MEL.connect_material_property(rough, "", unreal.MaterialProperty.MP_ROUGHNESS)
    MEL.connect_material_property(g.const(0.35), "", unreal.MaterialProperty.MP_SPECULAR)
    return finish(m)


def build_building_material():
    """Plaster, stone and timber keep their colours; walls get rendered-plaster texture and relief."""
    m = load_or_create(unreal.Material, "M_AtlasBuilding", unreal.MaterialFactoryNew())
    m.set_editor_property("used_with_nanite", True)
    g = Graph(m)
    vc = g.node(unreal.MaterialExpressionVertexColor, -1600)
    # Walls face sideways: sample on the two vertical planes and blend by which way the surface faces.
    n = g.node(unreal.MaterialExpressionVertexNormalWS, -1600)
    nx = g.node(unreal.MaterialExpressionComponentMask, -1450, r=True, g=False, b=False, a=False)
    g.link(n, nx, "")
    ax = g.node(unreal.MaterialExpressionAbs, -1300)
    g.link(nx, ax, "")
    wall_a = g.sample(tex("wall"), g.world_uv(2.0, "yz"))
    wall_b = g.sample(tex("wall"), g.world_uv(2.0, "xz"))
    base = vc
    if wall_a and wall_b:
        wall = g.lerp(wall_b, wall_a, ax)
        base = g.mul(vc, g.luminance_detail(wall_a, 0.55))
    MEL.connect_material_property(base, "", unreal.MaterialProperty.MP_BASE_COLOR)
    wall_n = g.sample(tex("wall_n"), g.world_uv(2.0, "xz"), normal=True)
    if wall_n:
        soft = g.lerp(wall_n, g.node(unreal.MaterialExpressionConstant3Vector, -900, constant=unreal.LinearColor(0, 0, 1, 0)), g.const(0.5))
        MEL.connect_material_property(soft, "", unreal.MaterialProperty.MP_NORMAL)
    MEL.connect_material_property(g.const(0.82), "", unreal.MaterialProperty.MP_ROUGHNESS)
    MEL.connect_material_property(g.const(0.4), "", unreal.MaterialProperty.MP_SPECULAR)
    return finish(m)


def build_water_material():
    """The realm's shallow-to-deep colour, glossy, with two layers of ripples drifting across each other."""
    m = load_or_create(unreal.Material, "M_AtlasWater", unreal.MaterialFactoryNew())
    m.set_editor_property("used_with_nanite", True)
    g = Graph(m)
    vc = g.node(unreal.MaterialExpressionVertexColor, -1600)
    MEL.connect_material_property(g.mul(vc, g.const(0.85)), "", unreal.MaterialProperty.MP_BASE_COLOR)
    water_n = tex("water_n")
    if water_n:
        layers = []
        for metres, sx, sy in ((7.0, 0.012, 0.007), (17.0, -0.006, 0.01)):
            pan = g.node(unreal.MaterialExpressionPanner, -1100, speed_x=sx, speed_y=sy)
            g.link(g.world_uv(metres), pan, "Coordinate")
            layers.append(g.sample(water_n, pan, normal=True))
        ripples = g.add(layers[0], layers[1])
        calm = g.lerp(ripples, g.node(unreal.MaterialExpressionConstant3Vector, -900, constant=unreal.LinearColor(0, 0, 2, 0)), g.const(0.55))
        MEL.connect_material_property(calm, "", unreal.MaterialProperty.MP_NORMAL)
    MEL.connect_material_property(g.const(0.04), "", unreal.MaterialProperty.MP_ROUGHNESS)
    MEL.connect_material_property(g.const(0.6), "", unreal.MaterialProperty.MP_SPECULAR)
    return finish(m)


def realistic_looks(looks):
    """Re-parent the land, building and water instances onto the realistic materials (same names, same slots)."""
    for look, builder in (("land", build_land_material), ("building", build_building_material), ("water", build_water_material)):
        try:
            parent = builder()
        except Exception as error:  # noqa: BLE001 - a material that fails to build leaves the plain vertex look
            unreal.log_warning(f"AtlasEarth: {look} material not built ({error}); keeping the vertex-colour look")
            continue
        mi = looks[look]
        MEL.set_material_instance_parent(mi, parent)
        MEL.update_material_instance(mi)
        save(mi)
        unreal.log(f"AtlasEarth: {look} uses {parent.get_name()}")
    return looks


def import_mesh(path, name):
    """A generated .glb as a static mesh in the plugin's AtlasEarth folder (Interchange; Nanite per project)."""
    task = unreal.AssetImportTask()
    for k, v in (("filename", path), ("destination_path", PACKAGE_DIR), ("destination_name", name),
                 ("automated", True), ("replace_existing", True), ("save", True)):
        task.set_editor_property(k, v)
    TOOLS.import_asset_tasks([task])
    for imported in task.get_editor_property("imported_object_paths"):
        asset = unreal.load_asset(imported)
        if isinstance(asset, unreal.StaticMesh):
            return asset
    raise RuntimeError(f"importing {path} gave no static mesh")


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

GROUND = None  # atlas_earth_geometry.Ground once the landscape is built: the smoothed surface everything stands on
TERRAIN = None  # the terrain actor; wandering creatures trace its surface
# The realm bridge's live wanderer (Source/.../Life/PrimordiaCreatureActor). Without the compiled plugin, animals
# fall back to plain skeletal actors moved by the day sequence.
CREATURE_CLASS = getattr(unreal, "PrimordiaCreatureActor", None)


def ground_z(x, y):
    """The surface under a point: the generated terrain, or the sea where it is under water."""
    return max(GROUND.height(x, y), 0.0)


def build_landscape(snapshot, surfaces, looks):
    """Terrain, sea, trees and buildings as generated meshes, plus an ocean out to the horizon."""
    global GROUND, TERRAIN
    out_dir = os.path.join(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_saved_dir()), "AtlasEarth")
    GROUND, files, stats = geo.build_world(snapshot, out_dir)
    unreal.log(f"AtlasEarth: generated {json.dumps(stats)}")
    for part, look, shadows in (("terrain", "land", True), ("water", "water", False),
                                ("trees", "foliage", True), ("buildings", "building", True)):
        mesh = import_mesh(files[part], f"SM_Atlas_{part}")
        actor = spawn(unreal.StaticMeshActor, (0, 0, 0), folder="AtlasEarth/Landscape", label=f"Atlas_{part}")
        comp = actor.static_mesh_component
        comp.set_mobility(unreal.ComponentMobility.STATIC)
        comp.set_static_mesh(mesh)
        for slot in range(comp.get_num_materials()):
            comp.set_material(slot, looks[look])
        comp.set_cast_shadow(shadows)
        if part == "terrain":
            # Creatures walk on the terrain by tracing it: collide against its own triangles.
            body = mesh.get_editor_property("body_setup")
            body.set_editor_property("collision_trace_flag", unreal.CollisionTraceFlag.CTF_USE_COMPLEX_AS_SIMPLE)
            save(mesh)
            TERRAIN = actor
            actor.set_editor_property("tags", ["AtlasTerrain"])  # Atlas live mode finds the ground by this
        else:
            comp.set_collision_enabled(unreal.CollisionEnabled.NO_COLLISION)
    # The open sea beyond the generated water, a hair lower so the two never fight where they overlap.
    shape(PLANE, (GROUND.x0 + GROUND.nx / 2, GROUND.y0 + GROUND.ny / 2, -0.03), (8000.0, 8000.0, 1.0),
          surfaces["water"], "AtlasEarth/Landscape", label="Ocean", shadows=False)
    return stats


def build_bridges(snapshot, surfaces):
    """Timber decks where roads cross water (the roads themselves are painted into the terrain)."""
    decks = 0
    for road in snapshot.get("roads", []):
        folder = f"AtlasEarth/Roads/Road_{road['id']}"
        points = road.get("points", [])
        for k, point in enumerate(points):
            if GROUND.height(point["x"], point["y"]) >= 0.2:
                continue
            nxt = points[min(k + 1, len(points) - 1)]
            prv = points[max(k - 1, 0)]
            yaw = math.degrees(math.atan2(nxt["y"] - prv["y"], nxt["x"] - prv["x"]))
            x, y = point["x"], point["y"]
            shape(CUBE, (x, y, 0.55), (4.2, 2.0, 0.18), surfaces["bridge"], folder, yaw=yaw)
            for side in (-1, 1):
                ox, oy = -math.sin(math.radians(yaw)) * side * 0.95, math.cos(math.radians(yaw)) * side * 0.95
                shape(CUBE, (x + ox, y + oy, 1.05), (4.2, 0.1, 0.1), surfaces["bridge"], folder, yaw=yaw)
                shape(CUBE, (x + ox, y + oy, 0.2), (0.2, 0.2, 1.8), surfaces["bridge"], folder, yaw=yaw)
            decks += 1
    return decks


# ---------------------------------------------------------------- life: creatures, townsfolk, fires, smoke, birds

JOB_FOLK = {"elder": "folk_elder", "farmer": "folk_grower", "miller": "folk_grower", "mason": "folk_crafter", "smith": "folk_crafter"}
STILL_FRAME = 16 * life.FRAMES_PER_HOUR  # the moment the map shows when no sequence is playing: 16:00, as the sun is lit


def build_effect_materials():
    """Smoke (translucent, alpha from the vertex colour) and flame (unlit, glowing vertex colour)."""
    smoke = load_or_create(unreal.Material, "M_AtlasSmoke", unreal.MaterialFactoryNew())
    smoke.set_editor_property("blend_mode", unreal.BlendMode.BLEND_TRANSLUCENT)
    smoke.set_editor_property("two_sided", True)
    vc = MEL.create_material_expression(smoke, unreal.MaterialExpressionVertexColor, -400, 0)
    MEL.connect_material_property(vc, "", unreal.MaterialProperty.MP_BASE_COLOR)
    MEL.connect_material_property(vc, "A", unreal.MaterialProperty.MP_OPACITY)
    MEL.recompile_material(smoke)
    save(smoke)
    fire = load_or_create(unreal.Material, "M_AtlasFire", unreal.MaterialFactoryNew())
    fire.set_editor_property("shading_model", unreal.MaterialShadingModel.MSM_UNLIT)
    vc = MEL.create_material_expression(fire, unreal.MaterialExpressionVertexColor, -600, 0)
    glow = MEL.create_material_expression(fire, unreal.MaterialExpressionConstant, -600, 200)
    glow.set_editor_property("r", 14.0)
    mul = MEL.create_material_expression(fire, unreal.MaterialExpressionMultiply, -300, 0)
    MEL.connect_material_expressions(vc, "", mul, "A")
    MEL.connect_material_expressions(glow, "", mul, "B")
    MEL.connect_material_property(mul, "", unreal.MaterialProperty.MP_EMISSIVE_COLOR)
    MEL.recompile_material(fire)
    save(fire)
    return {"smoke": smoke, "fire": fire}


def grow_bestiary(out_dir):
    """Runs the Creature Forge over Atlas's species table (atlas_bestiary.mjs) and returns its index."""
    import subprocess
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "atlas_bestiary.mjs")
    run = subprocess.run(["node", script, out_dir], capture_output=True, text=True)
    if run.returncode != 0:
        raise RuntimeError(f"atlas_bestiary.mjs failed: {run.stderr.strip()[-600:]}")
    with open(os.path.join(out_dir, "bestiary.json"), encoding="utf-8") as f:
        return json.load(f)


def import_creature(name, path):
    """A forge .glb as a skeletal mesh with its walk and idle clips, in AtlasEarth/Creatures/<name>."""
    folder = f"{PACKAGE_DIR}/Creatures/{name}"
    task = unreal.AssetImportTask()
    for k, v in (("filename", path), ("destination_path", folder), ("destination_name", f"SK_{name}"),
                 ("automated", True), ("replace_existing", True), ("save", True)):
        task.set_editor_property(k, v)
    TOOLS.import_asset_tasks([task])
    kit = {"name": name, "mesh": None, "walk": None, "idle": None}
    paths = list(task.get_editor_property("imported_object_paths")) + list(unreal.EditorAssetLibrary.list_assets(folder, recursive=True))
    for p in paths:
        asset = unreal.load_asset(p.split(".")[0])
        if isinstance(asset, unreal.SkeletalMesh) and not kit["mesh"]:
            kit["mesh"] = asset
        elif isinstance(asset, unreal.AnimSequence):
            low = asset.get_name().lower()
            for clip in ("walk", "idle"):
                if clip in low and not kit[clip]:
                    kit[clip] = asset
    if not kit["mesh"]:
        raise RuntimeError(f"importing {path} gave no skeletal mesh")
    if not (kit["walk"] and kit["idle"]):
        unreal.log_warning(f"AtlasEarth: {name} imported without walk/idle clips: {paths}")
    return kit


def unwrap(prev, yaw):
    """The angle equal to `yaw` nearest to `prev`, so turning never spins the long way round."""
    while yaw - prev > 180:
        yaw -= 360
    while yaw - prev < -180:
        yaw += 360
    return yaw


def spawn_creature(kit, path, look, folder, label, phase, cls=None):
    """A skeletal actor standing where its path has it at STILL_FRAME, idling in place in the editor."""
    (x, y, z), face = life.position_at(path, STILL_FRAME)
    actor = spawn(cls or unreal.SkeletalMeshActor, (x, y, z), unreal.Rotator(roll=0.0, pitch=0.0, yaw=face - 90.0), folder, label)
    actor.set_editor_property("tags", ["AtlasBaked"])  # the recorded life; hidden while Atlas streams live
    comp = actor.skeletal_mesh_component
    comp.set_mobility(unreal.ComponentMobility.MOVABLE)
    comp.set_skeletal_mesh_asset(kit["mesh"])
    for slot in range(comp.get_num_materials()):
        comp.set_material(slot, look)
    moving = next((seg[2] for seg in path if seg[0] <= STILL_FRAME <= seg[1]), "idle")
    clip = kit["walk"] if moving == "walk" else kit["idle"]
    if clip:
        comp.set_animation_mode(unreal.AnimationMode.ANIMATION_SINGLE_NODE)
        data = unreal.SingleAnimationPlayData()
        data.set_editor_property("anim_to_play", clip)
        data.set_editor_property("saved_looping", True)
        data.set_editor_property("saved_playing", True)
        data.set_editor_property("saved_position", phase * clip.get_play_length())
        comp.set_editor_property("animation_data", data)
        comp.set_update_animation_in_editor(True)  # idle and walk play in the editor viewport, not only in Play
    return actor


def wander_setup(actor, group, index, kit):
    spec_home = (*group["centre"], ground_z(*group["centre"]))
    penned = group["roam"] < 4.0  # livestock: each animal ambles alone inside its pen or yard
    w = actor.get_editor_property("wander")
    for name, value in (
        ("home", m_to_cm(*spec_home)),
        ("roam_radius", group["roam"] * 100.0),
        ("cluster_radius", group["roam"] * 100.0 if penned else (1.2 + 0.5 * len(group["members"])) * 100.0),
        ("herd_id", "" if penned else f"{group['species']}_{index}"),
        ("walk_speed", group["speed"] * 100.0),
        ("ground", TERRAIN),
        ("water_z", -8.0 if group["floats"] else 0.0),
        ("floats", group["floats"]),
        ("walk_anim", kit["walk"]),
        ("idle_anim", kit["idle"]),
    ):
        w.set_editor_property(name, value)


def static_prop(mesh_path, name, material, loc, folder, label, shadows=True, movable=False):
    mesh = import_mesh(mesh_path, name)
    actor = spawn(unreal.StaticMeshActor, loc, folder=folder, label=label)
    comp = actor.static_mesh_component
    comp.set_mobility(unreal.ComponentMobility.MOVABLE if movable else unreal.ComponentMobility.STATIC)
    comp.set_static_mesh(mesh)
    for slot in range(comp.get_num_materials()):
        comp.set_material(slot, material)
    comp.set_cast_shadow(shadows)
    return actor, mesh


def text(label_text, loc_m, yaw, size_cm, folder, colour, name):
    actor = spawn(unreal.TextRenderActor, loc_m, unreal.Rotator(roll=0.0, pitch=0.0, yaw=yaw), folder, name)
    comp = actor.text_render
    comp.set_editor_property("text", label_text)
    comp.set_editor_property("world_size", size_cm)
    comp.set_editor_property("horizontal_alignment", unreal.HorizTextAligment.EHTA_CENTER)
    comp.set_editor_property("vertical_alignment", unreal.VerticalTextAligment.EVRTA_TEXT_CENTER)
    comp.set_editor_property("text_render_color", colour)
    return actor


def build_life(snapshot, looks, effects):
    """Creatures by habitat, townsfolk and caravans, campfires, smoke, birds and signs. Returns what the day moves."""
    out_dir = os.path.join(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_saved_dir()), "AtlasEarth")
    bestiary = grow_bestiary(os.path.join(out_dir, "bestiary"))
    kits = {name: import_creature(name, os.path.join(out_dir, "bestiary", f"{name}.glb"))
            for name in list(bestiary["species"]) + list(bestiary["folk"])}
    raw = str(snapshot.get("seed", "1"))
    seed = int(raw) if raw.lstrip("-").isdigit() else sum(map(ord, raw))
    files, plan = life.build_life(snapshot, GROUND, bestiary, out_dir, seed)
    rng = random.Random(f"{seed}-movers")
    movers = []  # (actor, path, kit)

    wanderers = 0
    for g, group in enumerate(plan["groups"]):
        folder = f"AtlasEarth/Life/Animals/{group['species']}"
        kit = kits[group["species"]]
        for n, member in enumerate(group["members"]):
            path = life.wander(group, member, GROUND, rng)
            label = f"{group['species']}_{g}_{n}"
            if not CREATURE_CLASS:
                actor = spawn_creature(kit, path, looks["creature"], folder, label, rng.random())
                movers.append((actor, path, kit))
                continue
            # Live wandering: the creature walks on its own whenever the game runs, no sequence needed.
            still = [(0, life.DAY_FRAMES, "idle", member, member, rng.uniform(-180, 180))]
            actor = spawn_creature(kit, still, looks["creature"], folder, label, rng.random(), cls=CREATURE_CLASS)
            wander_setup(actor, group, g, kit)
            wanderers += 1

    # Townsfolk walk the day the realm recorded for them; people sharing a spot stand a step apart.
    people = 0
    for town in snapshot["settlements"]:
        folder = f"AtlasEarth/Settlements/{town['name']}/People"
        for n, person in enumerate(town["villagers"]):
            a = n * 2.39996
            offset = (math.cos(a) * (0.5 + 0.12 * (n % 5)), math.sin(a) * (0.5 + 0.12 * (n % 5)))
            path = life.village_path(person, GROUND, offset)
            if not path:
                continue
            kit = kits[JOB_FOLK.get(person.get("job", person.get("trade")), "folk_villager")]
            actor = spawn_creature(kit, path, looks["creature"], folder, f"{town['name']}_{person['name']}_{n}", rng.random())
            movers.append((actor, path, kit))
            people += 1

    # This year's caravans on their roads: a horse with a traveller walking beside it.
    for k, road in enumerate(plan["caravan_roads"]):
        phase = 0.583 + 0.05 * k
        folder = f"AtlasEarth/Life/Caravans/Road_{road['id']}"
        for kit_name, side, lag in (("horse", 1.0, 0.0), ("folk_traveller", 2.1, 0.004)):
            path = life.caravan_path(road, GROUND, phase - lag, side)
            if path:
                actor = spawn_creature(kits[kit_name], path, looks["creature"], folder, f"Caravan_{road['id']}_{kit_name}", rng.random())
                movers.append((actor, path, kits[kit_name]))

    # Fires: logs and stones in the props mesh, flames glowing, a warm light; travellers resting at road camps.
    if "props" in files:
        static_prop(files["props"], "SM_Atlas_props", looks["building"], (0, 0, 0), "AtlasEarth/Life/Props", "Atlas_props")
    if "fire" in files:
        static_prop(files["fire"], "SM_Atlas_fire", effects["fire"], (0, 0, 0), "AtlasEarth/Life/Props", "Atlas_flames", shadows=False)
    for site in plan["fires"]:
        light = spawn(unreal.PointLight, (site["x"], site["y"], site["z"] + 0.8), folder="AtlasEarth/Life/Fires", label=f"Fire_{site.get('town') or site.get('road')}")
        lc = light.get_component_by_class(unreal.PointLightComponent)
        lc.set_intensity(40.0)
        lc.set_light_color(unreal.LinearColor(1.0, 0.55, 0.22))
        lc.set_attenuation_radius(700.0)
        lc.set_cast_shadows(False)
        if site["kind"] == "camp":
            for s, a in enumerate((0.5, 3.6)):
                px, py = site["x"] + math.cos(a) * 1.9, site["y"] + math.sin(a) * 1.9
                pz = GROUND.height(px, py)
                face = math.degrees(math.atan2(site["y"] - py, site["x"] - px))
                path = [(0, life.DAY_FRAMES, "idle", (px, py, pz), (px, py, pz), face)]
                actor = spawn_creature(kits["folk_traveller"], path, looks["creature"], "AtlasEarth/Life/Camps", f"Camp_{site['road']}_{s}", rng.random())
                movers.append((actor, path, kits["folk_traveller"]))
    if "smoke" in files:
        static_prop(files["smoke"], "SM_Atlas_smoke", effects["smoke"], (0, 0, 0), "AtlasEarth/Life/Props", "Atlas_smoke", shadows=False)

    # Birds wheeling over the wild places.
    flocks = []
    if "flock" in files:
        mesh = import_mesh(files["flock"], "SM_Atlas_flock")
        for k, (x, y, z, size) in enumerate(plan["flocks"]):
            actor = spawn(unreal.StaticMeshActor, (x, y, z), folder="AtlasEarth/Life/Birds", label=f"Flock_{k}")
            comp = actor.static_mesh_component
            comp.set_mobility(unreal.ComponentMobility.MOVABLE)
            comp.set_static_mesh(mesh)
            comp.set_material(0, looks["building"])
            comp.set_cast_shadow(False)
            actor.set_actor_scale3d(unreal.Vector(size, size, size))
            actor.set_actor_rotation(unreal.Rotator(roll=0.0, pitch=0.0, yaw=rng.uniform(0, 360)), False)
            flocks.append(actor)

    # Each town's name on a signpost where the road comes in, readable from both sides.
    for sign in plan["signs"]:
        face = math.degrees(sign["yaw"]) + 90.0
        for side in (0.0, 180.0):
            rad = math.radians(face + side)
            loc = (sign["x"] + math.cos(rad) * 0.06, sign["y"] + math.sin(rad) * 0.06, sign["z"] + 1.82)
            text(sign["town"], loc, face + side, 34.0, "AtlasEarth/Life/Signs", unreal.Color(r=40, g=26, b=14, a=255), f"Sign_{sign['town']}_{int(side)}")

    unreal.log(f"AtlasEarth: life: {sum(len(g['members']) for g in plan['groups'])} animals in {len(plan['groups'])} groups "
               f"({wanderers} wandering live), "
               f"{people} townsfolk, {len(plan['caravan_roads'])} caravans, {len(plan['fires'])} fires, "
               f"{plan['chimneys']} smoking chimneys, {len(flocks)} flocks, {len(plan['signs'])} signs")
    return movers, flocks, bestiary, kits


def build_lineup(kits, looks):
    """Every forge species side by side on a stone stage out at sea, with LineupCamera on them (for review)."""
    names = list(kits)
    x0, y0 = GROUND.x0 - 45.0, GROUND.y0 + GROUND.ny * 0.5
    spacing = 3.2
    width = spacing * (len(names) - 1)
    shape(CUBE, (x0, y0 + width / 2, -1.0), (8.0, width + 6.0, 2.0), looks["building"], "AtlasEarth/Lineup", label="LineupStage")
    for k, name in enumerate(names):
        path = [(0, life.DAY_FRAMES, "idle", (x0, y0 + k * spacing, 0.0), (x0, y0 + k * spacing, 0.0), 90.0)]
        spawn_creature(kits[name], path, looks["creature"], "AtlasEarth/Lineup", f"Lineup_{name}", 0.3)
        text(name.replace("folk_", ""), (x0 - 2.2, y0 + k * spacing, 0.15), 180.0, 45.0, "AtlasEarth/Lineup",
             unreal.Color(r=255, g=244, b=214, a=255), f"LineupLabel_{name}")
    eye = (x0 - 16.0, y0 + width / 2, 5.0)
    cam = spawn(unreal.CameraActor, eye, look_at(eye, (x0, y0 + width / 2, 0.8)), label="LineupCamera")
    cam.camera_component.set_editor_property("field_of_view", 80.0)


SUN_PITCH, SUN_YAW = -13.0, -115.0  # late afternoon, raking across the towns from the hero camera's right


def build_lighting():
    folder = "AtlasEarth/Sky"
    sun = spawn(unreal.DirectionalLight, (0, 0, 200), unreal.Rotator(roll=0.0, pitch=SUN_PITCH, yaw=SUN_YAW), folder, "Sun")
    sun.set_editor_property("tags", ["AtlasSun"])  # Atlas live mode turns it by the realm's clock
    sc = sun.get_component_by_class(unreal.DirectionalLightComponent)
    sc.set_mobility(unreal.ComponentMobility.MOVABLE)
    sc.set_intensity(9.0)
    sc.set_light_color(unreal.LinearColor(1.0, 0.86, 0.68))
    sc.set_editor_property("atmosphere_sun_light", True)
    # A faint, cool moon so night is dim rather than black when the day sequence turns the sun under.
    moon = spawn(unreal.DirectionalLight, (0, 0, 210), unreal.Rotator(roll=0.0, pitch=-50.0, yaw=120.0), folder, "Moon")
    mc = moon.get_component_by_class(unreal.DirectionalLightComponent)
    mc.set_mobility(unreal.ComponentMobility.MOVABLE)
    mc.set_intensity(0.4)
    mc.set_light_color(unreal.LinearColor(0.55, 0.65, 1.0))
    mc.set_cast_shadows(False)
    spawn(unreal.SkyAtmosphere, (0, 0, 0), folder=folder, label="SkyAtmosphere")
    sky = spawn(unreal.SkyLight, (0, 0, 150), folder=folder, label="SkyLight")
    skc = sky.get_component_by_class(unreal.SkyLightComponent)
    skc.set_mobility(unreal.ComponentMobility.MOVABLE)
    skc.set_editor_property("real_time_capture", True)
    skc.set_intensity(1.2)
    # Haze that thickens with distance, so the far coast fades into the sky instead of ending at an edge.
    fog = spawn(unreal.ExponentialHeightFog, (0, 0, 0), folder=folder, label="HeightFog")
    fc = fog.get_component_by_class(unreal.ExponentialHeightFogComponent)
    fc.set_fog_density(0.016)
    fc.set_fog_height_falloff(0.06)
    fc.set_start_distance(5000.0)
    fc.set_fog_inscattering_color(unreal.LinearColor(0.45, 0.55, 0.70))
    fc.set_directional_inscattering_exponent(6.0)
    fc.set_directional_inscattering_color(unreal.LinearColor(0.9, 0.6, 0.35))
    ppv = spawn(unreal.PostProcessVolume, (0, 0, 0), folder="AtlasEarth", label="AtlasLook")
    ppv.set_editor_property("unbound", True)
    s = ppv.get_editor_property("settings")
    for k, v in {
        "dynamic_global_illumination_method": unreal.DynamicGlobalIlluminationMethod.LUMEN,
        "reflection_method": unreal.ReflectionMethod.LUMEN,
        # Let the eye adapt within a narrow range, as a camera would: with Lumen's real bounce light the fixed
        # exposure of the old flat look left shaded ground almost black.
        "auto_exposure_min_brightness": 0.35,
        "auto_exposure_max_brightness": 1.6,
        "auto_exposure_bias": 0.6,
        "vignette_intensity": 0.35,
        "bloom_intensity": 0.5,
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


def clear_eye(x, y, above):
    """A camera position `above` metres over the highest ground near (x, y), so it never sits inside a hill."""
    top = max(ground_z(x + dx, y + dy) for dx in (-6, 0, 6) for dy in (-6, 0, 6))
    return (x, y, top + above)


def town_centre(town):
    xs = [b["x"] for b in town["buildings"]] or [town["hall"]["x"]]
    ys = [b["y"] for b in town["buildings"]] or [town["hall"]["y"]]
    x, y = sum(xs) / len(xs), sum(ys) / len(ys)
    return (x, y, ground_z(x, y) + 1.5)


def clear_view(target, distance, above):
    """The eye `distance` metres from target with the fewest trees and no hill in the line of sight.

    Tries 32 directions around the target. A view is spoiled by ground rising into the sight line, and by trees
    near it (most of all close to the camera, where one trunk fills the frame); among the clear ones, light that
    rakes across the scene from the side beats light from straight behind or ahead.
    """
    tx, ty, tz = target
    sun_dir = math.radians(SUN_YAW)
    best = None
    for k in range(32):
        a = 2 * math.pi * k / 32
        ex, ey = tx + math.cos(a) * distance, ty + math.sin(a) * distance
        ez = max(tz + above, ground_z(ex, ey) + 7.0)
        cost = 0.0
        for step in range(1, 20):
            t = step / 20
            px, py, pz = ex + (tx - ex) * t, ey + (ty - ey) * t, ez + (tz - ez) * t
            if ground_z(px, py) > pz - 0.5:
                cost += 40.0
            elif t < 0.3 and ground_z(px, py) > pz - 4.0:
                cost += 4.0  # ground close under the lens fills the foreground with blur
        dx, dy = tx - ex, ty - ey
        length2 = dx * dx + dy * dy
        for qx, qy in GROUND.trees:
            u = ((qx - ex) * dx + (qy - ey) * dy) / length2
            if -0.08 < u < 0.92:
                d = math.hypot(ex + dx * u - qx, ey + dy * u - qy)
                if d < 4.5:
                    cost += (4.5 - d) * (3.0 if u < 0.35 else 1.0)
        look = math.atan2(dy, dx)
        cost += 6.0 * abs(math.cos(look - sun_dir))  # 0 when the sun crosses the view at a right angle
        if best is None or cost < best[0]:
            best = (cost, (ex, ey, ez))
    return best[1]


def build_cameras(snapshot, center):
    """HeroCamera: low over the first town at golden hour. OverviewCamera: the whole realm. Settlement_<n>, DayCamera.

    Town cameras look for a clear line of sight (clear_view), since forest often grows right up to a town.
    """
    if snapshot["settlements"]:
        target = town_centre(snapshot["settlements"][0])
        eye = clear_view(target, 34.0, 8.0)
    else:
        target, eye = center, clear_eye(center[0] - 40.0, center[1] + 40.0, 20.0)
    cam = spawn(unreal.CameraActor, eye, look_at(eye, target), label="HeroCamera")
    cam.camera_component.set_editor_property("field_of_view", 55.0)
    cam.set_editor_property("auto_activate_for_player", unreal.AutoReceiveInput.PLAYER0)
    spawn(unreal.PlayerStart, eye, look_at(eye, target), label="PlayerStart")
    halls = [town["hall"] for town in snapshot["settlements"]] or [{"x": center[0], "y": center[1]}]
    span = max(60.0, max(h["x"] for h in halls) - min(h["x"] for h in halls), max(h["y"] for h in halls) - min(h["y"] for h in halls))
    over = (center[0] - 0.45 * span - 40.0, center[1] + 0.75 * span + 70.0, 0.32 * span + 45.0)
    overview = spawn(unreal.CameraActor, over, look_at(over, center), label="OverviewCamera")
    overview.camera_component.set_editor_property("field_of_view", 65.0)
    for town in snapshot["settlements"]:
        target = town_centre(town)
        eye = clear_view(target, 28.0, 11.0)
        shot = spawn(unreal.CameraActor, eye, look_at(eye, target), label=f"Settlement_{town['index'] + 1}")
        shot.camera_component.set_editor_property("field_of_view", 60.0)
    if snapshot["settlements"]:
        # Higher and wider than Settlement_1, so the farms, the market and the walks between them are in view.
        target = town_centre(snapshot["settlements"][0])
        eye = clear_view(target, 36.0, 22.0)
        day = spawn(unreal.CameraActor, eye, look_at(eye, target), label="DayCamera")
        day.camera_component.set_editor_property("field_of_view", 65.0)
    return over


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


def add_path(seq, actor, path, kit):
    """Keys an actor along a life path: position at every stretch's ends, a quick turn before each walk, and the
    forge's walk or idle clip playing for each stretch."""
    binding = seq.add_possessable(actor)
    track = binding.add_track(unreal.MovieScene3DTransformTrack)
    section = track.add_section()
    section.set_range(0, DAY_FRAMES)
    found = section.get_all_channels()
    names = [channel.get_name() for channel in found]
    channels = dict(zip(names, found)) if set(TRANSFORM_CHANNELS) <= set(names) else dict(zip(TRANSFORM_CHANNELS, found))
    for name, value in zip(("Rotation.X", "Rotation.Y", "Scale.X", "Scale.Y", "Scale.Z"), (0.0, 0.0, 1.0, 1.0, 1.0)):
        channels[name].set_default(value)
    xs, ys, zs, yaws = [], [], [], []
    yaw = None
    for f0, f1, kind, p0, p1, face in path:
        target = face - 90.0
        target = target if yaw is None else unwrap(yaw, target)
        if yaw is not None and kind == "walk" and abs(target - yaw) > 1:
            yaws.append((max(f0 - 6, 0), yaw))  # turn to face the way before setting off
        yaws.append((f0, target))
        yaw = target
        for keys, a, b in ((xs, p0[0], p1[0]), (ys, p0[1], p1[1]), (zs, p0[2], p1[2])):
            keys.append((f0, a * 100.0))
            keys.append((f1, b * 100.0))
    add_keys(channels["Location.X"], xs)
    add_keys(channels["Location.Y"], ys)
    add_keys(channels["Location.Z"], zs)
    add_keys(channels["Rotation.Z"], yaws)
    if not kit:
        return
    anims = binding.add_track(unreal.MovieSceneSkeletalAnimationTrack)
    merged = []
    for f0, f1, kind, *_ in path:  # one section per run of the same clip
        if merged and merged[-1][2] == kind and merged[-1][1] >= f0:
            merged[-1][1] = f1
        elif f1 > f0:
            merged.append([f0, f1, kind])
    for f0, f1, kind in merged:
        clip = kit["walk"] if kind == "walk" else kit["idle"]
        if not clip:
            continue
        sec = anims.add_section()
        sec.set_range(f0, max(f1, f0 + 1))
        params = sec.get_editor_property("params")
        params.set_editor_property("animation", clip)
        sec.set_editor_property("params", params)


def add_circling(seq, actor, laps_per_day=10):
    """Turns a flock about its centre all day: its birds sit on a ring around the actor, so they wheel."""
    channels = transform_channels(seq, actor)
    start = actor.get_actor_rotation().yaw
    add_keys(channels["Rotation.Z"], [(f, start + 360.0 * laps_per_day * f / DAY_FRAMES) for f in range(0, DAY_FRAMES + 1, 36)])


def build_day_sequence(day, movers, flocks, sun):
    seq = day_sequence()
    for actor, path, kit in movers:
        if path:
            add_path(seq, actor, path, kit)
    for flock in flocks:
        add_circling(seq, flock)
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
    unreal.log(f"AtlasEarth: day {day} sequence {SEQUENCE}: {len(movers)} creatures and people moving, {len(flocks)} flocks")


def build():
    if not SNAPSHOT or not os.path.exists(SNAPSHOT):
        raise RuntimeError("set PRIM_ATLAS_SNAPSHOT to a snapshot written by Atlas Earth's run.mjs --snapshot")
    with open(SNAPSHOT, encoding="utf-8") as f:
        snapshot = json.load(f)
    if snapshot.get("version") not in (1, 2):
        raise RuntimeError(f"unsupported Atlas Earth snapshot version {snapshot.get('version')}")
    surfaces = build_surfaces(build_surface_material())
    looks = realistic_looks(build_vertex_material())
    effects = build_effect_materials()
    open_map()
    center = realm_center(snapshot)
    stats = build_landscape(snapshot, surfaces, looks)
    decks = build_bridges(snapshot, surfaces)
    movers, flocks, _bestiary, kits = build_life(snapshot, looks, effects)
    build_lineup(kits, looks)
    sun = build_lighting()
    overview_eye = build_cameras(snapshot, center)
    # Town names over each town, sized for the overview (high enough to stay out of the town cameras).
    for town, (tx, ty) in zip(snapshot["settlements"], life.town_centres(snapshot)):
        loc = (tx, ty, ground_z(tx, ty) + 34.0)
        text(town["name"], loc, look_at(loc, overview_eye).yaw, 650.0, "AtlasEarth/Life/Names",
             unreal.Color(r=255, g=246, b=222, a=255), f"Name_{town['name']}")
    build_day_sequence(snapshot.get("day"), movers, flocks, sun)
    if not LEVELS.save_current_level():
        raise RuntimeError(f"could not save {MAP}")
    # What the map shows, kept beside its generated meshes: the living stream's --built, so atlas_earth_growth.py
    # can tell what the world builds afterwards and Atlas live mode can add it without a rebuild.
    built = os.path.join(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_saved_dir()), "AtlasEarth", "built.snapshot.json")
    if not (os.path.exists(built) and os.path.samefile(SNAPSHOT, built)):  # rebuilt from the kept copy itself
        shutil.copyfile(SNAPSHOT, built)
    unreal.log(f"AtlasEarth: built {MAP} from {SNAPSHOT}: {stats['trees_planted']} trees, {stats['buildings_built']} buildings, "
               f"{decks} bridge spans, {len(snapshot['settlements'])} settlements, {len(movers)} moving actors")

build()
