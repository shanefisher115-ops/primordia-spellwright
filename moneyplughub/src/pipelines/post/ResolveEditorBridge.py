"""
ResolveEditorBridge — DaVinci Resolve post-processing for PrimordiaOS realm renders.

Requires DaVinci Resolve Studio running with external scripting enabled
(Preferences > System > General > External scripting using: Local).

Usage:
    python ResolveEditorBridge.py --frames-dir ./out/<id>/frames --out-dir ./out/<id>/delivery \
        --project Realm_<id> [--look aaa-teal-orange] [--lut path.cube] [--drx grade.drx] \
        [--fps 60] [--width 3840] [--height 2160] [--codec prores-hq|h265|h264] [--timeout 7200]

Steps: connect -> new project at 4K/60 -> import frame sequence -> timeline from clips ->
grade (optional DRX node tree, primary CDL on node 1, optional LUT on the last node) ->
add render job -> render -> poll until complete.

The last stdout line is `PRIMORDIA_RESULT {json}` for the orchestrator.
"""

import argparse
import importlib
import json
import os
import re
import sys
import time
import traceback

RESULT_PREFIX = "PRIMORDIA_RESULT "
FRAME_RE = re.compile(r"^(?P<prefix>.*?)(?P<num>\d+)\.(?P<ext>exr|png|tif|tiff|dpx|jpg|jpeg)$", re.IGNORECASE)

# Primary grades expressed as ASC CDL (slope, offset, power per RGB + saturation).
LOOKS = {
    "aaa-teal-orange": {"slope": (1.06, 1.0, 0.94), "offset": (0.0, -0.004, -0.012), "power": (0.96, 1.0, 1.06), "sat": 1.12},
    "aaa-noir": {"slope": (1.12, 1.12, 1.12), "offset": (-0.02, -0.02, -0.02), "power": (1.18, 1.18, 1.18), "sat": 0.0},
    "aaa-natural": {"slope": (1.02, 1.02, 1.0), "offset": (0.0, 0.0, 0.0), "power": (1.0, 1.0, 1.0), "sat": 1.04},
    "aaa-bleach-bypass": {"slope": (1.1, 1.1, 1.1), "offset": (-0.01, -0.01, -0.01), "power": (1.12, 1.12, 1.12), "sat": 0.55},
    "aaa-ember": {"slope": (1.1, 1.0, 0.86), "offset": (0.01, 0.0, -0.01), "power": (0.94, 1.0, 1.08), "sat": 1.18},
}

CODECS = {
    # key: (format extension, preferred codec ids in order, file extension)
    "prores-hq": ("mov", ("ProRes422HQ", "ProRes 422 HQ"), "mov"),
    "h265": ("mp4", ("H265", "H265_NVIDIA", "H265_AMD", "H265_INTEL"), "mp4"),
    "h264": ("mp4", ("H264", "H264_NVIDIA", "H264_AMD", "H264_INTEL"), "mp4"),
}


class BridgeError(Exception):
    pass


def log(message):
    sys.stderr.write("[resolve] %s\n" % message)
    sys.stderr.flush()


# --------------------------------------------------------------------------- #
# Connection                                                                  #
# --------------------------------------------------------------------------- #

def _default_paths():
    if sys.platform.startswith("win"):
        program_data = os.environ.get("PROGRAMDATA", r"C:\ProgramData")
        program_files = os.environ.get("PROGRAMFILES", r"C:\Program Files")
        api = os.path.join(program_data, "Blackmagic Design", "DaVinci Resolve", "Support", "Developer", "Scripting")
        lib = os.path.join(program_files, "Blackmagic Design", "DaVinci Resolve", "fusionscript.dll")
    elif sys.platform == "darwin":
        api = "/Library/Application Support/Blackmagic Design/DaVinci Resolve/Developer/Scripting"
        lib = "/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/Libraries/Fusion/fusionscript.so"
    else:
        api = "/opt/resolve/Developer/Scripting"
        if not os.path.isdir(api):
            api = "/home/resolve/Developer/Scripting"
        lib = "/opt/resolve/libs/Fusion/fusionscript.so"
    return api, lib


