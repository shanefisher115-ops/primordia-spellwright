"""
BlenderCharacterGenerator — headless procedural creature builder for PrimordiaOS.

Usage (Blender 3.6 – 5.x):
    blender --background --factory-startup --python BlenderCharacterGenerator.py -- \
        --spec entity.json --out SK_Wyrm_00.fbx [--fps 60] [--report report.json]

The spec is one EntitySpec from the RealmParser SpatialManifest:
    { id, name, archetype: quadruped|biped|serpent|avian, heightCm, bodyLengthCm,
      segmentCount, colorHex, emissiveHex, breathHz, gaitHz, fbxName, ... }

Pipeline: primitives -> voxel-fused manifold mesh -> armature (Root -> Spine -> Head,
plus limb/tail/wing bones parented under it) -> automatic (bone heat) skin weights with
nearest-bone fallback -> seamless breathing/locomotion loop -> FBX for Unreal.

The last stdout line is `PRIMORDIA_RESULT {json}` for the orchestrator.
"""

import argparse
import json
import math
import os
import sys
import time
import traceback

# pyrefly: ignore[missing-import]
import bpy
# pyrefly: ignore[missing-import]
from mathutils import Vector

RESULT_PREFIX = "PRIMORDIA_RESULT "
ARCHETYPES = ("quadruped", "biped", "serpent", "avian")


class GeneratorError(Exception):
    pass


# --------------------------------------------------------------------------- #
# Arguments + spec                                                            #
# --------------------------------------------------------------------------- #

def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(prog="BlenderCharacterGenerator")
    parser.add_argument("--spec", required=True, help="Path to EntitySpec JSON")
    parser.add_argument("--out", required=True, help="Output .fbx path")
    parser.add_argument("--fps", type=int, default=60)
    parser.add_argument("--report", default=None, help="Optional path for a JSON build report")
    parser.add_argument("--blend", default=None, help="Optional path to also save the .blend")
    parser.add_argument("--texture-size", type=int, default=2048,
                        help="Baked skin texture resolution for serpents/dragons (power of two)")
    return parser.parse_args(argv)


def load_spec(path):
    with open(path, "r", encoding="utf-8") as handle:
        spec = json.load(handle)
    required = ("id", "name", "archetype", "heightCm", "bodyLengthCm", "colorHex", "breathHz", "gaitHz")
    missing = [key for key in required if key not in spec]
    if missing:
        raise GeneratorError("spec missing fields: %s" % ", ".join(missing))
    if spec["archetype"] not in ARCHETYPES:
        raise GeneratorError("unknown archetype %r" % spec["archetype"])
    for key in ("heightCm", "bodyLengthCm", "breathHz", "gaitHz"):
        if not isinstance(spec[key], (int, float)) or spec[key] <= 0:
            raise GeneratorError("%s must be a positive number" % key)
    spec.setdefault("segmentCount", 4)
    spec.setdefault("emissiveHex", "#000000")
    spec.setdefault("fbxName", "SK_%s" % spec["name"])
    return spec


def hex_to_linear_rgba(value):
    value = value.lstrip("#")
    if len(value) != 6:
        raise GeneratorError("bad colour %r" % value)
    channels = [int(value[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]

    def to_linear(c):
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    return tuple(to_linear(c) for c in channels) + (1.0,)


# --------------------------------------------------------------------------- #
# Scene helpers                                                               #
# --------------------------------------------------------------------------- #

def reset_scene(fps):
    # Empty the startup scene by hand rather than with read_factory_settings(use_empty=True):
    # in background mode that call unloads add-ons (Cycles among them) and cannot reload them,
    # and the skin bake needs Cycles. Blender is already launched with --factory-startup.
    for collection in (bpy.data.objects, bpy.data.meshes, bpy.data.materials, bpy.data.armatures,
                       bpy.data.actions, bpy.data.images, bpy.data.cameras, bpy.data.lights):
        for block in list(collection):
            collection.remove(block)
    scene = bpy.context.scene
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1.0
    scene.render.fps = fps
    scene.render.fps_base = 1.0
    return scene


def deselect_all():
    for obj in bpy.context.view_layer.objects:
        obj.select_set(False)


def activate(obj):
    deselect_all()
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj


def ensure_object_mode():
    if bpy.context.object is not None and bpy.context.object.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")


def add_ellipsoid(name, location, radii, segments=24, rings=16):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=segments, ring_count=rings, radius=1.0, location=location)
    obj = bpy.context.active_object
    obj.name = name
    obj.scale = radii
    return obj


def add_limb(name, start, end, radius, vertices=12):
    start = Vector(start)
    end = Vector(end)
    axis = end - start
    length = axis.length
    if length <= 1e-6:
        raise GeneratorError("degenerate limb %s" % name)
    bpy.ops.mesh.primitive_cylinder_add(vertices=vertices, radius=radius, depth=length, location=(start + end) / 2)
    obj = bpy.context.active_object
    obj.name = name
    obj.rotation_mode = "QUATERNION"
    obj.rotation_quaternion = Vector((0, 0, 1)).rotation_difference(axis.normalized())
    # Rounded joints so the voxel remesh fuses limbs smoothly into the body.
    for i, point in enumerate((start, end)):
        add_ellipsoid("%s_joint%d" % (name, i), point, (radius * 1.15,) * 3, segments=12, rings=8)
    return obj


def add_cone(name, base, tip, radius, vertices=12):
    base = Vector(base)
    tip = Vector(tip)
    axis = tip - base
    bpy.ops.mesh.primitive_cone_add(
        vertices=vertices, radius1=radius, radius2=radius * 0.08, depth=axis.length, location=(base + tip) / 2
    )
    obj = bpy.context.active_object
    obj.name = name
    obj.rotation_mode = "QUATERNION"
    obj.rotation_quaternion = Vector((0, 0, 1)).rotation_difference(axis.normalized())
    return obj


def add_wing(name, root, span, chord, thickness, side):
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(root[0] + side * span / 2, root[1], root[2]))
    obj = bpy.context.active_object
    obj.name = name
    obj.scale = (span, chord, thickness)
    obj.rotation_euler = (0.0, side * math.radians(-12), 0.0)
    return obj


# --------------------------------------------------------------------------- #
# Procedural Geometry & Mesh Construction                                      #
# --------------------------------------------------------------------------- #

def _smoothstep(a, b, x):
    t = min(max((x - a) / (b - a), 0.0), 1.0)
    return t * t * (3.0 - 2.0 * t)


def _lerp(a, b, t):
    return a + (b - a) * t


def _catmull_rom(points, samples_per_span=6):
    """Smooth polyline through control points (endpoints included)."""
    pts = [Vector(p) for p in points]
    if len(pts) < 3:
        return pts
    out = []
    for i in range(len(pts) - 1):
        p0, p1, p2, p3 = pts[max(i - 1, 0)], pts[i], pts[i + 1], pts[min(i + 2, len(pts) - 1)]
        for k in range(samples_per_span):
            t = k / float(samples_per_span)
            out.append(0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t
                              + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t))
    out.append(pts[-1])
    return out


def _resample(values, n_out):
    """Linear resample of a list of floats or tuples to n_out entries."""
    out = []
    for k in range(n_out):
        f = k * (len(values) - 1) / float(max(n_out - 1, 1))
        i = min(int(f), len(values) - 2)
        t = f - i
        a, b = values[i], values[i + 1]
        if isinstance(a, tuple):
            out.append(tuple(_lerp(x, y, t) for x, y in zip(a, b)))
        else:
            out.append(_lerp(a, b, t))
    return out


