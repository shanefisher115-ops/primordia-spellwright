"""Editor script: renders frames of a Level Sequence through a camera by scrubbing it in the editor, then quits.

Run inside the full editor (UnrealEditor.exe -ExecCmds="py render_sequence.py"); ue_sequence.ps1 does this.
Environment: PRIM_MAP, PRIM_SEQUENCE (asset path), PRIM_CAMERA (actor label), PRIM_OUT_DIR, PRIM_FRAMES
("start:end:step" in sequence display frames), PRIM_SHOT_DELAY (seconds after load, default 75), PRIM_SETTLE
(seconds between scrubbing and capturing, default 1.5, so the sky light and Lumen catch up), PRIM_SIZE
(default 1280x720). Frames land as frame_0000.png, frame_0001.png, ... and done.txt marks the end.

It shares render_shot.py's fixes: shaders compile before capturing, the viewport moves to the camera, and the
tick callback guards against re-entry.
"""
import os

import unreal

MAP = os.environ["PRIM_MAP"]
SEQUENCE = os.environ["PRIM_SEQUENCE"]
CAMERA = os.environ.get("PRIM_CAMERA", "HeroCamera")
OUT_DIR = os.environ["PRIM_OUT_DIR"]
START, END, STEP = (int(v) for v in os.environ["PRIM_FRAMES"].split(":"))
DELAY = float(os.environ.get("PRIM_SHOT_DELAY", "75"))
SETTLE = float(os.environ.get("PRIM_SETTLE", "1.5"))
W, H = (int(v) for v in os.environ.get("PRIM_SIZE", "1280x720").split("x"))

actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).load_level(MAP)

names = set()
for actor in actors.get_all_level_actors():
    for comp in actor.get_components_by_class(unreal.PrimitiveComponent):
        for i in range(comp.get_num_materials()):
            mat = comp.get_material(i)
            if mat:
                names.add(mat.get_base_material().get_name())
for name in sorted(names):
    unreal.SystemLibrary.execute_console_command(None, f"RecompileShaders material {name}")
unreal.log(f"RenderSequence: compiled {len(names)} materials")

cam = next((a for a in actors.get_all_level_actors() if a.get_actor_label() == CAMERA), None)
if cam is None:
    raise RuntimeError(f"no actor labelled {CAMERA} in {MAP}")
unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).set_level_viewport_camera_info(
    cam.get_actor_location(), cam.get_actor_rotation())
sequence = unreal.load_asset(SEQUENCE)
if sequence is None:
    raise RuntimeError(f"no sequence at {SEQUENCE}")
unreal.LevelSequenceEditorBlueprintLibrary.open_level_sequence(sequence)

os.makedirs(OUT_DIR, exist_ok=True)
frames = list(range(START, END + 1, STEP))
state = {"t": 0.0, "i": -1, "phase": "warmup", "since": 0.0, "busy": False, "handle": None, "path": None}


def next_frame():
    state["i"] += 1
    if state["i"] >= len(frames):
        with open(os.path.join(OUT_DIR, "done.txt"), "w", encoding="utf-8") as f:
            f.write(f"{len(frames)} frames\n")
        unreal.log(f"RenderSequence: wrote {len(frames)} frames to {OUT_DIR}")
        state["phase"] = "quit"
        return
    unreal.LevelSequenceEditorBlueprintLibrary.set_current_time(frames[state["i"]])
    state["phase"], state["since"] = "settle", state["t"]


def tick(dt):
    if state["busy"]:
        return
    state["busy"] = True
    try:
        state["t"] += dt
        phase = state["phase"]
        if phase == "warmup" and state["t"] > DELAY:
            next_frame()
        elif phase == "settle" and state["t"] - state["since"] > SETTLE:
            state["path"] = os.path.join(OUT_DIR, f"frame_{state['i']:04d}.png")
            unreal.AutomationLibrary.take_high_res_screenshot(W, H, state["path"], camera=cam)
            state["phase"], state["since"] = "capture", state["t"]
        elif phase == "capture" and (os.path.exists(state["path"]) or state["t"] - state["since"] > 20.0):
            if not os.path.exists(state["path"]):
                unreal.log_warning(f"RenderSequence: no file for frame {frames[state['i']]}")
            next_frame()
        elif phase == "quit":
            unreal.unregister_slate_post_tick_callback(state["handle"])
            unreal.SystemLibrary.quit_editor()
    finally:
        state["busy"] = False


state["handle"] = unreal.register_slate_post_tick_callback(tick)