def load_resolve_module():
    api_default, lib_default = _default_paths()
    api = os.environ.get("RESOLVE_SCRIPT_API", api_default)
    os.environ.setdefault("RESOLVE_SCRIPT_API", api)
    os.environ.setdefault("RESOLVE_SCRIPT_LIB", lib_default)
    modules = os.path.join(api, "Modules")
    if modules not in sys.path:
        sys.path.append(modules)
    try:
        return importlib.import_module("DaVinciResolveScript")
    except ImportError as exc:
        raise BridgeError(
            "cannot import DaVinciResolveScript (looked in %s; RESOLVE_SCRIPT_LIB=%s): %s"
            % (modules, os.environ["RESOLVE_SCRIPT_LIB"], exc)
        )


def connect(timeout_s=30):
    dvr = load_resolve_module()
    deadline = time.time() + timeout_s
    while True:
        resolve = dvr.scriptapp("Resolve")
        if resolve is not None:
            return resolve
        if time.time() > deadline:
            raise BridgeError(
                "Resolve is not reachable. Start DaVinci Resolve Studio and enable "
                "Preferences > System > General > External scripting using: Local."
            )
        time.sleep(2)


# --------------------------------------------------------------------------- #
# Project + media                                                             #
# --------------------------------------------------------------------------- #

def create_project(resolve, base_name, width, height, fps, color_managed):
    pm = resolve.GetProjectManager()
    if pm is None:
        raise BridgeError("GetProjectManager returned None")
    name = base_name
    project = pm.CreateProject(name)
    suffix = 1
    while project is None and suffix < 100:
        name = "%s_%02d" % (base_name, suffix)
        project = pm.CreateProject(name)
        suffix += 1
    if project is None:
        raise BridgeError("could not create project %s" % base_name)

    # Frame rate and resolution must be set before any media or timeline exists.
    required = {
        "timelineResolutionWidth": str(width),
        "timelineResolutionHeight": str(height),
        "timelineFrameRate": str(fps),
        "timelinePlaybackFrameRate": str(fps),
    }
    for key, value in required.items():
        if not project.SetSetting(key, value):
            raise BridgeError("project.SetSetting(%s, %s) failed" % (key, value))

    applied_color = {}
    if color_managed:
        optional = {
            "colorScienceMode": "davinciYRGBColorManagedv2",
            "colorSpaceInput": "Linear",
            "colorSpaceTimeline": "DaVinci WG/Intermediate",
            "colorSpaceOutput": "Rec.709 Gamma 2.4",
        }
        for key, value in optional.items():
            ok = bool(project.SetSetting(key, value))
            applied_color[key] = value if ok else None
            if not ok:
                log("warning: SetSetting(%s, %s) rejected by this Resolve version" % (key, value))
    return pm, project, name, applied_color


def find_sequence(frames_dir):
    if not os.path.isdir(frames_dir):
        raise BridgeError("frames dir not found: %s" % frames_dir)
    groups = {}
    for entry in os.listdir(frames_dir):
        match = FRAME_RE.match(entry)
        if not match:
            continue
        key = (match.group("prefix"), len(match.group("num")), match.group("ext"))
        groups.setdefault(key, []).append(int(match.group("num")))
    if not groups:
        raise BridgeError("no image sequence (exr/png/tif/dpx/jpg) found in %s" % frames_dir)
    (prefix, pad, ext), numbers = max(groups.items(), key=lambda item: len(item[1]))
    numbers.sort()
    expected = numbers[-1] - numbers[0] + 1
    if expected != len(numbers):
        log("warning: sequence has %d gaps" % (expected - len(numbers)))
    pattern = "%s%%0%dd.%s" % (prefix, pad, ext)
    return {
        "pattern": os.path.join(os.path.abspath(frames_dir), pattern),
        "start": numbers[0],
        "end": numbers[-1],
        "count": len(numbers),
        "ext": ext.lower(),
    }


def import_sequence(resolve, project, sequence):
    media_pool = project.GetMediaPool()
    clips = media_pool.ImportMedia([
        {"FilePath": sequence["pattern"], "StartIndex": sequence["start"], "EndIndex": sequence["end"]}
    ])
    if not clips:
        # Older builds: importing the folder lets Resolve auto-detect the sequence.
        log("dict import returned nothing; falling back to folder import")
        clips = resolve.GetMediaStorage().AddItemListToMediaPool(os.path.dirname(sequence["pattern"]))
    if not clips:
        raise BridgeError("Resolve imported no clips from %s" % sequence["pattern"])
    return media_pool, list(clips)