def add_sweep(name, points, radii, sides=20, belly_flatten=1.0, cap=True):
    """A closed tube swept along `points`. `radii` holds (width, height) half-extents per point.
    Cross-section frames use parallel transport, so the tube does not twist."""
    # pyrefly: ignore[missing-import]
    import bmesh

    pts = [Vector(p) for p in points]
    n = len(pts)
    if n < 2:
        raise GeneratorError("sweep %s needs at least two points" % name)
    tangents = []
    for i in range(n):
        t = pts[min(i + 1, n - 1)] - pts[max(i - 1, 0)]
        tangents.append(t.normalized() if t.length > 1e-9 else Vector((0, 1, 0)))
    up = Vector((0, 0, 1)) if abs(tangents[0].dot(Vector((0, 0, 1)))) < 0.95 else Vector((1, 0, 0))
    side = tangents[0].cross(up).normalized()

    bm = bmesh.new()
    rings = []
    for i in range(n):
        if i > 0:
            side = tangents[i - 1].rotation_difference(tangents[i]) @ side
            side = (side - tangents[i] * side.dot(tangents[i])).normalized()
        upv = side.cross(tangents[i]).normalized()
        rx, ry = radii[i] if isinstance(radii[i], tuple) else (radii[i], radii[i])
        ring = []
        for k in range(sides):
            a = 2.0 * math.pi * k / sides
            c, s = math.cos(a), math.sin(a)
            if s < 0:
                s *= belly_flatten
            ring.append(bm.verts.new(pts[i] + side * (c * max(rx, 1e-4)) + upv * (s * max(ry, 1e-4))))
        rings.append(ring)
    for i in range(n - 1):
        for k in range(sides):
            k2 = (k + 1) % sides
            bm.faces.new((rings[i][k], rings[i][k2], rings[i + 1][k2], rings[i + 1][k]))
    if cap:
        for ring, center in ((rings[0], pts[0]), (rings[-1], pts[-1])):
            c = bm.verts.new(center)
            for k in range(sides):
                bm.faces.new((c, ring[(k + 1) % sides], ring[k]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def add_tapered_path(name, control_points, r_start, r_end, sides=12, samples_per_span=6):
    """A horn, claw, spike or limb: smooth path through control points, radius tapering linearly."""
    path = _catmull_rom(control_points, samples_per_span)
    radii = [_lerp(r_start, r_end, i / float(len(path) - 1)) for i in range(len(path))]
    return add_sweep(name, path, radii, sides=sides)


def add_membrane(name, loop_points, thickness):
    """A thin wing membrane: the outline loop is filled (concave-safe), subdivided and thickened."""
    # pyrefly: ignore[missing-import]
    import bmesh

    bm = bmesh.new()
    verts = [bm.verts.new(Vector(p)) for p in loop_points]
    face = bm.faces.new(verts)
    bmesh.ops.triangulate(bm, faces=[face], quad_method="BEAUTY", ngon_method="BEAUTY")
    bmesh.ops.subdivide_edges(bm, edges=bm.edges[:], cuts=2, use_grid_fill=True)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    solid = obj.modifiers.new(name="Thickness", type="SOLIDIFY")
    solid.thickness = thickness
    solid.offset = 0.0
    activate(obj)
    bpy.ops.object.modifier_apply(modifier=solid.name)
    return obj


# --------------------------------------------------------------------------- #
# Body plans                                                                  #
# --------------------------------------------------------------------------- #
# Convention: character faces -Y, Z up, feet at Z=0, metres.
# Every plan returns (parts, rig) where rig holds joint positions used for bones.

def plan_quadruped(h, length, name="Beast"):
    """Contoured predatory/ungulate quadruped with articulated limbs and sculpted head."""
    word = name.lower()
    horned = any(w in word for w in ("drake", "stag", "ram", "boar", "beast", "bull", "rhino"))
    feline = any(w in word for w in ("cat", "lion", "tiger", "panther", "leopard"))

    leg_len = h * 0.46
    torso_r = (h * 0.22, length * 0.36, h * 0.24)
    torso_z = leg_len + torso_r[2] * 0.65
    front_y = -length * 0.26
    back_y = length * 0.26
    head_y = -length * 0.50
    head_z = torso_z + h * 0.22
    leg_r = h * 0.055
    side = torso_r[0] * 0.70

    # Contoured torso: deep chest, tucked flank, and muscular pelvis
    parts = [
        add_ellipsoid("Chest", (0, front_y + length * 0.08, torso_z + h * 0.04),
                      (torso_r[0] * 1.15, torso_r[1] * 0.55, torso_r[2] * 1.1)),
        add_ellipsoid("Flank", (0, 0, torso_z),
                      (torso_r[0] * 0.85, torso_r[1] * 0.6, torso_r[2] * 0.85)),
        add_ellipsoid("Hips", (0, back_y - length * 0.04, torso_z + h * 0.02),
                      (torso_r[0] * 0.95, torso_r[1] * 0.45, torso_r[2] * 0.95)),
    ]

    # Muscular arched neck
    neck_curve = _catmull_rom([
        Vector((0, front_y, torso_z + h * 0.08)),
        Vector((0, front_y - length * 0.12, torso_z + h * 0.16)),
        Vector((0, head_y + h * 0.08, head_z)),
    ], samples_per_span=5)
    parts.append(add_sweep("Neck", neck_curve, _resample([h * 0.11, h * 0.09, h * 0.08], len(neck_curve)), sides=16))

    # Sculpted predatory skull, snout, and lower jaw
    parts.append(add_ellipsoid("Head", (0, head_y, head_z), (h * 0.12, h * 0.15, h * 0.11)))
    parts.append(add_ellipsoid("Snout", (0, head_y - h * 0.14, head_z - h * 0.03), (h * 0.065, h * 0.10, h * 0.055)))
    parts.append(add_ellipsoid("Jaw", (0, head_y - h * 0.12, head_z - h * 0.08), (h * 0.055, h * 0.09, h * 0.04)))

    # Brow ridges and alert pointed ears
    eye_r = h * 0.024
    eye_y = head_y - h * 0.04
    eye_z = head_z + h * 0.02
    eye_x = h * 0.085
    eyes = []
    for suffix, sign in (("L", 1), ("R", -1)):
        eye_pos = (sign * eye_x, eye_y, eye_z)
        eyes.append(eye_pos)
        parts.append(add_ellipsoid("Brow.%s" % suffix, (sign * eye_x, eye_y, eye_z + eye_r * 0.8),
                                   (eye_r * 1.3, eye_r * 1.8, eye_r * 0.7), segments=12, rings=8))
        # Alert ears swept up and back
        ear_base = Vector((sign * eye_x * 0.9, head_y + h * 0.06, head_z + h * 0.08))
        ear_tip = ear_base + Vector((sign * h * 0.04, h * 0.06, h * 0.11 if not feline else h * 0.07))
        parts.append(add_tapered_path("Ear.%s" % suffix, [ear_base, ear_tip], h * 0.04, h * 0.005, sides=6))

        if horned:
            horn_base = Vector((sign * eye_x * 0.7, head_y + h * 0.02, head_z + h * 0.09))
            horn_mid = horn_base + Vector((sign * h * 0.08, h * 0.10, h * 0.16))
            horn_tip = horn_mid + Vector((sign * h * 0.04, h * 0.16, h * 0.08))
            parts.append(add_tapered_path("Horn.%s" % suffix, [horn_base, horn_mid, horn_tip], h * 0.045, h * 0.006, sides=8))

    limbs = {}
    # Forelimbs (Elbow bends backward, paw has claws)
    for suffix, sign in (("L", 1), ("R", -1)):
        name = "LegF.%s" % suffix
        hip = Vector((sign * side, front_y, torso_z - torso_r[2] * 0.2))
        elbow = Vector((sign * (side + h * 0.02), front_y + length * 0.06, torso_z * 0.48))
        paw = Vector((sign * side, front_y, leg_r))
        parts.append(add_sweep(name, _catmull_rom([hip, elbow, paw], 6),
                               _resample([leg_r * 1.4, leg_r * 1.1, leg_r * 0.9], 15), sides=12))
        parts.append(add_ellipsoid("%s_Paw" % name, tuple(paw + Vector((0, -leg_r * 0.5, 0))),
                                   (leg_r * 1.2, leg_r * 1.5, leg_r * 0.8), segments=12, rings=8))
        limbs[name] = (tuple(hip), tuple(elbow), tuple(paw))

    # Hindlimbs (Knee/stifle bends forward, hock bends backward)
    for suffix, sign in (("L", 1), ("R", -1)):
        name = "LegB.%s" % suffix
        hip = Vector((sign * side, back_y, torso_z))
        knee = Vector((sign * (side + h * 0.02), back_y - length * 0.08, torso_z * 0.52))
        paw = Vector((sign * side, back_y, leg_r))
        parts.append(add_sweep(name, _catmull_rom([hip, knee, paw], 6),
                               _resample([leg_r * 1.6, leg_r * 1.2, leg_r * 0.9], 15), sides=12))
        parts.append(add_ellipsoid("%s_Paw" % name, tuple(paw + Vector((0, -leg_r * 0.5, 0))),
                                   (leg_r * 1.2, leg_r * 1.5, leg_r * 0.8), segments=12, rings=8))
        limbs[name] = (tuple(hip), tuple(knee), tuple(paw))

    # Graceful curved tail
    tail_root = Vector((0, back_y + torso_r[1] * 0.5, torso_z + h * 0.04))
    tail_mid = tail_root + Vector((0, length * 0.22, h * 0.12))
    tail_tip = tail_mid + Vector((0, length * 0.20, h * 0.08))
    tail_pts = [tuple(p) for p in _catmull_rom([tail_root, tail_mid, tail_tip], 6)]
    parts.append(add_tapered_path("Tail", tail_pts, h * 0.06, h * 0.008, sides=10))

    rig = {
        "root": (0, 0, 0),
        "spine": ((0, back_y, torso_z), (0, front_y, torso_z + h * 0.04)),
        "neck_chain": [tuple(p) for p in neck_curve[::3]],
        "head": ((0, head_y + h * 0.08, head_z), (0, head_y - h * 0.22, head_z - h * 0.04)),
        "limbs": limbs,
        "tail": (tuple(tail_root), tuple(tail_tip)),
        "tail_chain": tail_pts[::4],
        "eyes": eyes,
        "eye_radius": eye_r,
        "voxel_divisor": 85.0,
        "max_faces": 45000,
    }
    return parts, rig


def plan_biped(h, length, name="Sentinel"):
    """Contoured athletic biped/sentinel with sculpted torso, headgear, and articulated arms/legs."""
    word = name.lower()
    armored = any(w in word for w in ("knight", "warrior", "sentinel", "guardian", "golem", "titan", "paladin", "android", "robot", "soldier"))
    horned = any(w in word for w in ("demon", "devil", "drake", "beast", "titan"))

    leg_len = h * 0.49
    torso_z = leg_len + h * 0.22
    chest_top = torso_z + h * 0.14
    head_z = chest_top + h * 0.12
    shoulder_x = h * 0.23
    shoulder_z = torso_z + h * 0.08
    hip_x = h * 0.10
    arm_r = h * 0.042
    leg_r = h * 0.055

    # Athletic torso: pelvis, muscular waist, and broad pectoral chest
    parts = [
        add_ellipsoid("Pelvis", (0, 0, leg_len + h * 0.06), (h * 0.16, h * 0.11, h * 0.08)),
        add_ellipsoid("Waist", (0, 0, torso_z - h * 0.04), (h * 0.13, h * 0.10, h * 0.10)),
        add_ellipsoid("Chest", (0, -h * 0.015, torso_z + h * 0.04), (h * 0.22, h * 0.15, h * 0.14)),
        add_limb("Neck", (0, 0, chest_top), (0, 0, head_z - h * 0.06), h * 0.048),
    ]

    # Sculpted cranium, face/jaw, and brow
    parts.append(add_ellipsoid("Head", (0, -h * 0.015, head_z), (h * 0.085, h * 0.10, h * 0.10)))
    parts.append(add_ellipsoid("Jaw", (0, -h * 0.05, head_z - h * 0.05), (h * 0.06, h * 0.07, h * 0.05)))

    eye_r = h * 0.018
    eye_y = -h * 0.075
    eye_z = head_z
    eye_x = h * 0.042
    eyes = []
    for suffix, sign in (("L", 1), ("R", -1)):
        eye_pos = (sign * eye_x, eye_y, eye_z)
        eyes.append(eye_pos)
        parts.append(add_ellipsoid("Brow.%s" % suffix, (sign * eye_x, eye_y + h * 0.01, eye_z + eye_r * 0.9),
                                   (eye_r * 1.3, eye_r * 1.6, eye_r * 0.7), segments=12, rings=8))

        if armored:
            # Armored shoulder pauldrons
            p_pos = (sign * (shoulder_x + h * 0.03), 0, shoulder_z + h * 0.04)
            parts.append(add_ellipsoid("Pauldron.%s" % suffix, p_pos, (h * 0.09, h * 0.09, h * 0.06), segments=12, rings=8))

        if horned:
            h_base = Vector((sign * eye_x * 1.1, eye_y + h * 0.04, head_z + h * 0.07))
            h_mid = h_base + Vector((sign * h * 0.06, h * 0.08, h * 0.12))
            h_tip = h_mid + Vector((sign * h * 0.03, h * 0.12, h * 0.06))
            parts.append(add_tapered_path("Horn.%s" % suffix, [h_base, h_mid, h_tip], h * 0.035, h * 0.005, sides=6))

    if armored and not horned:
        # Centered helm crest
        c_base = Vector((0, -h * 0.03, head_z + h * 0.09))
        c_mid = c_base + Vector((0, h * 0.06, h * 0.07))
        c_tip = c_mid + Vector((0, h * 0.12, h * 0.03))
        parts.append(add_tapered_path("Crest", [c_base, c_mid, c_tip], h * 0.04, h * 0.008, sides=6))

    limbs = {}
    # Articulated arms (shoulder -> elbow -> hand)
    for suffix, sign in (("L", 1), ("R", -1)):
        name = "Arm.%s" % suffix
        shoulder = Vector((sign * shoulder_x, 0, shoulder_z))
        elbow = Vector((sign * (shoulder_x + h * 0.03), -h * 0.01, shoulder_z - h * 0.20))
        hand = Vector((sign * (shoulder_x + h * 0.04), 0, shoulder_z - h * 0.40))
        parts.append(add_sweep(name, _catmull_rom([shoulder, elbow, hand], 5),
                               _resample([arm_r * 1.3, arm_r * 1.05, arm_r * 0.9], 12), sides=12))
        parts.append(add_ellipsoid("%s_Fist" % name, tuple(hand + Vector((0, -h * 0.01, 0))),
                                   (arm_r * 1.1, arm_r * 1.3, arm_r * 1.0), segments=12, rings=8))
        limbs[name] = (tuple(shoulder), tuple(elbow), tuple(hand))

    # Articulated legs (hip -> knee -> foot with boot)
    for suffix, sign in (("L", 1), ("R", -1)):
        name = "Leg.%s" % suffix
        hip = Vector((sign * hip_x, 0, leg_len))
        knee = Vector((sign * hip_x, -h * 0.02, leg_len * 0.52))
        ankle = Vector((sign * hip_x, 0, leg_r * 1.5))
        foot_sole = Vector((sign * hip_x, -h * 0.04, leg_r))
        parts.append(add_sweep(name, _catmull_rom([hip, knee, ankle], 5),
                               _resample([leg_r * 1.5, leg_r * 1.15, leg_r * 0.95], 12), sides=12))
        parts.append(add_ellipsoid("%s_Foot" % name, tuple(foot_sole),
                                   (leg_r * 1.0, leg_r * 2.2, leg_r * 0.75), segments=12, rings=8))
        limbs[name] = (tuple(hip), tuple(knee), tuple(foot_sole))

    rig = {
        "root": (0, 0, 0),
        "spine": ((0, 0, leg_len), (0, 0, chest_top)),
        "neck_chain": [(0, 0, chest_top), (0, 0, head_z - h * 0.05)],
        "head": ((0, 0, head_z - h * 0.05), (0, -h * 0.02, head_z + h * 0.10)),
        "limbs": limbs,
        "tail": None,
        "eyes": eyes,
        "eye_radius": eye_r,
        "voxel_divisor": 85.0,
        "max_faces": 45000,
    }
    return parts, rig


DRAGON_WORDS = ("dragon",)
HORNED_WORDS = ("dragon", "wyrm", "leviathan", "naga")


def plan_serpent(h, length, segments, name="Serpent"):
    """Continuous swept body from snout tip (s=0) to tail tip (s=1), faces -Y.

    Dragons (by name) stand on four clawed legs and carry half-raised bat wings; wyrms and
    leviathans keep the horns and spines but no limbs; plain serpents lie on the ground."""
    word = name.lower()
    dragon = any(w in word for w in DRAGON_WORDS)
    horned = any(w in word for w in HORNED_WORDS)
    is_hooded = any(w in word for w in ("cobra", "naga", "viper"))
    is_rattle = "rattle" in word
    L = length
    leg_len = h * 0.42 if dragon else 0.0

    # Radius profile in units of h: snout, skull, neck, chest, belly, hips, tail.
    profile = [(0.0, 0.025), (0.02, 0.07), (0.045, 0.105), (0.065, 0.115), (0.085, 0.085),
               (0.15, 0.1), (0.25, 0.15), (0.32, 0.26), (0.42, 0.28), (0.5, 0.22),
               (0.6, 0.14), (0.8, 0.06), (1.0, 0.008)]

    def radius(s):
        for (s0, r0), (s1, r1) in zip(profile, profile[1:]):
            if s <= s1:
                return h * _lerp(r0, r1, _smoothstep(0.0, 1.0, (s - s0) / (s1 - s0)))
        return h * profile[-1][1]

    def width_scale(s):
        base_w = 1.25 if s < 0.075 else 1.12  # broad skull, slightly wide body
        if is_hooded and 0.08 <= s <= 0.24:
            # Flared muscular cobra hood
            hood_factor = math.sin((s - 0.08) / 0.16 * math.pi)
            return base_w + hood_factor * 1.85
        return base_w

    head_r = radius(0.065)
    chest_z = (leg_len * 0.85 + radius(0.32) * 0.95) if dragon else radius(0.32) * 0.95
    head_z = h - head_r * 0.9 if dragon else max(h * 0.55, chest_z + head_r * 2)

    def centre(s):
        y = -L * 0.5 + s * L * 0.92
        sway = math.sin((s - 0.45) * 2.8 * math.pi) * L * 0.06 * _smoothstep(0.45, 1.0, s)
        neck_sway = math.sin(s * 9.0) * L * 0.012 * (1.0 - _smoothstep(0.2, 0.35, s))
        x = sway + neck_sway
        r = radius(s)
        body_z = chest_z if dragon else r * 0.95
        if s < 0.3:  # head held high, neck descending to the chest
            z = _lerp(head_z, body_z, _smoothstep(0.06, 0.3, s))
            if s < 0.08:
                z -= (0.08 - s) * L * 0.25  # snout angled slightly down
        elif s <= 0.5:
            z = body_z
        else:  # tail sinks to the ground
            z = _lerp(body_z, r * 0.95, _smoothstep(0.5, 0.78, s))
        return Vector((x, y, z))

    n = 180
    s_values = [i / float(n - 1) for i in range(n)]
    spine_pts = [centre(s) for s in s_values]
    spine_radii = [(radius(s) * width_scale(s), radius(s)) for s in s_values]
    parts = [add_sweep("Body", spine_pts, spine_radii, sides=28, belly_flatten=0.78)]

    # Lower jaw: a narrower sweep under the snout leaves a mouth crease after fusing.
    jaw_s = [i / 20.0 * 0.075 + 0.004 for i in range(21)]
    jaw_pts = [centre(s) + Vector((0, 0, -radius(s) * 0.55)) for s in jaw_s]
    parts.append(add_sweep("Jaw", jaw_pts, [(radius(s) * 0.85, radius(s) * 0.45) for s in jaw_s], sides=16))

    # Curved venom fangs under upper snout
    fang_r = head_r * 0.08
    for suffix, sign in (("L", 1), ("R", -1)):
        fang_base = centre(0.022) + Vector((sign * head_r * 0.38, -head_r * 0.15, -radius(0.022) * 0.4))
        fang_mid = fang_base + Vector((0, head_r * 0.1, -head_r * 0.35))
        fang_tip = fang_base + Vector((sign * head_r * 0.05, head_r * 0.2, -head_r * 0.6))
        parts.append(add_tapered_path("Fang.%s" % suffix, [fang_base, fang_mid, fang_tip], fang_r, fang_r * 0.15, sides=8))

    eye_s = 0.05
    eye_c = centre(eye_s)
    eye_r = head_r * 0.2
    eyes = []
    for suffix, sign in (("L", 1), ("R", -1)):
        eye = eye_c + Vector((sign * radius(eye_s) * width_scale(eye_s) * 0.8, 0.0, radius(eye_s) * 0.35))
        eyes.append(tuple(eye))
        # Brow ridge over each eye.
        parts.append(add_ellipsoid("Brow.%s" % suffix, tuple(eye + Vector((0, eye_r * 0.4, eye_r * 0.9))),
                                   (eye_r * 1.4, eye_r * 2.2, eye_r * 0.8), segments=12, rings=8))

    if horned:
        R = head_r
        for suffix, sign in (("L", 1), ("R", -1)):
            base = centre(0.07) + Vector((sign * R * 0.6, 0, R * 0.65))
            path = [base, base + Vector((sign * R * 0.3, R * 1.2, R * 0.9)), base + Vector((sign * R * 0.55, R * 2.6, R * 1.05)),
                    base + Vector((sign * R * 0.45, R * 3.7, R * 0.55))]
            parts.append(add_tapered_path("Horn.%s" % suffix, path, R * 0.3, R * 0.02))
            small = centre(0.055) + Vector((sign * R * 0.95, 0, R * 0.05))
            parts.append(add_tapered_path("Horn2.%s" % suffix, [small, small + Vector((sign * R * 0.5, R * 0.9, R * 0.15)),
                                                                 small + Vector((sign * R * 0.7, R * 1.6, 0))], R * 0.14, R * 0.01))

    # Dorsal spines from behind the skull to near the tail tip, largest over the shoulders.
    s = 0.09
    while s < 0.93:
        c, r = centre(s), radius(s)
        size = r * (0.75 + 0.5 * _smoothstep(0.25, 0.4, s) * (1.0 - _smoothstep(0.5, 0.9, s)))
        base = c + Vector((0, 0, r * 0.85))
        parts.append(add_tapered_path("Spine%03d" % int(s * 1000),
                                      [base, base + Vector((0, size * 0.35, size * 0.45)), base + Vector((0, size * 0.85, size * 0.7))],
                                      r * 0.16, r * 0.01, sides=8))
        s += 0.022

    limbs = {}
    wings = {}
    if dragon:
        for label, s_leg, fwd in (("F", 0.31, -1.0), ("B", 0.47, 1.0)):
            c, r = centre(s_leg), radius(s_leg)
            thigh = r * (0.55 if label == "F" else 0.68)
            for suffix, sign in (("L", 1), ("R", -1)):
                hip = c + Vector((sign * r * 0.75, 0, -r * 0.15))
                # Front legs bend back at the elbow, hind legs forward at the knee, like a big reptile.
                knee = Vector((hip.x + sign * r * 0.35, hip.y - fwd * leg_len * 0.28, leg_len * 0.5))
                ankle = Vector((hip.x + sign * r * 0.4, hip.y + fwd * leg_len * 0.08, leg_len * 0.14))
                toe = Vector((ankle.x, ankle.y - leg_len * 0.3, thigh * 0.25))
                leg_name = "Leg%s.%s" % (label, suffix)
                parts.append(add_sweep(leg_name, _catmull_rom([hip, knee, ankle, toe], 8),
                                       _resample([thigh, thigh * 0.62, thigh * 0.42, thigh * 0.32], 25), sides=16))
                for k, spread in enumerate((-0.35, 0.0, 0.35)):
                    root = toe + Vector((sign * spread * thigh, -thigh * 0.2, 0))
                    tip = root + Vector((sign * spread * thigh * 0.6, -leg_len * 0.14, -thigh * 0.2))
                    mid = (root + tip) / 2 + Vector((0, 0, thigh * 0.18))
                    parts.append(add_tapered_path("%s_Claw%d" % (leg_name, k), [root, mid, tip], thigh * 0.12, thigh * 0.01, sides=8))
                limbs[leg_name] = (tuple(hip), tuple(knee), tuple(ankle))

        # Half-folded resting wings: elbow raised, wrist swept back, fingers trailing along the body.
        span = min(L * 0.55, h * 3.2)
        c, r = centre(0.28), radius(0.28)
        back = centre(0.5)
        for suffix, sign in (("L", 1), ("R", -1)):
            shoulder = c + Vector((sign * r * 0.55, 0, r * 0.7))
            elbow = c + Vector((sign * span * 0.16, -span * 0.02, r * 0.7 + span * 0.2))
            wrist = c + Vector((sign * span * 0.22, span * 0.18, r * 0.7 + span * 0.32))
            tips = [c + Vector((sign * span * 0.34, span * 0.3, r * 0.7 + span * 0.3)),
                    c + Vector((sign * span * 0.32, span * 0.48, r * 0.7 + span * 0.16)),
                    c + Vector((sign * span * 0.26, span * 0.6, r * 0.7 + span * 0.05)),
                    c + Vector((sign * span * 0.18, span * 0.66, r * 0.5))]
            attach = back + Vector((sign * radius(0.5) * 0.6, 0, radius(0.5) * 0.3))
            loop = [shoulder, elbow, wrist, tips[0]]
            for a, b in zip(tips, tips[1:] + [attach]):
                loop.append(b.lerp(a, 0.5).lerp(wrist, 0.18))  # scalloped trailing edge
                loop.append(b)
            if sign < 0:
                loop.reverse()
            parts.append(add_membrane("Membrane.%s" % suffix, [tuple(p) for p in loop], max(h * 0.022, 0.03)))
            strut = h * 0.028
            parts.append(add_sweep("Arm.%s" % suffix, _catmull_rom([shoulder, elbow, wrist], 6),
                                   _resample([strut * 1.6, strut * 1.2, strut], 13), sides=12))
            for k, tip in enumerate(tips):
                parts.append(add_tapered_path("Finger%d.%s" % (k, suffix), [wrist, wrist.lerp(tip, 0.5) + Vector((0, 0, span * 0.02)), tip],
                                              strut * 0.8, strut * 0.2, sides=10))
            wings["Wing.%s" % suffix] = (tuple(shoulder), tuple(elbow), tuple(wrist))

    if is_rattle:
        for idx, s_r in enumerate((0.93, 0.95, 0.97, 0.99)):
            r_c = centre(s_r)
            r_size = radius(0.9) * (1.1 - 0.15 * idx)
            parts.append(add_ellipsoid("Rattle%d" % idx, tuple(r_c), (r_size * 1.3, r_size * 0.8, r_size * 1.2), segments=12, rings=8))

    # Rig: a spine bone over the torso, chains forward to the head and back to the tail tip.
    chest, hips = centre(0.3), centre(0.48)
    neck_chain = [tuple(centre(s)) for s in (0.3, 0.24, 0.18, 0.12, 0.08)]
    tail_chain = [tuple(centre(s)) for s in (0.48, 0.56, 0.64, 0.72, 0.8, 0.88, 0.96)]
    limbs.update(wings)
    rig = {
        "root": (0, 0, 0),
        "spine": (tuple(hips), tuple(chest)),
        "head": (tuple(centre(0.08)), tuple(centre(0.0))),
        "limbs": limbs,
        "tail": None,
        "neck_chain": neck_chain,
        "tail_chain": tail_chain,
        "eyes": eyes,
        "eye_radius": eye_r,
        "voxel_divisor": 110.0,
        "max_faces": 60000,
    }
    return parts, rig


def plan_avian(h, length, name="Phoenix"):
    """Sculpted raptor/phoenix with deep breast keel, aerodynamic wing feathers, and fanned tail."""
    word = name.lower()
    leg_len = h * 0.35
    torso_r = (h * 0.18, length * 0.35, h * 0.22)
    torso_z = leg_len + torso_r[2] * 0.85
    head_y = -length * 0.35
    head_z = torso_z + h * 0.32
    span = min(length * 0.95, h * 1.5)

    # Aerodynamic torso keel
    parts = [add_ellipsoid("Keel", (0, -length * 0.06, torso_z), torso_r)]

    # S-curved cervical neck
    neck_pts = [
        Vector((0, -torso_r[1] * 0.7, torso_z + h * 0.06)),
        Vector((0, head_y + h * 0.08, torso_z + h * 0.20)),
        Vector((0, head_y, head_z - h * 0.05)),
    ]
    neck_curve = _catmull_rom(neck_pts, 5)
    parts.append(add_sweep("Neck", neck_curve, _resample([h * 0.085, h * 0.065, h * 0.055], len(neck_curve)), sides=14))

    # Raptor skull, hooked upper beak, and fitted lower beak
    parts.append(add_ellipsoid("Head", (0, head_y, head_z), (h * 0.08, h * 0.11, h * 0.085)))
    parts.append(add_tapered_path("BeakUpper", [
        (0, head_y - h * 0.08, head_z),
        (0, head_y - h * 0.18, head_z - h * 0.01),
        (0, head_y - h * 0.24, head_z - h * 0.06),
    ], h * 0.04, h * 0.005, sides=8))
    parts.append(add_tapered_path("BeakLower", [
        (0, head_y - h * 0.08, head_z - h * 0.03),
        (0, head_y - h * 0.18, head_z - h * 0.04),
    ], h * 0.03, h * 0.005, sides=8))

    # Feathered crown crest swept back
    parts.append(add_tapered_path("Crest", [
        (0, head_y + h * 0.04, head_z + h * 0.06),
        (0, head_y + h * 0.16, head_z + h * 0.12),
        (0, head_y + h * 0.30, head_z + h * 0.08),
    ], h * 0.035, h * 0.005, sides=6))

    # Piercing eyes
    eye_r = h * 0.018
    eye_y = head_y - h * 0.03
    eye_z = head_z + h * 0.01
    eye_x = h * 0.062
    eyes = []
    for suffix, sign in (("L", 1), ("R", -1)):
        eye_pos = (sign * eye_x, eye_y, eye_z)
        eyes.append(eye_pos)
        parts.append(add_ellipsoid("Brow.%s" % suffix, (sign * eye_x, eye_y, eye_z + eye_r * 0.8),
                                   (eye_r * 1.3, eye_r * 1.6, eye_r * 0.6), segments=12, rings=8))

    limbs = {}
    # Articulated aerodynamic wings with primary/secondary flight feathers
    for suffix, sign in (("L", 1), ("R", -1)):
        shoulder = Vector((sign * torso_r[0] * 0.75, -torso_r[1] * 0.1, torso_z + torso_r[2] * 0.4))
        elbow = Vector((sign * span * 0.40, -span * 0.04, torso_z + torso_r[2] * 0.6))
        wrist = Vector((sign * span * 0.85, span * 0.15, torso_z + torso_r[2] * 0.5))
        wing_tip = Vector((sign * span * 1.15, span * 0.35, torso_z + torso_r[2] * 0.3))
        trailing_mid = Vector((sign * span * 0.75, span * 0.45, torso_z + torso_r[2] * 0.2))
        trailing_in = Vector((sign * torso_r[0] * 0.8, span * 0.25, torso_z + torso_r[2] * 0.25))

        # Structural wing bone sweep
        wing_arm = [shoulder, elbow, wrist]
        parts.append(add_sweep("WingArm.%s" % suffix, _catmull_rom(wing_arm, 5),
                               _resample([h * 0.045, h * 0.035, h * 0.025], 11), sides=10))

        # Membrane / flight feather vane
        wing_loop = [shoulder, elbow, wrist, wing_tip, trailing_mid, trailing_in]
        if sign < 0:
            wing_loop.reverse()
        parts.append(add_membrane("WingFeathers.%s" % suffix, [tuple(p) for p in wing_loop], max(h * 0.015, 0.02)))
        limbs["Wing.%s" % suffix] = (tuple(shoulder), tuple(elbow), tuple(wrist))

    # Spread tail plumage fan
    tail_root = Vector((0, torso_r[1] * 0.7, torso_z + h * 0.02))
    tail_l = tail_root + Vector((h * 0.25, length * 0.35, -h * 0.04))
    tail_c = tail_root + Vector((0, length * 0.40, -h * 0.03))
    tail_r = tail_root + Vector((-h * 0.25, length * 0.35, -h * 0.04))
    parts.append(add_membrane("TailFan", [tuple(tail_root), tuple(tail_l), tuple(tail_c), tuple(tail_r)], max(h * 0.018, 0.02)))

    # Raptor legs with talons
    leg_r = h * 0.035
    for suffix, sign in (("L", 1), ("R", -1)):
        name = "Leg.%s" % suffix
        hip = Vector((sign * torso_r[0] * 0.45, 0, leg_len + leg_r))
        knee = Vector((sign * torso_r[0] * 0.45, h * 0.02, leg_len * 0.52))
        ankle = Vector((sign * torso_r[0] * 0.45, -h * 0.02, leg_r))
        parts.append(add_sweep(name, _catmull_rom([hip, knee, ankle], 5),
                               _resample([leg_r * 1.5, leg_r * 1.1, leg_r * 0.9], 11), sides=10))
        # 3 forward radiating talons + 1 rear hallux
        for k, ang in enumerate((-0.35, 0.0, 0.35)):
            t_root = ankle
            t_tip = ankle + Vector((sign * math.sin(ang) * h * 0.08, -math.cos(ang) * h * 0.08, -leg_r * 0.4))
            parts.append(add_tapered_path("%s_Talon%d" % (name, k), [t_root, t_tip], leg_r * 0.35, leg_r * 0.05, sides=6))
        # Rear hallux
        parts.append(add_tapered_path("%s_Hallux" % name, [ankle, ankle + Vector((0, h * 0.06, -leg_r * 0.4))],
                                      leg_r * 0.32, leg_r * 0.05, sides=6))
        limbs[name] = (tuple(hip), tuple(knee), tuple(ankle))

    rig = {
        "root": (0, 0, 0),
        "spine": ((0, torso_r[1] * 0.6, torso_z), (0, -torso_r[1] * 0.6, torso_z + h * 0.08)),
        "neck_chain": [tuple(p) for p in neck_curve[::3]],
        "head": ((0, head_y, head_z), (0, head_y - h * 0.22, head_z - h * 0.04)),
        "limbs": limbs,
        "tail": (tuple(tail_root), tuple(tail_c)),
        "eyes": eyes,
        "eye_radius": eye_r,
        "voxel_divisor": 85.0,
        "max_faces": 45000,
    }
    return parts, rig


def build_body(spec):
    h = spec["heightCm"] / 100.0
    length = spec["bodyLengthCm"] / 100.0
    archetype = spec["archetype"]
    name = spec.get("name", "Creature")
    if archetype == "quadruped":
        parts, rig = plan_quadruped(h, length, name)
    elif archetype == "biped":
        parts, rig = plan_biped(h, length, name)
    elif archetype == "serpent":
        parts, rig = plan_serpent(h, length, spec["segmentCount"], name)
    else:
        parts, rig = plan_avian(h, length, name)
        parts, rig = plan_avian(h, length)

    joints = [o for o in bpy.context.scene.objects if o.type == "MESH" and o not in parts]
    all_parts = parts + joints

    ensure_object_mode()
    deselect_all()
    for part in all_parts:
        part.select_set(True)
    bpy.context.view_layer.objects.active = all_parts[0]
    bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)
    bpy.ops.object.join()
    body = bpy.context.active_object
    body.name = "%s_Body" % spec["name"]

    # Fuse overlapping primitives into one closed manifold so bone heat can solve.
    voxel = max(min(h, length) / rig.get("voxel_divisor", 70.0), 0.004)
    remesh = body.modifiers.new(name="Fuse", type="REMESH")
    remesh.mode = "VOXEL"
    remesh.voxel_size = voxel
    remesh.use_smooth_shade = True
    activate(body)
    bpy.ops.object.modifier_apply(modifier=remesh.name)

    smooth = body.modifiers.new(name="Relax", type="CORRECTIVE_SMOOTH")
    smooth.iterations = 6
    smooth.smooth_type = "LENGTH_WEIGHTED"
    smooth.use_only_smooth = True
    bpy.ops.object.modifier_apply(modifier=smooth.name)

    # Keep the polycount game-ready.
    max_faces = rig.get("max_faces", 40000)
    if len(body.data.polygons) > max_faces:
        decimate = body.modifiers.new(name="Budget", type="DECIMATE")
        decimate.ratio = max_faces / float(len(body.data.polygons))
        bpy.ops.object.modifier_apply(modifier=decimate.name)

    bpy.ops.object.shade_smooth()
    bpy.ops.object.origin_set(type="ORIGIN_CURSOR")
    return body, rig


def _socket(sockets, identifier):
    for s in sockets:
        if s.identifier == identifier:
            return s
    raise GeneratorError("node socket %s not found" % identifier)


def _mix_color(nodes, links, a, b, factor):
    """Linear mix of two colour sockets (Mix node in RGBA mode)."""
    mix = nodes.new("ShaderNodeMix")
    mix.data_type = "RGBA"
    for target, src in ((_socket(mix.inputs, "Factor_Float"), factor), (_socket(mix.inputs, "A_Color"), a),
                        (_socket(mix.inputs, "B_Color"), b)):
        if isinstance(src, (int, float)):
            target.default_value = src
        elif isinstance(src, tuple):
            target.default_value = src
        else:
            links.new(src, target)
    return _socket(mix.outputs, "Result_Color")


def _math(nodes, links, op, a, b=None, c=None, clamp=False):
    node = nodes.new("ShaderNodeMath")
    node.operation = op
    node.use_clamp = clamp
    for i, src in enumerate((a, b, c)):
        if src is None:
            continue
        if isinstance(src, (int, float)):
            node.inputs[i].default_value = src
        else:
            links.new(src, node.inputs[i])
    return node.outputs[0]


def _ramp(nodes, links, value, lo, hi):
    """0..1 smoothstep of `value` between lo and hi."""
    node = nodes.new("ShaderNodeMapRange")
    node.interpolation_type = "SMOOTHSTEP"
    node.inputs["From Min"].default_value = lo
    node.inputs["From Max"].default_value = hi
    links.new(value, node.inputs["Value"])
    return node.outputs["Result"]


def build_scale_material(spec, cell_size):
    """Procedural reptile skin: domed scales with dark crevices, per-scale colour jitter, a lighter
    belly and darker dorsal ridge. Built in object space so it can be baked onto any UV layout."""
    mat = bpy.data.materials.new(name="M_%s_Skin" % spec["name"])
    mat.use_nodes = True
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    bsdf = nodes.get("Principled BSDF")
    out = nodes.get("Material Output")

    coord = nodes.new("ShaderNodeTexCoord")
    geo = nodes.new("ShaderNodeNewGeometry")
    scale = 1.0 / cell_size

    cells = nodes.new("ShaderNodeTexVoronoi")
    cells.voronoi_dimensions = "3D"
    cells.feature = "F1"
    cells.inputs["Scale"].default_value = scale
    cells.inputs["Randomness"].default_value = 0.85
    links.new(coord.outputs["Object"], cells.inputs["Vector"])

    edges = nodes.new("ShaderNodeTexVoronoi")
    edges.voronoi_dimensions = "3D"
    edges.feature = "DISTANCE_TO_EDGE"
    edges.inputs["Scale"].default_value = scale
    edges.inputs["Randomness"].default_value = 0.85
    links.new(coord.outputs["Object"], edges.inputs["Vector"])

    jitter_sep = nodes.new("ShaderNodeSeparateColor")
    links.new(cells.outputs["Color"], jitter_sep.inputs["Color"])
    jitter = jitter_sep.outputs[0]  # 0..1 random per scale

    crevice = _math(nodes, links, "SUBTRACT", 1.0, _ramp(nodes, links, edges.outputs["Distance"], 0.0, 0.09))
    dome = _ramp(nodes, links, edges.outputs["Distance"], 0.0, 0.32)
    height = _math(nodes, links, "MULTIPLY", dome, _math(nodes, links, "MULTIPLY_ADD", jitter, 0.4, 0.6))

    big = nodes.new("ShaderNodeTexNoise")
    big.inputs["Scale"].default_value = scale * 0.05
    big.inputs["Detail"].default_value = 3.0
    links.new(coord.outputs["Object"], big.inputs["Vector"])

    normal_z = nodes.new("ShaderNodeSeparateXYZ")
    links.new(geo.outputs["Normal"], normal_z.inputs[0])
    belly = _ramp(nodes, links, _math(nodes, links, "MULTIPLY", normal_z.outputs["Z"], -1.0), 0.25, 0.65)
    ridge = _ramp(nodes, links, normal_z.outputs["Z"], 0.55, 0.9)

    base = hex_to_linear_rgba(spec["colorHex"])
    # Physically based albedo for dark natural surfaces bottoms out around 0.05 linear; very dark
    # palette colours (e.g. #2b2233 ~ 0.02) are lifted to that floor, keeping their hue.
    peak = max(base[:3])
    if 0.0 < peak < 0.055:
        base = tuple(c * 0.055 / peak for c in base[:3]) + (1.0,)
    dark = tuple(c * 0.45 for c in base[:3]) + (1.0,)
    light = tuple(min(1.0, c * 1.9 + 0.05) for c in base[:3]) + (1.0,)
    belly_tone = tuple(min(1.0, c * 1.6 + 0.12 * w) for c, w in zip(base[:3], (1.0, 0.9, 0.75))) + (1.0,)

    color = _mix_color(nodes, links, base, light, _math(nodes, links, "MULTIPLY", jitter, 0.35))
    color = _mix_color(nodes, links, color, dark, _math(nodes, links, "MULTIPLY", big.outputs["Fac"], 0.5))
    color = _mix_color(nodes, links, color, dark, ridge)
    color = _mix_color(nodes, links, color, belly_tone, _math(nodes, links, "MULTIPLY", belly, 0.85))
    color = _mix_color(nodes, links, color, (0.01, 0.008, 0.008, 1.0), _math(nodes, links, "MULTIPLY", crevice, 0.8))
    links.new(color, bsdf.inputs["Base Color"])

    # Reptile scales: satin (0.5-0.65) on the plates, rough (~0.85) in the crevices.
    roughness = _math(nodes, links, "MULTIPLY_ADD", crevice, 0.25, _math(nodes, links, "MULTIPLY_ADD", jitter, 0.15, 0.5))
    links.new(roughness, bsdf.inputs["Roughness"])

    bump = nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.9
    bump.inputs["Distance"].default_value = cell_size * 0.35
    links.new(height, bump.inputs["Height"])
    links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

    links.new(bsdf.outputs[0], out.inputs["Surface"])
    return mat, {"color": color, "roughness": roughness}


def _new_image(name, size, non_color):
    img = bpy.data.images.new(name, width=size, height=size, alpha=False)
    if non_color:
        img.colorspace_settings.name = "Non-Color"
    return img


def bake_skin(body, spec, out_path, size):
    """Bakes the procedural skin to <fbx stem>_BaseColor/_Normal/_ORM.png next to the FBX
    (ORM: R = ambient occlusion, G = roughness, B = metallic) and swaps the body to an
    image-based material, so the look survives the trip to Unreal."""
    # pyrefly: ignore[missing-import]
    import numpy as np

    stem = os.path.splitext(os.path.abspath(out_path))[0]
    h = spec["heightCm"] / 100.0
    mat, sockets = build_scale_material(spec, cell_size=max(h * 0.05, 0.01))
    body.data.materials.clear()
    body.data.materials.append(mat)

    activate(body)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=math.radians(66.0), island_margin=0.002)
    bpy.ops.object.mode_set(mode="OBJECT")

    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.render.bake.margin = 8
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    out = nodes.get("Material Output")
    bsdf = nodes.get("Principled BSDF")
    target = nodes.new("ShaderNodeTexImage")
    nodes.active = target

    def bake(kind, image, samples, emit_from=None):
        target.image = image
        nodes.active = target  # Cycles bakes into the material's active image node
        scene.cycles.samples = samples
        if emit_from is not None:
            emission = nodes.new("ShaderNodeEmission")
            links.new(emit_from, emission.inputs["Color"])
            links.new(emission.outputs[0], out.inputs["Surface"])
        activate(body)
        if kind == "NORMAL":
            bpy.ops.object.bake(type="NORMAL", normal_space="TANGENT", margin=8, use_clear=True)
        else:
            bpy.ops.object.bake(type=kind, margin=8, use_clear=True)
        links.new(bsdf.outputs[0], out.inputs["Surface"])

    started = time.time()
    base_img = _new_image("T_%s_BaseColor" % spec["name"], size, non_color=False)
    bake("EMIT", base_img, 1, emit_from=sockets["color"])
    rough_img = _new_image("T_%s_Rough" % spec["name"], size, non_color=True)
    bake("EMIT", rough_img, 1, emit_from=sockets["roughness"])
    normal_img = _new_image("T_%s_Normal" % spec["name"], size, non_color=True)
    bake("NORMAL", normal_img, 1)
    ao_img = _new_image("T_%s_AO" % spec["name"], size, non_color=True)
    bake("AO", ao_img, 16)

    count = size * size * 4
    ao, rough = np.empty(count, dtype=np.float32), np.empty(count, dtype=np.float32)
    ao_img.pixels.foreach_get(ao)
    rough_img.pixels.foreach_get(rough)
    orm = np.zeros(count, dtype=np.float32)
    orm[0::4] = ao[0::4]
    orm[1::4] = rough[0::4]
    orm[3::4] = 1.0
    orm_img = _new_image("T_%s_ORM" % spec["name"], size, non_color=True)
    orm_img.pixels.foreach_set(orm)

    paths = {}
    for key, img in (("baseColor", base_img), ("normal", normal_img), ("orm", orm_img)):
        suffix = {"baseColor": "BaseColor", "normal": "Normal", "orm": "ORM"}[key]
        path = "%s_%s.png" % (stem, suffix)
        img.filepath_raw = path
        img.file_format = "PNG"
        img.save()
        paths[key] = path

    # Swap to an image-based material so the FBX carries the baked look as well.
    for node in list(nodes):
        if node not in (out, bsdf):
            nodes.remove(node)
    tex_base = nodes.new("ShaderNodeTexImage")
    tex_base.image = base_img
    links.new(tex_base.outputs["Color"], bsdf.inputs["Base Color"])
    tex_normal = nodes.new("ShaderNodeTexImage")
    tex_normal.image = normal_img
    normal_map = nodes.new("ShaderNodeNormalMap")
    links.new(tex_normal.outputs["Color"], normal_map.inputs["Color"])
    links.new(normal_map.outputs["Normal"], bsdf.inputs["Normal"])
    tex_orm = nodes.new("ShaderNodeTexImage")
    tex_orm.image = orm_img
    sep = nodes.new("ShaderNodeSeparateColor")
    links.new(tex_orm.outputs["Color"], sep.inputs["Color"])
    links.new(sep.outputs[1], bsdf.inputs["Roughness"])
    return {"textures": paths, "textureSize": size, "bakeSeconds": round(time.time() - started, 1)}


