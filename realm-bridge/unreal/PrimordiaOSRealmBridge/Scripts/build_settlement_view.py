# Settlement viewer — builds your governed settlement inside the level.
# Run in the Unreal Editor Python console:
#   py "C:/Users/Shane/Documents/dev/primordia-spellwright-standalone/realm-bridge/unreal/PrimordiaOSRealmBridge/Scripts/build_settlement_view.py"
# Reads data/settlement-world-<seed>.json from the Settlement Run and
# spawns: ground, resource markers, hearths (lit), granaries, walls,
# ruins, and one actor per living agent. Labels carry sigils and
# builders so the level itself shows provenance.
import json
import unreal

SEED = 1234
WORLD_PATH = f"C:/Users/Shane/Documents/dev/primordia-spellwright-standalone/realm-bridge/pipeline/data/settlement-world-{SEED}.json"
CELL = 300.0  # Unreal cm per civilization cell

sub = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)


def clear_settlement():
    for actor in sub.get_all_level_actors():
        if actor.get_actor_label().startswith("Settlement"):
            sub.destroy_actor(actor)


def spawn(cls, x, y, z, label):
    actor = sub.spawn_actor_from_class(cls, unreal.Vector(x * CELL, y * CELL, z), unreal.Rotator(0, 0, 0))
    actor.set_actor_label(label)
    return actor


with open(WORLD_PATH) as f:
    world = json.load(f)

clear_settlement()
cube = unreal.load_asset("/Engine/BasicShapes/Cube")
sphere = unreal.load_asset("/Engine/BasicShapes/Sphere")

ground = spawn(unreal.StaticMeshActor, 16, 16, -60, "SettlementGround")
ground.static_mesh_component.set_static_mesh(cube)
ground.set_actor_scale3d(unreal.Vector(100, 100, 1))

for c in world["cells"]:
    m = spawn(unreal.StaticMeshActor, c["x"], c["y"], 30,
              f"SettlementResource {c['resource']} x{c['amount']} at {c['x']},{c['y']}")
    m.static_mesh_component.set_static_mesh(sphere)
    m.set_actor_scale3d(unreal.Vector(0.5, 0.5, 0.5))

for s in world["structures"]:
    builders = "+".join(s["builders"][:3])
    if s["kind"] == "hearth" and s["stage"] >= 2:
        light = spawn(unreal.PointLight, s["x"], s["y"], 160,
                      f"SettlementHearth lit by {builders} at {s['x']},{s['y']}")
        light.light_component.set_intensity(900.0)
        light.light_component.set_light_color(unreal.Color(255, 180, 100, 255))
        light.light_component.set_attenuation_radius(1000.0)
        post = spawn(unreal.StaticMeshActor, s["x"], s["y"], 60,
                     f"SettlementHearthPost at {s['x']},{s['y']}")
        post.static_mesh_component.set_static_mesh(cube)
        post.set_actor_scale3d(unreal.Vector(0.4, 0.4, 1.2))
    elif s["kind"] == "granary":
        g = spawn(unreal.StaticMeshActor, s["x"], s["y"], 150,
                  f"SettlementGranary stage {s['stage']} by {builders} at {s['x']},{s['y']}")
        g.static_mesh_component.set_static_mesh(cube)
        g.set_actor_scale3d(unreal.Vector(2.2, 2.2, 3.0))
    elif s["kind"] == "wall":
        wl = spawn(unreal.StaticMeshActor, s["x"], s["y"], 120,
                   f"SettlementWall by {builders} at {s['x']},{s['y']}")
        wl.static_mesh_component.set_static_mesh(cube)
        wl.set_actor_scale3d(unreal.Vector(2.8, 0.4, 2.4))
    if s["integrity"] < 40:
        r = spawn(unreal.TextRenderActor, s["x"], s["y"], 320,
                  f"SettlementRuinLabel at {s['x']},{s['y']}")
        r.text_render.set_text(f"ruined {s['kind']}\nintegrity {s['integrity']}")
        r.text_render.set_world_size(36.0)

for a in world["agents"]:
    ag = spawn(unreal.StaticMeshActor, a["x"], a["y"], 90,
               f"SettlementAgent {a['sigil']} energy {a['energy']}")
    ag.static_mesh_component.set_static_mesh(sphere)
    ag.set_actor_scale3d(unreal.Vector(0.7, 0.7, 1.6))

cam = spawn(unreal.CineCameraActor, -4, -4, 2600, "SettlementCamera")
cam.set_actor_rotation(unreal.Rotator(-32, 45, 0), False)

sign = spawn(unreal.TextRenderActor, 16, -2, 500, "SettlementSign")
sign.set_actor_rotation(unreal.Rotator(0, 0, 0), False)
sign.text_render.set_text(
    f"SETTLEMENT seed {world['seed']} tick {world['tick']}\n"
    f"{len(world['agents'])} citizens, {len(world['structures'])} structures\n"
    f"world hash {world['hash'][:16]}...\n"
    "Every label names who built it. Replay proves it.")
sign.text_render.set_world_size(60.0)

unreal.log(f"Settlement view built: {len(world['agents'])} agents, "
           f"{len(world['structures'])} structures, hash {world['hash'][:16]}")