def build_timeline(project, media_pool, clips, name):
    timeline = media_pool.CreateTimelineFromClips(name, clips)
    if timeline is None:
        raise BridgeError("CreateTimelineFromClips failed")
    if not project.SetCurrentTimeline(timeline):
        raise BridgeError("SetCurrentTimeline failed")
    return timeline


# --------------------------------------------------------------------------- #
# Grading                                                                     #
# --------------------------------------------------------------------------- #

def _triplet(values):
    return " ".join("%.4f" % v for v in values)


def node_count(item):
    graph = item.GetNodeGraph() if hasattr(item, "GetNodeGraph") else None
    if graph is not None and hasattr(graph, "GetNumNodes"):
        return int(graph.GetNumNodes() or 1), graph
    if hasattr(item, "GetNumNodes"):
        return int(item.GetNumNodes() or 1), None
    return 1, None


def grade_timeline(timeline, look_name, lut_path, drx_path):
    look = LOOKS[look_name]
    items = timeline.GetItemListInTrack("video", 1) or []
    if not items:
        raise BridgeError("timeline has no video items to grade")

    report = {"look": look_name, "items": len(items), "drx": None, "cdl": 0, "lut": 0}

    if drx_path:
        drx_path = os.path.abspath(drx_path)
        if not os.path.isfile(drx_path):
            raise BridgeError("DRX not found: %s" % drx_path)
        ok = False
        try:
            ok = bool(timeline.ApplyGradeFromDRX(drx_path, 0, items))
        except TypeError:
            ok = bool(timeline.ApplyGradeFromDRX(drx_path, 0, *items))
        if not ok:
            raise BridgeError("ApplyGradeFromDRX failed for %s" % drx_path)
        report["drx"] = drx_path

    cdl = {
        "NodeIndex": "1",
        "Slope": _triplet(look["slope"]),
        "Offset": _triplet(look["offset"]),
        "Power": _triplet(look["power"]),
        "Saturation": "%.4f" % look["sat"],
    }
    for item in items:
        if not item.SetCDL(cdl):
            raise BridgeError("SetCDL failed on %s" % item.GetName())
        report["cdl"] += 1
        if lut_path:
            count, graph = node_count(item)
            target = graph if graph is not None and hasattr(graph, "SetLUT") else item
            if not target.SetLUT(count, os.path.abspath(lut_path)):
                raise BridgeError("SetLUT(node %d, %s) failed — LUT must be readable by Resolve" % (count, lut_path))
            report["lut"] += 1
    return report


# --------------------------------------------------------------------------- #
# Delivery                                                                    #
# --------------------------------------------------------------------------- #

def configure_render(project, out_dir, custom_name, width, height, fps, codec_key):
    fmt, preferred, file_ext = CODECS[codec_key]
    available = project.GetRenderCodecs(fmt) or {}
    codec = None
    for candidate in preferred:
        if candidate in available.values():
            codec = candidate
            break
    if codec is None:
        for description, value in available.items():
            if preferred[0].lower().replace(" ", "") in (description + value).lower().replace(" ", ""):
                codec = value
                break
    if codec is None:
        raise BridgeError("codec %s unavailable for %s; Resolve offers: %s" % (codec_key, fmt, sorted(available.values())))

    if hasattr(project, "SetCurrentRenderMode"):
        project.SetCurrentRenderMode(1)  # single clip
    if not project.SetCurrentRenderFormatAndCodec(fmt, codec):
        raise BridgeError("SetCurrentRenderFormatAndCodec(%s, %s) failed" % (fmt, codec))

    os.makedirs(out_dir, exist_ok=True)
    settings = {
        "SelectAllFrames": True,
        "TargetDir": os.path.abspath(out_dir),
        "CustomName": custom_name,
        "FormatWidth": int(width),
        "FormatHeight": int(height),
        "FrameRate": float(fps),
        "ExportVideo": True,
        "ExportAudio": False,
    }
    if not project.SetRenderSettings(settings):
        raise BridgeError("SetRenderSettings rejected %s" % settings)
    return {"format": fmt, "codec": codec, "path": os.path.join(os.path.abspath(out_dir), "%s.%s" % (custom_name, file_ext))}