def add_eyes(body, spec, rig):
    """Glossy eyes as their own material slot (M_<name>_Eye), joined into the body and later
    weighted fully to the Head bone."""
    if not rig.get("eyes"):
        return
    eye_mat = bpy.data.materials.new(name="M_%s_Eye" % spec["name"])
    eye_mat.use_nodes = True
    bsdf = eye_mat.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = (0.02, 0.015, 0.01, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.05
    emission_input = bsdf.inputs.get("Emission Color") or bsdf.inputs.get("Emission")
    if emission_input is not None:
        emission_input.default_value = hex_to_linear_rgba(spec["emissiveHex"])
    strength = bsdf.inputs.get("Emission Strength")
    if strength is not None:
        strength.default_value = 1.5
    body.data.materials.append(eye_mat)
    eye_slot = len(body.data.materials) - 1

    eye_objs = []
    for i, centre in enumerate(rig["eyes"]):
        eye = add_ellipsoid("Eye%d" % i, centre, (rig["eye_radius"],) * 3, segments=16, rings=10)
        eye.data.materials.append(eye_mat)
        for poly in eye.data.polygons:
            poly.material_index = 0
        eye_objs.append(eye)
    ensure_object_mode()
    deselect_all()
    for eye in eye_objs:
        eye.select_set(True)
    activate(eye_objs[0])
    for eye in eye_objs:
        eye.select_set(True)
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    eye_vert_count = sum(len(e.data.vertices) for e in eye_objs)
    before = len(body.data.vertices)
    body.select_set(True)
    bpy.context.view_layer.objects.active = body
    bpy.ops.object.join()
    # Joined eye faces keep their own material via the merged slot list; pin them to the eye slot.
    group = body.vertex_groups.new(name="EyeMask")
    eye_verts = list(range(before, before + eye_vert_count))
    group.add(eye_verts, 1.0, "REPLACE")
    eye_vset = set(eye_verts)
    for poly in body.data.polygons:
        if poly.vertices[0] in eye_vset:
            poly.material_index = eye_slot


def cycles_available():
    # Render engines register at runtime, so the RNA enum listing is incomplete; just try it.
    render = bpy.context.scene.render
    previous = render.engine
    try:
        render.engine = "CYCLES"
        return True
    except TypeError:
        return False
    finally:
        render.engine = previous


def apply_material(body, spec, out_path=None, texture_size=2048):
    if spec["archetype"] == "serpent" and out_path:
        if cycles_available():
            return bake_skin(body, spec, out_path, texture_size)
        # The baked skin needs Cycles. A damaged Blender install (or a build without Cycles) keeps
        # the new body and rig but falls back to the flat material instead of failing the creature.
        print("[blender] Cycles is unavailable (check the Blender install); skipping the skin bake")
    mat = bpy.data.materials.new(name="M_%s" % spec["name"])
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    if bsdf is None:
        raise GeneratorError("Principled BSDF node missing in default material")
    bsdf.inputs["Base Color"].default_value = hex_to_linear_rgba(spec["colorHex"])
    bsdf.inputs["Roughness"].default_value = 0.55
    emission_input = bsdf.inputs.get("Emission Color") or bsdf.inputs.get("Emission")
    if emission_input is not None:
        emission_input.default_value = hex_to_linear_rgba(spec["emissiveHex"])
    strength = bsdf.inputs.get("Emission Strength")
    if strength is not None:
        strength.default_value = 0.0 if spec["emissiveHex"].lower() in ("#000000", "000000") else 0.6
    body.data.materials.clear()
    body.data.materials.append(mat)
    return mat


# --------------------------------------------------------------------------- #
# Armature                                                                    #
# --------------------------------------------------------------------------- #

def build_armature(spec, rig):
    h = spec["heightCm"] / 100.0
    arm_data = bpy.data.armatures.new("%s_Rig" % spec["name"])
    arm_obj = bpy.data.objects.new("%s_Armature" % spec["name"], arm_data)
    bpy.context.scene.collection.objects.link(arm_obj)
    arm_data.display_type = "STICK"
    activate(arm_obj)
    bpy.ops.object.mode_set(mode="EDIT")
    eb = arm_data.edit_bones

    root = eb.new("Root")
    root.head = Vector(rig["root"])
    root.tail = Vector(rig["root"]) + Vector((0, 0, max(h * 0.15, 0.05)))
    root.use_deform = False

    spine = eb.new("Spine")
    spine.head = Vector(rig["spine"][0])
    spine.tail = Vector(rig["spine"][1])
    spine.parent = root
    spine.use_connect = False

    head_parent = spine
    # Long bodies get bone chains so the neck and tail can bend along their length.
    for chain_key, prefix in (("neck_chain", "Neck"), ("tail_chain", "Tail")):
        chain = rig.get(chain_key)
        if not chain:
            continue
        parent = spine
        for i, (a, b) in enumerate(zip(chain, chain[1:])):
            bone = eb.new("%s%02d" % (prefix, i + 1))
            bone.head = Vector(a)
            bone.tail = Vector(b)
            bone.parent = parent
            bone.use_connect = i > 0
            parent = bone
        if prefix == "Neck":
            head_parent = parent

    head = eb.new("Head")
    head.head = Vector(rig["head"][0])
    head.tail = Vector(rig["head"][1])
    head.parent = head_parent
    head.use_connect = False

    for name, points in sorted(rig["limbs"].items()):
        if isinstance(points, (list, tuple)) and len(points) >= 3:
            parent = spine
            base, dot, suffix = name.partition(".")
            labels = ["", "Mid", "End", "Tip"]
            for i in range(len(points) - 1):
                bone_name = "%s%s%s%s" % (base, labels[min(i, len(labels) - 1)], dot, suffix)
                bone = eb.new(bone_name)
                bone.head = Vector(points[i])
                bone.tail = Vector(points[i + 1])
                bone.parent = parent
                bone.use_connect = i > 0
                parent = bone
        else:
            start, end = points
            bone = eb.new(name)
            bone.head = Vector(start)
            bone.tail = Vector(end)
            bone.parent = spine
            bone.use_connect = False

    if rig.get("tail"):
        tail = eb.new("Tail")
        tail.head = Vector(rig["tail"][0])
        tail.tail = Vector(rig["tail"][1])
        tail.parent = spine
        tail.use_connect = False

    for bone in eb:
        if (bone.tail - bone.head).length < 1e-4:
            bone.tail = bone.head + Vector((0, 0, 0.01))
    bpy.ops.object.mode_set(mode="OBJECT")
    return arm_obj


def bind_skin(body, arm_obj):
    deselect_all()
    body.select_set(True)
    arm_obj.select_set(True)
    bpy.context.view_layer.objects.active = arm_obj
    method = "bone_heat"
    try:
        bpy.ops.object.parent_set(type="ARMATURE_AUTO")
    except RuntimeError as exc:
        print("[blender] bone heat failed (%s); using nearest-bone weights" % exc)
        method = "nearest_bone"
        bpy.ops.object.parent_set(type="ARMATURE_NAME")
    unweighted = count_unweighted(body, arm_obj)
    if unweighted > len(body.data.vertices) * 0.25:
        # Bone heat gave up on much of the mesh (common on dense, multi-part creatures):
        # rebuild every weight as a smooth blend of the nearest bones instead.
        smooth_distance_weights(body, arm_obj)
        method = "distance_blend"
        repaired = unweighted
    else:
        repaired = repair_weights(body, arm_obj)
        if repaired and method == "bone_heat":
            method = "bone_heat+nearest_fill"
    pin_eyes_to_head(body)
    return method, repaired


def _deform_segments(arm_obj):
    to_world = arm_obj.matrix_world
    return [(b.name, to_world @ b.head_local, to_world @ b.tail_local) for b in arm_obj.data.bones if b.use_deform]


def count_unweighted(body, arm_obj):
    names = {name for name, _, _ in _deform_segments(arm_obj)}
    indices = {g.index for g in body.vertex_groups if g.name in names}
    return sum(1 for v in body.data.vertices if sum(g.weight for g in v.groups if g.group in indices) <= 1e-5)


def smooth_distance_weights(body, arm_obj, neighbours=3, falloff=4.0):
    """Each vertex weighted to its `neighbours` nearest bone segments, w ~ 1 / distance^falloff."""
    # pyrefly: ignore[missing-import]
    import numpy as np

    segments = _deform_segments(arm_obj)
    count = len(body.data.vertices)
    co = np.empty(count * 3, dtype=np.float64)
    body.data.vertices.foreach_get("co", co)
    world = np.array(body.matrix_world)
    pts = co.reshape(-1, 3) @ world[:3, :3].T + world[:3, 3]

    dist = np.empty((count, len(segments)))
    for j, (_, a, b) in enumerate(segments):
        a, b = np.array(a), np.array(b)
        ab = b - a
        denom = max(float(ab @ ab), 1e-12)
        t = np.clip(((pts - a) @ ab) / denom, 0.0, 1.0)
        dist[:, j] = np.linalg.norm(a + t[:, None] * ab - pts, axis=1)

    k = min(neighbours, len(segments))
    nearest = np.argsort(dist, axis=1)[:, :k]
    w = 1.0 / np.maximum(np.take_along_axis(dist, nearest, axis=1), 1e-4) ** falloff
    w /= w.sum(axis=1, keepdims=True)

    groups = []
    for name, _, _ in segments:
        group = body.vertex_groups.get(name) or body.vertex_groups.new(name=name)
        group.remove(list(range(count)))
        groups.append(group)
    for j, group in enumerate(groups):
        for slot in range(k):
            sel = np.nonzero((nearest[:, slot] == j) & (w[:, slot] > 0.01))[0]
            # Vertex groups take one weight per call, so batch the vertices by rounded weight.
            values = np.round(w[sel, slot], 3)
            for value in np.unique(values):
                group.add(sel[values == value].tolist(), float(value), "ADD")


def pin_eyes_to_head(body):
    """Eyes are separate shells inside the head; bone heat smears them across nearby bones."""
    mask = body.vertex_groups.get("EyeMask")
    head = body.vertex_groups.get("Head")
    if mask is None or head is None:
        return
    eye_verts = [v.index for v in body.data.vertices if any(g.group == mask.index for g in v.groups)]
    for group in body.vertex_groups:
        if group.name not in ("EyeMask", "Head"):
            group.remove(eye_verts)
    head.add(eye_verts, 1.0, "REPLACE")
    body.vertex_groups.remove(mask)


def repair_weights(body, arm_obj):
    """Assign any unweighted vertex fully to its nearest deforming bone segment."""
    bones = [b for b in arm_obj.data.bones if b.use_deform]
    segments = []
    to_world = arm_obj.matrix_world
    for bone in bones:
        group = body.vertex_groups.get(bone.name) or body.vertex_groups.new(name=bone.name)
        segments.append((group, to_world @ bone.head_local, to_world @ bone.tail_local))

    group_index = {g.index for g, _, _ in segments}
    mesh_world = body.matrix_world
    repaired = 0
    for vert in body.data.vertices:
        total = sum(g.weight for g in vert.groups if g.group in group_index)
        if total > 1e-5:
            continue
        p = mesh_world @ vert.co
        best = None
        best_d = float("inf")
        for group, a, b in segments:
            ab = b - a
            denom = ab.length_squared
            t = 0.0 if denom == 0 else max(0.0, min(1.0, (p - a).dot(ab) / denom))
            d = (a + ab * t - p).length
            if d < best_d:
                best_d = d
                best = group
        if best is not None:
            best.add([vert.index], 1.0, "REPLACE")
            repaired += 1
    return repaired


# --------------------------------------------------------------------------- #
# Animation                                                                   #
# --------------------------------------------------------------------------- #

def iter_fcurves(obj):
    anim = obj.animation_data
    if anim is None or anim.action is None:
        return
    action = anim.action
    layers = getattr(action, "layers", None)
    if layers is not None and len(layers) > 0:
        slot = getattr(anim, "action_slot", None)
        for layer in layers:
            for strip in layer.strips:
                bag = strip.channelbag(slot) if slot is not None else None
                if bag is not None:
                    for fc in bag.fcurves:
                        yield fc
        return
    for fc in getattr(action, "fcurves", []):
        yield fc


def _finalize_action_fcurves(arm_obj, loop=True):
    for fc in iter_fcurves(arm_obj):
        for kp in fc.keyframe_points:
            kp.interpolation = "BEZIER"
            kp.handle_left_type = "AUTO_CLAMPED"
            kp.handle_right_type = "AUTO_CLAMPED"
        if loop and not any(m.type == "CYCLES" for m in fc.modifiers):
            fc.modifiers.new(type="CYCLES")
        fc.update()


def animate(spec, arm_obj, fps):
    scene = bpy.context.scene
    breath_hz = float(spec["breathHz"])
    gait_hz = float(spec["gaitHz"])
    h = spec["heightCm"] / 100.0
    archetype = spec["archetype"]

    activate(arm_obj)
    bpy.ops.object.mode_set(mode="POSE")
    pose = arm_obj.pose.bones
    for pb in pose:
        pb.rotation_mode = "XYZ"

    arm_obj.animation_data_create()
    chained = "Tail01" in pose or "Tail02" in pose

    # ------------------------------------------------------------------------- #
    # 1. Idle Loop Action                                                       #
    # ------------------------------------------------------------------------- #
    loop_frames_idle = max(24, int(round(fps / breath_hz)))
    loop_sec_idle = loop_frames_idle / float(fps)
    gait_cycles_idle = max(1, int(round(gait_hz * loop_sec_idle)))

    action_idle = bpy.data.actions.new("%s_IdleLoop" % spec["name"])
    arm_obj.animation_data.action = action_idle

    step = 2
    keyed_idle = 0
    for frame in range(1, loop_frames_idle + 2, step):
        t = (frame - 1) / float(loop_frames_idle)
        breath = math.sin(2 * math.pi * t)
        micro_gait = 2 * math.pi * gait_cycles_idle * t

        spine = pose["Spine"]
        pump = 0.0 if chained else 1.0
        spine.scale = (1.0 + 0.035 * breath * pump, 1.0 + 0.01 * breath * pump, 1.0 + 0.035 * breath * pump)
        spine.rotation_euler = (0.03 * breath, 0.0, 0.0)
        spine.keyframe_insert("scale", frame=frame)
        spine.keyframe_insert("rotation_euler", frame=frame)

        head = pose["Head"]
        head.rotation_euler = (0.05 * math.sin(2 * math.pi * t + 0.8), 0.04 * math.sin(micro_gait * 0.5), 0.0)
        head.keyframe_insert("rotation_euler", frame=frame)

        root = pose["Root"]
        root.location = (0.0, 0.0, 0.0)
        root.keyframe_insert("location", frame=frame)

        for pb in pose:
            name = pb.name
            if name.startswith("Leg"):
                phase = 0.0 if name.endswith(".L") else math.pi
                if "B" in name:
                    phase += math.pi
                if "Mid" in name or "Knee" in name:
                    pb.rotation_euler = (0.02 * math.cos(micro_gait + phase), 0.0, 0.0)
                else:
                    pb.rotation_euler = (0.03 * math.sin(micro_gait + phase), 0.0, 0.0)
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name.startswith("Arm"):
                phase = math.pi if name.endswith(".L") else 0.0
                if "Mid" in name:
                    pb.rotation_euler = (0.03 * breath, 0.0, 0.0)
                else:
                    pb.rotation_euler = (0.04 * math.sin(micro_gait + phase), 0.0, 0.04 * breath)
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name.startswith("Wing"):
                side = 1.0 if name.endswith(".L") else -1.0
                if "Mid" in name:
                    pb.rotation_euler = (0.0, 0.03 * breath, side * 0.04 * breath)
                else:
                    pb.rotation_euler = (0.0, 0.06 * breath, side * 0.08 * breath)
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name == "Tail":
                pb.rotation_euler = (0.06 * breath, 0.0, 0.18 * math.sin(micro_gait * 0.5))
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name.startswith("Tail"):
                k = int(name[4:]) if name[4:].isdigit() else 1
                pb.rotation_euler = (0.02 * breath, 0.0, (0.03 + 0.02 * k) * math.sin(micro_gait * 0.5 - 0.5 * k))
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name.startswith("Neck"):
                k = int(name[4:]) if name[4:].isdigit() else 1
                pb.rotation_euler = (0.02 * math.sin(2 * math.pi * t + 0.3 * k), 0.0, 0.02 * math.sin(micro_gait * 0.5 - 0.4 * k))
                pb.keyframe_insert("rotation_euler", frame=frame)
        if archetype == "serpent":
            spine.rotation_euler = (0.03 * breath, 0.0, 0.08 * math.sin(micro_gait * 0.5))
            spine.keyframe_insert("rotation_euler", frame=frame)
        keyed_idle += 1

    _finalize_action_fcurves(arm_obj, loop=True)

    # ------------------------------------------------------------------------- #
    # 2. Walk Loop Action                                                       #
    # ------------------------------------------------------------------------- #
    # 2 full gait cycles so both left and right strides seamlessly loop
    loop_frames_walk = max(30, int(round(fps / gait_hz * 2.0)))
    action_walk = bpy.data.actions.new("%s_WalkLoop" % spec["name"])
    arm_obj.animation_data.action = action_walk

    keyed_walk = 0
    for frame in range(1, loop_frames_walk + 2, step):
        t = (frame - 1) / float(loop_frames_walk)
        gait = 4 * math.pi * t  # 2 full stride cycles

        root = pose["Root"]
        bob = 0.022 * h * abs(math.sin(gait)) if archetype != "serpent" else 0.0
        root.location = (0.0, bob, 0.0)
        root.keyframe_insert("location", frame=frame)

        spine = pose["Spine"]
        if archetype == "biped":
            spine.rotation_euler = (0.02 * math.sin(gait), 0.04 * math.sin(gait * 0.5), 0.03 * math.cos(gait * 0.5))
        elif archetype == "quadruped":
            spine.rotation_euler = (0.04 * math.sin(gait), 0.03 * math.sin(gait * 0.5), 0.0)
        elif archetype == "avian":
            spine.rotation_euler = (0.08 * math.sin(gait), 0.0, 0.0)
        elif archetype == "serpent":
            spine.rotation_euler = (0.0, 0.0, 0.28 * math.sin(gait))
        spine.keyframe_insert("rotation_euler", frame=frame)

        head = pose["Head"]
        head.rotation_euler = (0.04 * math.sin(gait), -0.03 * math.sin(gait * 0.5), 0.0)
        head.keyframe_insert("rotation_euler", frame=frame)

        for pb in pose:
            name = pb.name
            if name.startswith("Leg"):
                phase = 0.0 if name.endswith(".L") else math.pi
                if "B" in name:
                    phase += math.pi  # diagonal quadruped trot (FL+BR vs FR+BL)
                if "Mid" in name:
                    # Knee/elbow flexion on backswing
                    flex = 0.35 * max(0.0, -math.sin(gait + phase))
                    pb.rotation_euler = (flex, 0.0, 0.0)
                else:
                    swing = 0.42 * math.sin(gait + phase)
                    pb.rotation_euler = (swing, 0.0, 0.0)
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name.startswith("Arm"):
                phase = math.pi if name.endswith(".L") else 0.0
                if "Mid" in name:
                    flex = 0.26 * max(0.0, math.sin(gait + phase))
                    pb.rotation_euler = (flex, 0.0, 0.0)
                else:
                    swing = 0.34 * math.sin(gait + phase)
                    pb.rotation_euler = (swing, 0.0, 0.0)
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name.startswith("Wing"):
                side = 1.0 if name.endswith(".L") else -1.0
                if archetype == "avian":
                    # Flight flap cycle
                    if "Mid" in name:
                        pb.rotation_euler = (0.0, 0.35 * math.sin(gait + 0.4), side * 0.45 * max(0.0, math.sin(gait)))
                    else:
                        pb.rotation_euler = (0.0, 0.55 * math.sin(gait), side * 0.35 * math.cos(gait))
                else:
                    pb.rotation_euler = (0.0, 0.12 * math.sin(gait), side * 0.18 * math.sin(gait))
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name == "Tail":
                pb.rotation_euler = (0.08 * math.sin(gait), 0.0, 0.32 * math.sin(gait * 0.5))
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name.startswith("Tail"):
                k = int(name[4:]) if name[4:].isdigit() else 1
                pb.rotation_euler = (0.03 * math.sin(gait), 0.0, (0.08 + 0.03 * k) * math.sin(gait - 0.65 * k))
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name.startswith("Neck"):
                k = int(name[4:]) if name[4:].isdigit() else 1
                pb.rotation_euler = (0.03 * math.sin(gait - 0.3 * k), 0.0, 0.05 * math.sin(gait * 0.5 - 0.3 * k))
                pb.keyframe_insert("rotation_euler", frame=frame)
        keyed_walk += 1

    _finalize_action_fcurves(arm_obj, loop=True)

    # ------------------------------------------------------------------------- #
    # 3. Attack / Roar Action                                                   #
    # ------------------------------------------------------------------------- #
    attack_frames = 60
    action_attack = bpy.data.actions.new("%s_AttackAction" % spec["name"])
    arm_obj.animation_data.action = action_attack

    keyed_attack = 0
    for frame in range(1, attack_frames + 1, step):
        t = (frame - 1) / float(attack_frames - 1)
        root = pose["Root"]
        spine = pose["Spine"]
        head = pose["Head"]

        if t < 0.32:
            # Anticipation: creature pulls back, coils down
            p = t / 0.32
            root.location = (0.0, -0.06 * h * p, -0.05 * h * p)
            spine.rotation_euler = (-0.16 * p, 0.0, 0.0)
            head.rotation_euler = (-0.22 * p, 0.0, 0.0)
            arm_pose = (-0.20 * p, 0.0, -0.15 * p)
            leg_pose = (0.18 * p, 0.0, 0.0)
            wing_pose = (0.0, -0.15 * p, -0.20 * p)
        elif t < 0.65:
            # Climax: explosive forward strike / roar
            p = (t - 0.32) / 0.33
            p_ease = math.sin(p * math.pi * 0.5)
            root.location = (0.0, _lerp(-0.06 * h, 0.14 * h, p_ease), _lerp(-0.05 * h, 0.08 * h, p_ease))
            spine.rotation_euler = (_lerp(-0.16, 0.24, p_ease), 0.0, 0.0)
            head.rotation_euler = (_lerp(-0.22, 0.38, p_ease), 0.0, 0.0)
            arm_pose = (_lerp(-0.20, 0.60, p_ease), 0.0, _lerp(-0.15, 0.25, p_ease))
            leg_pose = (_lerp(0.18, -0.22, p_ease), 0.0, 0.0)
            wing_pose = (0.0, _lerp(-0.15, 0.50, p_ease), _lerp(-0.20, 0.70, p_ease))
        else:
            # Recovery: return smoothly toward resting stance
            p = (t - 0.65) / 0.35
            p_ease = 1.0 - math.cos(p * math.pi * 0.5)
            root.location = (0.0, _lerp(0.14 * h, 0.0, p_ease), _lerp(0.08 * h, 0.0, p_ease))
            spine.rotation_euler = (_lerp(0.24, 0.0, p_ease), 0.0, 0.0)
            head.rotation_euler = (_lerp(0.38, 0.0, p_ease), 0.0, 0.0)
            arm_pose = (_lerp(0.60, 0.0, p_ease), 0.0, _lerp(0.25, 0.0, p_ease))
            leg_pose = (_lerp(-0.22, 0.0, p_ease), 0.0, 0.0)
            wing_pose = (0.0, _lerp(0.50, 0.0, p_ease), _lerp(0.70, 0.0, p_ease))

        root.keyframe_insert("location", frame=frame)
        spine.keyframe_insert("rotation_euler", frame=frame)
        head.keyframe_insert("rotation_euler", frame=frame)

        for pb in pose:
            name = pb.name
            if name.startswith("Leg"):
                pb.rotation_euler = leg_pose
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name.startswith("Arm"):
                pb.rotation_euler = arm_pose
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name.startswith("Wing"):
                side = 1.0 if name.endswith(".L") else -1.0
                pb.rotation_euler = (wing_pose[0], wing_pose[1], side * wing_pose[2])
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name == "Tail" or name.startswith("Tail"):
                pb.rotation_euler = (0.15 * math.sin(t * math.pi * 3.0), 0.0, 0.45 * math.sin(t * math.pi * 2.0))
                pb.keyframe_insert("rotation_euler", frame=frame)
            elif name.startswith("Neck"):
                pb.rotation_euler = (spine.rotation_euler[0] * 0.6, 0.0, 0.0)
                pb.keyframe_insert("rotation_euler", frame=frame)
        keyed_attack += 1

    _finalize_action_fcurves(arm_obj, loop=False)

    # ------------------------------------------------------------------------- #
    # Push Actions to NLA Tracks for Multi-Take FBX Export                      #
    # ------------------------------------------------------------------------- #
    actions = [action_idle, action_walk, action_attack]
    for act in actions:
        track = arm_obj.animation_data.nla_tracks.new()
        track.name = act.name
        start_f = int(act.frame_range[0])
        strip = track.strips.new(act.name, start_f, act)
        strip.action_frame_start = act.frame_range[0]
        strip.action_frame_end = act.frame_range[1]

    # Leave IdleLoop as the primary active action for preview
    arm_obj.animation_data.action = action_idle
    scene.frame_start = 1
    scene.frame_end = loop_frames_idle + 1
    bpy.ops.object.mode_set(mode="OBJECT")
    scene.frame_set(1)

    return {
        "loopFrames": loop_frames_idle,
        "fps": fps,
        "gaitCycles": gait_cycles_idle,
        "keyframes": keyed_idle + keyed_walk + keyed_attack,
        "action": action_idle.name,
        "actions": [a.name for a in actions],
    }


# --------------------------------------------------------------------------- #
# Export                                                                      #
# --------------------------------------------------------------------------- #

def export_fbx(out_path, body, arm_obj):
    out_dir = os.path.dirname(os.path.abspath(out_path))
    os.makedirs(out_dir, exist_ok=True)
    deselect_all()
    body.select_set(True)
    arm_obj.select_set(True)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.export_scene.fbx(
        filepath=os.path.abspath(out_path),
        use_selection=True,
        object_types={"ARMATURE", "MESH"},
        apply_unit_scale=True,
        apply_scale_options="FBX_SCALE_NONE",
        axis_forward="-Z",
        axis_up="Y",
        use_mesh_modifiers=True,
        mesh_smooth_type="FACE",
        use_tspace=True,
        add_leaf_bones=False,
        primary_bone_axis="Y",
        secondary_bone_axis="X",
        armature_nodetype="NULL",
        bake_anim=True,
        bake_anim_use_all_bones=True,
        bake_anim_use_nla_strips=True,
        bake_anim_use_all_actions=True,
        bake_anim_force_startend_keying=True,
        bake_anim_step=1.0,
        bake_anim_simplify_factor=0.0,
        path_mode="AUTO",
    )
    if not os.path.isfile(out_path) or os.path.getsize(out_path) == 0:
        raise GeneratorError("FBX export produced no file at %s" % out_path)


def emit(result):
    sys.stdout.write("\n" + RESULT_PREFIX + json.dumps(result, sort_keys=True) + "\n")
    sys.stdout.flush()


def main():
    started = time.time()
    args = parse_args()
    try:
        spec = load_spec(args.spec)
        reset_scene(args.fps)
        body, rig = build_body(spec)
        skin = apply_material(body, spec, args.out, args.texture_size)
        add_eyes(body, spec, rig)
        arm_obj = build_armature(spec, rig)
        weight_method, repaired = bind_skin(body, arm_obj)
        anim = animate(spec, arm_obj, args.fps)
        export_fbx(args.out, body, arm_obj)
        if args.blend:
            bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(args.blend))

        result = {
            "ok": True,
            "entityId": spec["id"],
            "name": spec["name"],
            "archetype": spec["archetype"],
            "fbxPath": os.path.abspath(args.out),
            "unrealAssetPath": spec.get("unrealAssetPath"),
            "vertices": len(body.data.vertices),
            "faces": len(body.data.polygons),
            "bones": [b.name for b in arm_obj.data.bones],
            "weighting": {"method": weight_method, "repairedVertices": repaired},
            "animation": anim,
            "skin": skin if isinstance(skin, dict) else None,
            "blenderVersion": bpy.app.version_string,
            "seconds": round(time.time() - started, 3),
        }
        if args.report:
            with open(args.report, "w", encoding="utf-8") as handle:
                json.dump(result, handle, indent=2, sort_keys=True)
        emit(result)
        return 0
    except Exception as exc:  # noqa: BLE001 - report every failure to the orchestrator
        traceback.print_exc()
        emit({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc), "seconds": round(time.time() - started, 3)})
        return 1


if __name__ == "__main__":
    code = main()
    sys.stdout.flush()
    sys.stderr.flush()
    # Blender ignores the script's return value; os._exit gives the orchestrator a real exit code.
    os._exit(code)
