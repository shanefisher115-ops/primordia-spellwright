# Living Tick proof level builder — run inside the Unreal Editor Python console:
#   py "C:/Users/Shane/Documents/dev/primordia-spellwright-standalone/realm-bridge/unreal/PrimordiaOSRealmBridge/Scripts/build_living_tick_proof_level.py"
#
# Builds (or rebuilds) the visible proof scene in the CURRENT level:
#   PrimordiaSun     DirectionalLight, dim storm-afternoon start
#   PrimordiaFog     ExponentialHeightFog
#   PrimordiaLantern PointLight at intensity 0 (dark until the cast)
#   PrimordiaDragon  creature proxy with a PrimordiaEmbers light component
#                    hidden until the wake mutation commits
#   proof camera + instruction sign
# Then: Play in Editor, cast illuminate (console or PowerShell), watch the
# lantern light, the sun settle, and the dragon's embers ignite. Cast wake
# first on a fresh world and watch Jules refuse.
import unreal

TAG_SUN = unreal.Name("PrimordiaSun")
TAG_FOG = unreal.Name("PrimordiaFog")
TAG_LANTERN = unreal.Name("PrimordiaLantern")
TAG_DRAGON = unreal.Name("PrimordiaDragon")
TAG_EMBERS = unreal.Name("PrimordiaEmbers")

sub = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)


def clear_tagged():
    for actor in sub.get_all_level_actors():
        tags = set(actor.tags)
        if tags & {TAG_SUN, TAG_FOG, TAG_LANTERN, TAG_DRAGON}:
            sub.destroy_actor(actor)


def spawn(cls, location, label, tags):
    actor = sub.spawn_actor_from_class(cls, location, unreal.Rotator(0, 0, 0))
    actor.set_actor_label(label)
    actor.tags = list(tags)
    return actor


clear_tagged()

# Ground so the scene reads at a glance.
ground = spawn(unreal.StaticMeshActor, unreal.Vector(0, 0, -50), "ProofGround", [])
cube = unreal.load_asset("/Engine/BasicShapes/Cube")
ground.static_mesh_component.set_static_mesh(cube)
ground.set_actor_scale3d(unreal.Vector(40, 40, 1))

# Sun: starts at the storm-afternoon value the tick settles from.
sun = spawn(unreal.DirectionalLight, unreal.Vector(0, 0, 800), "PrimordiaSun", [TAG_SUN])
sun.set_actor_rotation(unreal.Rotator(-38, -35, 0), False)
sun.light_component.set_intensity(0.7)

# Fog: storm density is driven by world.set_storm.
fog = spawn(unreal.ExponentialHeightFog, unreal.Vector(0, 0, 0), "PrimordiaFog", [TAG_FOG])
fog.component.set_fog_density(0.012)

# Lantern: dark until world.light_lantern commits.
lantern = spawn(unreal.PointLight, unreal.Vector(-250, -150, 160), "PrimordiaLantern", [TAG_LANTERN])
lantern.light_component.set_intensity(0.0)
lantern.light_component.set_light_color(unreal.Color(255, 190, 110, 255))
lantern.light_component.set_attenuation_radius(1200.0)
post = spawn(unreal.StaticMeshActor, unreal.Vector(-250, -150, 60), "LanternPost", [])
post.static_mesh_component.set_static_mesh(cube)
post.set_actor_scale3d(unreal.Vector(0.18, 0.18, 1.4))

# Dragon proxy: a scaled cube stands in until a creature asset is assigned.
# The embers light is hidden; the wake mutation makes it visible.
dragon = spawn(unreal.StaticMeshActor, unreal.Vector(300, 200, 110), "PrimordiaDragon", [TAG_DRAGON])
dragon.static_mesh_component.set_static_mesh(cube)
dragon.set_actor_scale3d(unreal.Vector(3.2, 1.4, 1.6))
embers = dragon.add_component_by_class(
    unreal.PointLightComponent, False, unreal.Transform(unreal.Vector(0, 0, 60)), False)
embers.component_tags = [TAG_EMBERS]
embers.set_intensity(1400.0)
embers.set_light_color(unreal.Color(255, 110, 40, 255))
embers.set_attenuation_radius(900.0)
embers.set_visibility(False, True)

# Camera framing the whole proof.
cam = spawn(unreal.CineCameraActor, unreal.Vector(-700, -700, 420), "ProofCamera", [])
cam.set_actor_rotation(unreal.Rotator(-18, 45, 0), False)

# Instruction sign.
sign = spawn(unreal.TextRenderActor, unreal.Vector(-100, -420, 260), "ProofSign", [])
sign.set_actor_rotation(unreal.Rotator(0, 45, 0), False)
sign.text_render.set_text(
    "LIVING TICK PROOF\n"
    "1. Play in Editor\n"
    "2. Cast: illuminate  -> lantern, sun, dragon wake\n"
    "3. Fresh world: cast wake first -> Jules refuses\n"
    "4. Cast: chronicle -> replay proves the world")
sign.text_render.set_world_size(42.0)

unreal.log("LivingTick proof level built: sun, fog, lantern (dark), dragon (asleep, embers hidden).")
unreal.log("Next: Play in Editor, then cast illuminate from the console or PowerShell.")