def render(project, timeout_s):
    project.DeleteAllRenderJobs()
    job_id = project.AddRenderJob()
    if not job_id:
        raise BridgeError("AddRenderJob failed")
    if not project.StartRendering([job_id]):
        if not project.StartRendering(job_id):
            raise BridgeError("StartRendering failed")
    started = time.time()
    last_pct = -1
    while project.IsRenderingInProgress():
        status = project.GetRenderJobStatus(job_id) or {}
        pct = int(status.get("CompletionPercentage", 0))
        if pct != last_pct:
            log("render %s %d%%" % (job_id, pct))
            last_pct = pct
        if time.time() - started > timeout_s:
            project.StopRendering()
            raise BridgeError("render exceeded %ds and was stopped" % timeout_s)
        time.sleep(2)
    status = project.GetRenderJobStatus(job_id) or {}
    if status.get("JobStatus") != "Complete":
        raise BridgeError("render ended with status %s: %s" % (status.get("JobStatus"), status.get("Error", "")))
    return job_id, status, round(time.time() - started, 2)


# --------------------------------------------------------------------------- #
# Entry                                                                       #
# --------------------------------------------------------------------------- #

def parse_args(argv):
    parser = argparse.ArgumentParser(prog="ResolveEditorBridge")
    parser.add_argument("--frames-dir", required=True)
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--timeline", default=None)
    parser.add_argument("--look", default="aaa-teal-orange", choices=sorted(LOOKS))
    parser.add_argument("--lut", default=None)
    parser.add_argument("--drx", default=None)
    parser.add_argument("--fps", type=int, default=60)
    parser.add_argument("--width", type=int, default=3840)
    parser.add_argument("--height", type=int, default=2160)
    parser.add_argument("--codec", default="prores-hq", choices=sorted(CODECS))
    parser.add_argument("--no-color-management", action="store_true")
    parser.add_argument("--timeout", type=int, default=7200, help="render timeout in seconds")
    return parser.parse_args(argv)


def emit(result):
    sys.stdout.write("\n" + RESULT_PREFIX + json.dumps(result, sort_keys=True) + "\n")
    sys.stdout.flush()


def main(argv=None):
    started = time.time()
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        if args.lut and not os.path.isfile(args.lut):
            raise BridgeError("LUT not found: %s" % args.lut)
        sequence = find_sequence(args.frames_dir)
        log("sequence %s [%d-%d] %d frames" % (sequence["pattern"], sequence["start"], sequence["end"], sequence["count"]))

        resolve = connect()
        pm, project, project_name, color = create_project(
            resolve, args.project, args.width, args.height, args.fps, not args.no_color_management
        )
        media_pool, clips = import_sequence(resolve, project, sequence)
        timeline_name = args.timeline or "%s_Master" % project_name
        timeline = build_timeline(project, media_pool, clips, timeline_name)
        grade = grade_timeline(timeline, args.look, args.lut, args.drx)
        delivery = configure_render(project, args.out_dir, timeline_name, args.width, args.height, args.fps, args.codec)
        pm.SaveProject()
        job_id, status, render_seconds = render(project, args.timeout)
        pm.SaveProject()

        if not os.path.isfile(delivery["path"]):
            raise BridgeError("render reported complete but %s is missing" % delivery["path"])

        emit({
            "ok": True,
            "project": project_name,
            "timeline": timeline_name,
            "frames": sequence,
            "colorManagement": color,
            "grade": grade,
            "delivery": dict(delivery, jobId=job_id, status=status.get("JobStatus"), bytes=os.path.getsize(delivery["path"])),
            "renderSeconds": render_seconds,
            "seconds": round(time.time() - started, 2),
        })
        return 0
    except Exception as exc:  # noqa: BLE001 - every failure is reported to the orchestrator
        traceback.print_exc()
        emit({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc), "seconds": round(time.time() - started, 2)})
        return 1


if __name__ == "__main__":
    sys.exit(main())
