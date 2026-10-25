"""
PrimordiaUdpListener — Unreal Editor side of the MoneyPlugHub "primordia.ue/1" UDP protocol.

Counterpart of moneyplughub/src/pipelines/movie/MoviePipelineDispatcher.ts. Run it inside the
Unreal Editor (Python Editor Script Plugin) and the dispatcher can import FBX characters, inject a
RealmParser SpatialManifest into a map, build a LevelSequence and render it with Movie Render Queue.

Wire protocol (UTF-8 JSON, one object per datagram):

  client -> UE   { p, t: "chunk", id, seq, total, data, sig? }
      `data` is a base64 slice of the JSON envelope { id, command, args, idempotencyKey, sentAt }.
      Chunks are reassembled by `id` in any order. Ids already seen are dropped as duplicates.

  UE -> client   { p, t: "ack", id, ok, result? | error?, sig? }
      Exactly one ack per command id, sent to the source address of the datagrams.

  UE -> client   { p, t: "event", event, jobId, data, sig? }
      "render.progress" | "render.complete" | "render.failed" for jobs from mrq.queue_render.

When UE_SECRET is set, `sig` is HMAC-SHA256 (hex) over the canonical JSON of the datagram without
`sig` (keys sorted, JavaScript number formatting), and unsigned or mis-signed datagrams are dropped.

Units: centimetres, Z-up, rotators in degrees (pitch, yaw, roll) — the same as Unreal.

Environment:
  UE_PORT     UDP port to bind (default 7790, matching master-orchestrator.ts)
  UE_BIND     address to bind (default 127.0.0.1; use 0.0.0.0 to accept LAN dispatchers)
  UE_SECRET   shared HMAC secret; must match the dispatcher's UE_SECRET

Launch inside the editor:  py "<path>/PrimordiaUdpListener.py"     (Output Log, Python mode)
                     or:   UnrealEditor.exe Project.uproject -ExecCmds="py <path>/PrimordiaUdpListener.py"
                           (not -ExecutePythonScript: UE 5.4 quits the editor when that script returns)
Stop it again with:        py "<path>/PrimordiaUdpListener.py" --stop

Outside Unreal (`python PrimordiaUdpListener.py`) it runs a blocking loop that answers only
system.ping; every other command is acked with an error. That is enough to test the transport.
"""

import base64
import binascii
import hashlib
import hmac
import json
import math
import os
import re
import socket
import sys
import time
import traceback
import uuid
from decimal import Decimal

try:
    import unreal  # type: ignore
except ImportError:  # standalone transport test
    unreal = None

PROTOCOL = "primordia.ue/1"
DEFAULT_PORT = 7790
MAX_RECV_BYTES = 65535
MAX_SEND_BYTES = 65000
MAX_CHUNKS = 16384
MAX_ENVELOPE_BYTES = 64 * 1024 * 1024
MAX_DATAGRAMS_PER_TICK = 512
PARTIAL_TTL_S = 30.0
SEEN_TTL_S = 900.0
IDEMPOTENCY_TTL_S = 6 * 3600.0
MAX_IDEMPOTENCY_ENTRIES = 1024
PROGRESS_INTERVAL_S = 1.0

TAG_REALM = "primordia.realm"
TAG_ID_PREFIX = "primordia.id:"
TAG_ENTITY_PREFIX = "primordia.entity:"
FBX_DIGEST_TAG = "primordia.fbxSha256"
FBX_IMPORT_REVISION = "2"  # bump when the import options change, so unchanged FBXs re-import once
OUTLINER_FOLDER = "Primordia"

# Placeholder meshes for RealmParser asset paths that do not exist in the project yet.
FALLBACK_MESHES = {
    "tree": "/Engine/BasicShapes/Cylinder",
    "rock": "/Engine/BasicShapes/Sphere",
    "structure": "/Engine/BasicShapes/Cube",
    "crystal": "/Engine/BasicShapes/Cone",
    "foliage": "/Engine/BasicShapes/Cone",
    "emitter": "/Engine/BasicShapes/Sphere",
}
PLANE_MESH = "/Engine/BasicShapes/Plane"  # 100 x 100 cm at scale 1

_ACTIVE_ATTR = "_primordia_udp_listener"


class CommandError(Exception):
    """A failure reported to the dispatcher as ok:false; the message is sent verbatim."""


# ---------------------------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------------------------


def log(msg):
    line = "[primordia.ue] %s" % msg
    if unreal:
        unreal.log(line)
    else:
        print(line, flush=True)


def log_warning(msg):
    line = "[primordia.ue] %s" % msg
    if unreal:
        unreal.log_warning(line)
    else:
        print(line, file=sys.stderr, flush=True)


def log_error(msg):
    line = "[primordia.ue] %s" % msg
    if unreal:
        unreal.log_error(line)
    else:
        print(line, file=sys.stderr, flush=True)


# ---------------------------------------------------------------------------------------------
# Canonical JSON — byte-identical to canonicalJson() in engine/MoneyPlugHubEngine.ts
# ---------------------------------------------------------------------------------------------

_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def _js_string(s):
    out = json.dumps(s, ensure_ascii=False)
    # A Python str only holds surrogates when they are unpaired; JSON.stringify escapes those.
    return _LONE_SURROGATE.sub(lambda m: "\\u%04x" % ord(m.group(0)), out)


def _js_number(x):
    """Number.prototype.toString / JSON.stringify formatting for a finite double."""
    if isinstance(x, int) and not isinstance(x, bool):
        if abs(x) <= 2 ** 53:
            return str(x)
        x = float(x)
    if not math.isfinite(x):
        raise ValueError("canonical_json: non-finite number %r" % x)
    if x == 0:
        return "0"  # JSON.stringify(-0) === "0"
    sign = "-" if x < 0 else ""
    # repr() is the shortest round-tripping decimal, the same digits ECMAScript picks.
    _, digits_t, exp = Decimal(repr(abs(x))).as_tuple()
    digits = "".join(str(d) for d in digits_t).rstrip("0") or "0"
    exp += len(digits_t) - len(digits)
    k = len(digits)
    n = exp + k
    if k <= n <= 21:
        body = digits + "0" * (n - k)
    elif 0 < n <= 21:
        body = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        body = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        mant = digits if k == 1 else digits[0] + "." + digits[1:]
        body = "%se%s%d" % (mant, "+" if e >= 0 else "-", abs(e))
    return sign + body


def canonical_json(value):
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return _js_string(value)
    if isinstance(value, (int, float)):
        return _js_number(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonical_json(v) for v in value) + "]"
    if isinstance(value, dict):
        # JS sorts keys by UTF-16 code units; big-endian UTF-16 bytes compare the same way.
        keys = sorted((str(k) for k in value.keys()), key=lambda k: k.encode("utf-16-be", "surrogatepass"))
        return "{" + ",".join(_js_string(k) + ":" + canonical_json(value[k]) for k in keys) + "}"
    raise TypeError("canonical_json: cannot encode %s" % type(value).__name__)


# ---------------------------------------------------------------------------------------------
# Transport
# ---------------------------------------------------------------------------------------------


class _Partial(object):
    __slots__ = ("total", "parts", "size", "addr", "first_at")

    def __init__(self, total, addr):
        self.total = total
        self.parts = {}
        self.size = 0
        self.addr = addr
        self.first_at = time.time()


class _RenderJob(object):
    def __init__(self, job_id, request, addr):
        self.job_id = job_id
        self.request = request
        self.addr = addr
        self.state = "queued"  # queued | rendering | complete | failed
        self.queued_at = time.time()
        self.started_at = None
        self.expected_frames = None
        self.output_files = []
        self.errors = []
        self.terminal = None  # (event, data) once finished, replayed on idempotent re-queue
        self.last_progress_at = 0.0
        self.last_percent = -1.0
        self.executor = None


class PrimordiaUdpListener(object):
    def __init__(self, port=DEFAULT_PORT, bind_host="127.0.0.1", secret=""):
        self.port = int(port)
        self.bind_host = bind_host
        self.secret = secret.encode("utf-8") if secret else None
        self.sock = None
        self.tick_handle = None
        self.partials = {}
        self.seen_ids = {}
        self.idempotent = {}  # (command, key) -> (time, result)
        self.jobs = {}
        self.render_queue = []
        self.active_job = None
        self.handlers = {
            "system.ping": self.cmd_ping,
            "realm.import_assets": self.cmd_import_assets,
            "realm.inject_manifest": self.cmd_inject_manifest,
            "cinematic.build_sequence": self.cmd_build_sequence,
            "mrq.queue_render": self.cmd_queue_render,
        }

    # ---------------- lifecycle ----------------

    def start(self):
        family = socket.AF_INET6 if ":" in self.bind_host else socket.AF_INET
        sock = socket.socket(family, socket.SOCK_DGRAM)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 * 1024 * 1024)
        except OSError:
            pass
        if hasattr(socket, "SIO_UDP_CONNRESET"):
            # Windows reports ICMP port-unreachable from an earlier sendto as a recv error; ignore it.
            try:
                sock.ioctl(socket.SIO_UDP_CONNRESET, False)
            except (OSError, ValueError):
                pass
        sock.bind((self.bind_host, self.port))
        sock.setblocking(False)
        self.sock = sock
        if unreal:
            self.tick_handle = unreal.register_slate_post_tick_callback(self._on_tick)
            _warn_photoreal_settings()
        log("listening on %s:%d (%s, signing %s)"
            % (self.bind_host, sock.getsockname()[1], PROTOCOL, "on" if self.secret else "off"))

    def stop(self):
        if self.tick_handle is not None and unreal:
            unreal.unregister_slate_post_tick_callback(self.tick_handle)
        self.tick_handle = None
        if self.sock:
            self.sock.close()
        self.sock = None
        log("stopped")

    def run_forever(self):
        """Blocking loop for use outside the editor."""
        import select

        while self.sock:
            try:
                select.select([self.sock], [], [], 0.25)
                self.poll()
            except (OSError, ValueError, AttributeError):
                if self.sock:  # only a socket closed by stop() ends the loop quietly
                    raise

    def _on_tick(self, _delta_seconds):
        try:
            self.poll()
        except Exception:  # a raising tick callback would spam the log every frame
            log_error("tick failed:\n%s" % traceback.format_exc())

    def poll(self):
        if not self.sock:
            return
        for _ in range(MAX_DATAGRAMS_PER_TICK):
            try:
                raw, addr = self.sock.recvfrom(MAX_RECV_BYTES)
            except (BlockingIOError, InterruptedError):
                break
            except ConnectionResetError:
                continue
            except OSError as e:
                if getattr(e, "winerror", None) in (10035, 10054):
                    if e.winerror == 10035:
                        break
                    continue
                raise
            self._on_datagram(raw, addr)
        self._expire()
        self._pump_renders()

    # ---------------- datagrams ----------------

    def _on_datagram(self, raw, addr):
        try:
            msg = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            log_warning("dropped non-JSON datagram from %s:%s" % addr[:2])
            return
        if not isinstance(msg, dict) or msg.get("p") != PROTOCOL:
            return
        if not self._verify(msg):
            log_warning("dropped datagram with bad signature from %s:%s" % addr[:2])
            return
        if msg.get("t") != "chunk":
            return

        cid, seq, total, data = msg.get("id"), msg.get("seq"), msg.get("total"), msg.get("data")
        if not (isinstance(cid, str) and 0 < len(cid) <= 128 and _is_int(seq) and _is_int(total)
                and 0 < total <= MAX_CHUNKS and 0 <= seq < total and isinstance(data, str)):
            log_warning("dropped malformed chunk from %s:%s" % addr[:2])
            return
        if cid in self.seen_ids:
            return  # duplicate of a command that was already acked

        partial = self.partials.get(cid)
        if partial is None:
            partial = self.partials[cid] = _Partial(total, addr)
        if partial.total != total or seq in partial.parts:
            return
        try:
            piece = base64.b64decode(data, validate=True)
        except (binascii.Error, ValueError):
            log_warning("dropped chunk %s/%d with invalid base64" % (cid, seq))
            return
        partial.parts[seq] = piece
        partial.size += len(piece)
        if partial.size > MAX_ENVELOPE_BYTES:
            del self.partials[cid]
            self.seen_ids[cid] = time.time()
            self._ack(cid, addr, False, error="envelope exceeds %d bytes" % MAX_ENVELOPE_BYTES)
            return
        if len(partial.parts) < total:
            return

        del self.partials[cid]
        self.seen_ids[cid] = time.time()
        body = b"".join(partial.parts[i] for i in range(total))
        self._dispatch(cid, body, addr)

    def _dispatch(self, cid, body, addr):
        try:
            envelope = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as e:
            self._ack(cid, addr, False, error="malformed envelope: %s" % e)
            return
        if not isinstance(envelope, dict) or envelope.get("id") != cid:
            self._ack(cid, addr, False, error="envelope id does not match chunk id")
            return
        command = envelope.get("command")
        handler = self.handlers.get(command) if isinstance(command, str) else None
        if handler is None:
            self._ack(cid, addr, False, error="unknown command %r" % (command,))
            return

        key = envelope.get("idempotencyKey")
        cache_key = (command, key) if isinstance(key, str) and key else None
        if cache_key and cache_key in self.idempotent:
            result = self.idempotent[cache_key][1]
            log("%s id=%s replayed for idempotencyKey %s" % (command, cid, key[:12]))
            self._ack(cid, addr, True, result=result)
            if command == "mrq.queue_render":
                self._reattach_job(result.get("jobId"), addr)
            return

        args = envelope.get("args")
        started = time.time()
        log("%s id=%s (%d bytes)" % (command, cid, len(body)))
        try:
            if not isinstance(args, dict):
                raise CommandError("args must be an object")
            result = handler(args, addr)
        except CommandError as e:
            log_warning("%s id=%s failed: %s" % (command, cid, e))
            self._ack(cid, addr, False, error=str(e))
            return
        except Exception as e:
            log_error("%s id=%s crashed:\n%s" % (command, cid, traceback.format_exc()))
            self._ack(cid, addr, False, error="%s: %s" % (type(e).__name__, e))
            return

        if not self._ack(cid, addr, True, result=result):
            return
        log("%s id=%s ok in %.2fs" % (command, cid, time.time() - started))
        if cache_key:
            self.idempotent[cache_key] = (time.time(), result)

    def _ack(self, cid, addr, ok, result=None, error=None):
        datagram = {"p": PROTOCOL, "t": "ack", "id": cid, "ok": bool(ok)}
        if ok:
            datagram["result"] = result
        else:
            datagram["error"] = error or "remote error"
        try:
            return self._send(datagram, addr)
        except (TypeError, ValueError) as e:
            # The result could not be serialised; the ack for this id becomes the error instead.
            fallback = {"p": PROTOCOL, "t": "ack", "id": cid, "ok": False, "error": "unserialisable result: %s" % e}
            self._send(fallback, addr)
            return False

    def _event(self, job, event, data):
        self._send({"p": PROTOCOL, "t": "event", "event": event, "jobId": job.job_id, "data": data}, job.addr)

    def _send(self, datagram, addr):
        if self.secret:
            datagram["sig"] = hmac.new(self.secret, canonical_json(datagram).encode("utf-8"), hashlib.sha256).hexdigest()
        payload = canonical_json(datagram).encode("utf-8")
        if len(payload) > MAX_SEND_BYTES:
            raise ValueError("datagram of %d bytes exceeds %d" % (len(payload), MAX_SEND_BYTES))
        if self.sock:
            try:
                self.sock.sendto(payload, addr)
            except OSError as e:
                log_warning("send to %s:%s failed: %s" % (addr[0], addr[1], e))
        return True

    def _verify(self, msg):
        if not self.secret:
            return True
        sig = msg.get("sig")
        if not isinstance(sig, str) or not re.match(r"^[0-9a-fA-F]{64}$", sig):
            return False
        rest = dict((k, v) for k, v in msg.items() if k != "sig")
        try:
            expected = hmac.new(self.secret, canonical_json(rest).encode("utf-8"), hashlib.sha256).hexdigest()
        except (TypeError, ValueError):
            return False
        return hmac.compare_digest(expected, sig.lower())

    def _expire(self):
        now = time.time()
        for cid in [c for c, p in self.partials.items() if now - p.first_at > PARTIAL_TTL_S]:
            p = self.partials.pop(cid)
            log_warning("discarded incomplete command %s (%d/%d chunks)" % (cid, len(p.parts), p.total))
        if len(self.seen_ids) > 256:
            for cid in [c for c, t in self.seen_ids.items() if now - t > SEEN_TTL_S]:
                del self.seen_ids[cid]
        stale = [k for k, (t, _) in self.idempotent.items() if now - t > IDEMPOTENCY_TTL_S]
        for k in stale:
            del self.idempotent[k]
        if len(self.idempotent) > MAX_IDEMPOTENCY_ENTRIES:
            for k, _ in sorted(self.idempotent.items(), key=lambda kv: kv[1][0])[: len(self.idempotent) - MAX_IDEMPOTENCY_ENTRIES]:
                del self.idempotent[k]

    # ---------------- commands ----------------

    def cmd_ping(self, args, addr):
        result = {"protocol": PROTOCOL, "pong": args.get("at")}
        if unreal:
            result["engineVersion"] = str(unreal.SystemLibrary.get_engine_version())
            result["project"] = str(unreal.SystemLibrary.get_game_name())
            result["rendering"] = self.active_job.job_id if self.active_job else None
            result["photoreal"] = photoreal_diagnostics()
        else:
            result["engineVersion"] = None
            result["project"] = "standalone"
        return result

    def cmd_import_assets(self, args, addr):
        _require_unreal()
        self._require_idle("realm.import_assets")
        assets = args.get("assets")
        if not isinstance(assets, list) or not assets:
            raise CommandError("assets must be a non-empty array")

        tasks = []
        imported, by_entity, unchanged = [], {}, []
        fbx_paths, skins = {}, {}
        for a in assets:
            if not isinstance(a, dict):
                raise CommandError("each asset must be an object")
            entity_id = _req_str(a, "entityId")
            fbx = _req_str(a, "fbxPath")
            dest_dir, dest_name = _split_asset_path(_req_str(a, "destinationPath"))
            if not os.path.isfile(fbx):
                raise CommandError("%s: FBX not found at %s" % (entity_id, fbx))
            fbx_paths[entity_id] = fbx

            # Re-importing a skeletal mesh rebuilds and re-saves it (tens of seconds); skip FBXs
            # whose bytes match the ones the existing asset was imported from.
            digest = "%s:r%s" % (_file_sha256(fbx), FBX_IMPORT_REVISION)
            dest_path = "%s/%s" % (dest_dir, dest_name)
            existing = unreal.load_asset(dest_path) if unreal.EditorAssetLibrary.does_asset_exist(dest_path) else None
            if existing is not None and unreal.EditorAssetLibrary.get_metadata_tag(existing, FBX_DIGEST_TAG) == digest:
                path = existing.get_path_name()
                by_entity[entity_id] = [path]
                imported.append(path)
                unchanged.append(entity_id)
                continue
            if existing is not None:
                # A regenerated character can have a different bone layout. Re-importing over it would
                # merge the new bones into the old Skeleton asset, whose stale reference pose then
                # distorts every animation; start from a clean slate instead.
                existing = None
                _purge_generated_character(dest_dir, dest_name)

            skeletal = bool(a.get("skeletal", True))
            with_anims = bool(a.get("importAnimations", True)) and skeletal

            ui = unreal.FbxImportUI()
            _set(ui, "import_mesh", True)
            _set(ui, "import_as_skeletal", skeletal)
            _set(ui, "mesh_type_to_import",
                 unreal.FBXImportType.FBXIT_SKELETAL_MESH if skeletal else unreal.FBXImportType.FBXIT_STATIC_MESH)
            _set(ui, "import_animations", with_anims)
            _set(ui, "create_physics_asset", skeletal)
            _set(ui, "import_materials", True)
            _set(ui, "import_textures", False)
            _set(ui, "automated_import_should_detect_type", False)
            if skeletal:
                sk = ui.get_editor_property("skeletal_mesh_import_data")
                _set(sk, "import_morph_targets", False)
                _set(sk, "convert_scene", True)
                # Bind to the FBX rest pose. Frame 0 of an idle loop is mid-motion (tail wave, neck
                # sway), and using it as the reference pose skews every bone down a chain.
                _set(sk, "use_t0_as_ref_pose", False)
                _set(ui, "skeletal_mesh_import_data", sk)
            if with_anims:
                anim = ui.get_editor_property("anim_sequence_import_data")
                _set(anim, "animation_length", unreal.FBXAnimationLengthImportType.FBXALIT_EXPORTED_TIME)
                _set(anim, "import_bone_tracks", True)
                _set(anim, "remove_redundant_keys", False)
                _set(ui, "anim_sequence_import_data", anim)

            task = unreal.AssetImportTask()
            task.set_editor_property("filename", fbx)
            task.set_editor_property("destination_path", dest_dir)
            task.set_editor_property("destination_name", dest_name)
            task.set_editor_property("automated", True)
            task.set_editor_property("replace_existing", True)
            task.set_editor_property("save", True)
            task.set_editor_property("options", ui)
            tasks.append((entity_id, task, dest_path, digest))

        if tasks:
            unreal.AssetToolsHelpers.get_asset_tools().import_asset_tasks([t[1] for t in tasks])

        failed = []
        for entity_id, task, dest_path, digest in tasks:
            paths = [str(p) for p in (task.get_editor_property("imported_object_paths") or [])]
            if not paths:
                failed.append(entity_id)
                continue
            by_entity[entity_id] = paths
            imported.extend(paths)
            asset = unreal.load_asset(dest_path)
            if asset is not None:
                skin = _apply_baked_skin(asset, fbx_paths[entity_id], dest_path)
                if skin:
                    skins[entity_id] = skin
                unreal.EditorAssetLibrary.set_metadata_tag(asset, FBX_DIGEST_TAG, digest)
                unreal.EditorAssetLibrary.save_loaded_asset(asset, False)
        if failed:
            raise CommandError("FBX import produced no assets for: %s (see the Output Log)" % ", ".join(failed))
        return {"imported": imported, "byEntity": by_entity, "unchanged": unchanged, "skins": skins}

    def cmd_inject_manifest(self, args, addr):
        _require_unreal()
        self._require_idle("realm.inject_manifest")
        map_path = _req_str(args, "mapPath")
        manifest = args.get("manifest")
        if not isinstance(manifest, dict) or manifest.get("schema") != "primordia.realm-manifest/1":
            raise CommandError("manifest must be a primordia.realm-manifest/1 object")

        _ensure_map(map_path, create=True)
        removed = _destroy_tagged(TAG_REALM)
        actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
        tag_base = [TAG_REALM, "primordia.manifest:%s" % manifest.get("manifestId", "")]
        spawned = 0
        missing = set()

        theme = (manifest.get("request") or {}).get("theme", "")
        library = PhotorealLibrary.get()
        sources = {"manifest": 0, "library": 0, "placeholder": 0}

        # Static meshes: the manifest's own asset if the project has it, else a scanned asset from
        # the photoreal library, else an engine shape.
        mesh_cache = {}
        material_cache = {}
        for m in manifest.get("meshes") or []:
            archetype = m.get("archetype", "rock")
            material = None
            mesh = _load_cached(mesh_cache, m.get("assetPath"), unreal.StaticMesh)
            if mesh is not None:
                sources["manifest"] += 1
                material = _load_cached(material_cache, m.get("materialPath"), unreal.MaterialInterface)
            else:
                missing.add(m.get("assetPath"))
                mesh = library.mesh_for(archetype, theme, str(m.get("id")))
                if mesh is not None:
                    sources["library"] += 1  # scanned assets keep their own materials
                else:
                    sources["placeholder"] += 1
                    mesh = _load_cached(mesh_cache, FALLBACK_MESHES.get(archetype, FALLBACK_MESHES["rock"]), unreal.StaticMesh)
            t = m.get("transform") or {}
            actor = _spawn(actors, unreal.StaticMeshActor, t, m.get("id", "mesh"),
                           "%s/Meshes/%s" % (OUTLINER_FOLDER, archetype), tag_base + [TAG_ID_PREFIX + str(m.get("id"))])
            comp = actor.get_component_by_class(unreal.StaticMeshComponent)
            comp.set_static_mesh(mesh)
            if material is not None:
                comp.set_material(0, material)
            comp.set_collision_enabled(unreal.CollisionEnabled.NO_COLLISION if m.get("collision") == "none"
                                       else unreal.CollisionEnabled.QUERY_AND_PHYSICS)
            comp.set_cast_shadow(bool(m.get("castShadows", True)))
            spawned += 1

        # Terrain: the heightfield as a Nanite static mesh, so meshes and creatures stand on ground.
        terrain = manifest.get("terrain") or {}
        terrain_info = None
        if terrain.get("heightSamples"):
            ground = _load_cached(material_cache, terrain.get("materialPath"), unreal.MaterialInterface)
            if ground is None:
                missing.add(terrain.get("materialPath"))
                ground = library.surface_for(theme)
            terrain_info = _build_terrain(actors, terrain, str(manifest.get("manifestId", "realm")), ground, tag_base)
            _record_terrain(map_path, terrain)
            spawned += 1

        # Water plane
        water = terrain.get("water") or {}
        if water.get("enabled"):
            extent = float(terrain.get("extentCm") or 20000)
            t = {"location": {"x": 0, "y": 0, "z": float(water.get("levelCm", 0))},
                 "scale": {"x": extent / 100.0, "y": extent / 100.0, "z": 1}}
            actor = _spawn(actors, unreal.StaticMeshActor, t, "Water", OUTLINER_FOLDER, tag_base + [TAG_ID_PREFIX + "water"])
            comp = actor.get_component_by_class(unreal.StaticMeshComponent)
            comp.set_static_mesh(unreal.load_asset(PLANE_MESH))
            mat = _load_cached(material_cache, water.get("materialPath"), unreal.MaterialInterface)
            if mat is None:
                if water.get("materialPath"):
                    missing.add(water.get("materialPath"))
                mat = library.water_material()
            if mat is not None:
                comp.set_material(0, mat)
            comp.set_collision_enabled(unreal.CollisionEnabled.NO_COLLISION)
            comp.set_cast_shadow(False)
            spawned += 1

        spawned += _spawn_lighting(actors, manifest.get("lighting") or {}, tag_base)

        # Skeletal characters: a matching creature from the asset library (Fab etc.) when the project
        # has one, scaled to the manifest's size; otherwise the Blender-generated mesh.
        entities_missing = []
        entity_sources = {}
        for e in manifest.get("entities") or []:
            transform = dict(e.get("transform") or {})
            mesh = library.creature_for(e)
            if mesh is not None:
                fit = _creature_scale(mesh, e)
                s = _vec_list(transform.get("scale"), 1.0)
                transform["scale"] = {"x": s[0] * fit, "y": s[1] * fit, "z": s[2] * fit}
                entity_sources[e.get("id")] = "library:%s (scale %.2f)" % (mesh.get_path_name().split(".")[0], fit)
            else:
                mesh = _load_typed(e.get("unrealAssetPath"), unreal.SkeletalMesh)
                if mesh is None:
                    entities_missing.append(e.get("id"))
                    missing.add(e.get("unrealAssetPath"))
                    continue
                entity_sources[e.get("id")] = "generated:%s" % e.get("unrealAssetPath")
            actor = _spawn(actors, unreal.SkeletalMeshActor, transform, e.get("name") or e.get("id"),
                           "%s/Entities" % OUTLINER_FOLDER,
                           tag_base + [TAG_ID_PREFIX + str(e.get("id")), TAG_ENTITY_PREFIX + str(e.get("id"))])
            comp = actor.get_component_by_class(unreal.SkeletalMeshComponent)
            if hasattr(comp, "set_skinned_asset_and_update"):
                comp.set_skinned_asset_and_update(mesh)
            else:
                comp.set_skeletal_mesh(mesh)
            spawned += 1

        _save_current_level()
        missing.discard(None)
        missing.discard("")
        if sources["placeholder"]:
            log_warning("inject_manifest: %d meshes used engine placeholders; add Fab/Megascans packs to the "
                        "project (or list assets in %s) for a photoreal result" % (sources["placeholder"], LIBRARY_CONFIG_NAME))
        return {
            "spawnedActors": spawned,
            "mapPath": map_path,
            "removedActors": removed,
            "meshSources": sources,
            "entitySources": entity_sources,
            "terrain": terrain_info,
            "photorealLibrary": library.summary(),
            "missingAssets": sorted(missing),
            "entitiesMissing": entities_missing,
        }

    def cmd_build_sequence(self, args, addr):
        _require_unreal()
        self._require_idle("cinematic.build_sequence")
        seq_path = _req_str(args, "sequencePath")
        map_path = _req_str(args, "mapPath")
        fps = args.get("fps")
        if not _is_int(fps) or not 1 <= fps <= 240:
            raise CommandError("fps must be an integer in [1, 240]")
        shots = args.get("shots")
        if not isinstance(shots, list) or not shots:
            raise CommandError("shots must be a non-empty array")

        _ensure_map(map_path, create=False)
        seq_dir, seq_name = _split_asset_path(seq_path)
        if unreal.EditorAssetLibrary.does_asset_exist(seq_path):
            unreal.EditorAssetLibrary.delete_asset(seq_path)
        seq = unreal.AssetToolsHelpers.get_asset_tools().create_asset(
            seq_name, seq_dir, unreal.LevelSequence, unreal.LevelSequenceFactoryNew())
        if seq is None:
            raise CommandError("could not create LevelSequence at %s" % seq_path)
        seq.set_display_rate(unreal.FrameRate(fps, 1))

        lengths = [max(1, int(round(float(s.get("durationSeconds", 0)) * fps))) for s in shots]
        total = sum(lengths)
        seq.set_playback_start(0)
        seq.set_playback_end(total)

        actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
        cut_track = _add_track(seq, unreal.MovieSceneCameraCutTrack)
        ground = _ground_sampler(map_path)
        raised = {}
        cursor = 0
        for shot, length in zip(shots, lengths):
            name = str(shot.get("name") or "Shot")
            start, end = shot.get("start") or {}, shot.get("end") or {}
            s_loc, e_loc = _vec_list(start.get("location")), _vec_list(end.get("location"))
            s_rot, e_rot = _rot_list(start.get("rotation")), _rot_list(end.get("rotation"))
            e_rot = [s + ((e - s + 180.0) % 360.0) - 180.0 for s, e in zip(s_rot, e_rot)]  # shortest turn
            lift = _ground_clearance_lift(ground, s_loc, e_loc)
            if lift > 0:
                s_loc[2] += lift
                e_loc[2] += lift
                raised[name] = round(lift, 1)

            cam = actors.spawn_actor_from_class(unreal.CineCameraActor, _vector(s_loc), _rotator_rpy(s_rot))
            cam.set_actor_label(name)
            comp = cam.get_cine_camera_component()
            comp.set_editor_property("current_focal_length", float(shot.get("focalLengthMm", 35)))
            comp.set_editor_property("current_aperture", float(shot.get("aperture", 2.8)))
            focus = comp.get_editor_property("focus_settings")
            target = _find_actor_by_id(shot.get("focusTargetId"))
            if target is not None:
                tl = target.get_actor_location()
                focus.set_editor_property("focus_method", unreal.CameraFocusMethod.MANUAL)
                focus.set_editor_property("manual_focus_distance", max(
                    1.0, math.sqrt((tl.x - s_loc[0]) ** 2 + (tl.y - s_loc[1]) ** 2 + (tl.z - s_loc[2]) ** 2)))
            else:
                focus.set_editor_property("focus_method", unreal.CameraFocusMethod.DISABLE)
            comp.set_editor_property("focus_settings", focus)

            binding = seq.add_spawnable_from_instance(cam)
            actors.destroy_actor(cam)
            _try(binding.set_display_name, name)

            transform_track = binding.add_track(unreal.MovieScene3DTransformTrack)
            section = transform_track.add_section()
            section.set_range(cursor, cursor + length)
            channels = section.get_all_channels()
            # Channel order: Location X/Y/Z, Rotation X(roll)/Y(pitch)/Z(yaw), Scale X/Y/Z.
            for i, (a, b) in enumerate(zip(s_loc + s_rot, e_loc + e_rot)):
                channels[i].add_key(unreal.FrameNumber(cursor), float(a))
                channels[i].add_key(unreal.FrameNumber(cursor + length), float(b))

            cut = cut_track.add_section()
            cut.set_range(cursor, cursor + length)
            cut.set_camera_binding_id(_binding_id(seq, binding))
            cursor += length

        bound, unbound = [], []
        for e in args.get("animatedEntities") or []:
            entity_id = e.get("id")
            actor = _find_actor_by_tag(TAG_ENTITY_PREFIX + str(entity_id))
            anim = _find_anim_for_actor(actor, e.get("unrealAssetPath")) if actor is not None else None
            if actor is None or anim is None:
                unbound.append(entity_id)
                log_warning("build_sequence: %s not bound (actor %s, animation %s)"
                            % (entity_id, "found" if actor else "missing", "found" if anim else "missing"))
                continue
            binding = seq.add_possessable(actor)
            track = binding.add_track(unreal.MovieSceneSkeletalAnimationTrack)
            section = track.add_section()
            section.set_range(0, total)  # sections longer than the clip loop it
            params = section.get_editor_property("params")
            params.set_editor_property("animation", anim)
            section.set_editor_property("params", params)
            bound.append(entity_id)

        unreal.EditorAssetLibrary.save_loaded_asset(seq, False)
        return {"sequencePath": seq_path, "frameCount": total, "shots": len(shots),
                "boundEntities": bound, "unboundEntities": unbound, "camerasRaisedCm": raised}

    def cmd_queue_render(self, args, addr):
        _require_unreal()
        req = {
            "jobName": _req_str(args, "jobName"),
            "sequencePath": _req_str(args, "sequencePath"),
            "mapPath": _req_str(args, "mapPath"),
            "outputDirectory": _req_str(args, "outputDirectory"),
            "fileNameFormat": args.get("fileNameFormat") or "{sequence_name}.{frame_number}",
            "format": args.get("format", "exr"),
            "fps": args.get("fps"),
            "resolution": args.get("resolution") or {},
            "spatialSamples": args.get("spatialSamples", 1),
            "temporalSamples": args.get("temporalSamples", 1),
            "warmUpFrames": args.get("warmUpFrames", 0),
            "consoleVariables": args.get("consoleVariables") or {},
            "quality": args.get("quality") or os.environ.get("PRIMORDIA_RENDER_QUALITY") or "cinematic",
        }
        if req["quality"] not in RENDER_TIERS:
            raise CommandError("quality must be one of %s" % ", ".join(sorted(RENDER_TIERS)))
        if req["quality"] == "pathtracer" and not photoreal_diagnostics()["hardwareRayTracing"]:
            raise CommandError("quality 'pathtracer' needs hardware ray tracing (an RT-capable GPU with "
                               "r.RayTracing enabled); use 'cinematic' (Lumen) on this machine")
        if req["format"] not in ("exr", "png"):
            raise CommandError("format must be exr or png")
        if not _is_int(req["fps"]) or req["fps"] < 1:
            raise CommandError("fps must be a positive integer")
        w, h = req["resolution"].get("width"), req["resolution"].get("height")
        if not (_is_int(w) and _is_int(h) and w > 0 and h > 0):
            raise CommandError("resolution must have positive integer width and height")
        for key in ("spatialSamples", "temporalSamples", "warmUpFrames"):
            if not _is_int(req[key]) or req[key] < (0 if key == "warmUpFrames" else 1):
                raise CommandError("%s must be an integer" % key)
        if not isinstance(req["consoleVariables"], dict):
            raise CommandError("consoleVariables must be an object")
        if not unreal.EditorAssetLibrary.does_asset_exist(req["sequencePath"]):
            raise CommandError("sequence %s does not exist" % req["sequencePath"])
        if not unreal.EditorAssetLibrary.does_asset_exist(req["mapPath"]):
            raise CommandError("map %s does not exist" % req["mapPath"])
        os.makedirs(req["outputDirectory"], exist_ok=True)

        job = _RenderJob("mrq_%s" % uuid.uuid4().hex[:12], req, addr)
        self.jobs[job.job_id] = job
        self.render_queue.append(job)
        # The render starts on a later tick, so the ack always reaches the client before any event.
        return {"jobId": job.job_id, "queuePosition": len(self.render_queue) + (1 if self.active_job else 0)}

    # ---------------- Movie Render Queue ----------------

    def _require_idle(self, command):
        if self.active_job is not None:
            raise CommandError("%s refused: render %s is in progress" % (command, self.active_job.job_id))
        if _pie_running():
            # Unreal refuses to load, create or save maps and assets during Play-in-Editor.
            raise CommandError("%s refused: the editor is in Play mode; stop the play session and retry" % command)

    def _reattach_job(self, job_id, addr):
        job = self.jobs.get(job_id)
        if job is None:
            return
        job.addr = addr
        if job.terminal:
            self._event(job, job.terminal[0], job.terminal[1])

    def _pump_renders(self):
        if not unreal:
            return
        job = self.active_job
        if job is not None:
            self._report_progress(job)
            return
        if not self.render_queue:
            return
        subsystem = unreal.get_editor_subsystem(unreal.MoviePipelineQueueSubsystem)
        if subsystem.is_rendering() or _pie_running():
            return  # someone else is using MRQ or playing in the editor; wait
        job = self.render_queue.pop(0)
        try:
            self._start_render(subsystem, job)
        except Exception as e:
            log_error("render %s failed to start:\n%s" % (job.job_id, traceback.format_exc()))
            self._finish(job, False, "failed to start render: %s: %s" % (type(e).__name__, e))

    def _start_render(self, subsystem, job):
        req = job.request
        unreal.EditorLoadingAndSavingUtils.save_dirty_packages(True, True)

        queue = subsystem.get_queue()
        queue.delete_all_jobs()
        mrq_job = queue.allocate_new_job(unreal.MoviePipelineExecutorJob)
        mrq_job.set_editor_property("job_name", req["jobName"])
        mrq_job.set_editor_property("sequence", unreal.SoftObjectPath(_object_path(req["sequencePath"])))
        mrq_job.set_editor_property("map", unreal.SoftObjectPath(_object_path(req["mapPath"])))
        config = mrq_job.get_configuration()

        output = config.find_or_add_setting_by_class(unreal.MoviePipelineOutputSetting)
        output.set_editor_property("output_directory", unreal.DirectoryPath(req["outputDirectory"]))
        output.set_editor_property("file_name_format", req["fileNameFormat"])
        output.set_editor_property("output_resolution", unreal.IntPoint(req["resolution"]["width"], req["resolution"]["height"]))
        output.set_editor_property("use_custom_frame_rate", True)
        output.set_editor_property("output_frame_rate", unreal.FrameRate(req["fps"], 1))
        output.set_editor_property("override_existing_output", True)

        tier = RENDER_TIERS[req["quality"]]
        path_tracer_cls = getattr(unreal, "MoviePipelineDeferredPass_PathTracer", None)
        if req["quality"] == "pathtracer" and path_tracer_cls is not None:
            config.find_or_add_setting_by_class(path_tracer_cls)
        else:
            config.find_or_add_setting_by_class(unreal.MoviePipelineDeferredPassBase)

        overrides_cls = getattr(unreal, "MoviePipelineGameOverrideSetting", None)
        if overrides_cls is not None:
            overrides = config.find_or_add_setting_by_class(overrides_cls)
            _set(overrides, "cinematic_quality_settings", True)  # Epic scalability for everything
            _set(overrides, "use_lod_zero", True)
            _set(overrides, "disable_hlods", True)
            _set(overrides, "flush_streaming_managers", True)
            streaming = getattr(getattr(unreal, "MoviePipelineTextureStreamingMethod", None), "DISABLED", None)
            if streaming is not None:
                _set(overrides, "texture_streaming", streaming)  # full-resolution textures on frame one
        for stale_name in ("MoviePipelineImageSequenceOutput_JPG", "MoviePipelineImageSequenceOutput_BMP"):
            stale = getattr(unreal, stale_name, None)
            setting = config.find_setting_by_class(stale) if stale else None
            if setting:
                config.remove_setting(setting)
        if req["format"] == "exr":
            config.find_or_add_setting_by_class(unreal.MoviePipelineImageSequenceOutput_EXR)
        else:
            config.find_or_add_setting_by_class(unreal.MoviePipelineImageSequenceOutput_PNG)

        spatial = min(req["spatialSamples"], tier.get("maxSpatialSamples", req["spatialSamples"]))
        temporal = min(req["temporalSamples"], tier.get("maxTemporalSamples", req["temporalSamples"]))
        warm_up = min(req["warmUpFrames"], tier.get("maxWarmUpFrames", req["warmUpFrames"]))
        aa = config.find_or_add_setting_by_class(unreal.MoviePipelineAntiAliasingSetting)
        aa.set_editor_property("spatial_sample_count", spatial)
        aa.set_editor_property("temporal_sample_count", temporal)
        aa.set_editor_property("override_anti_aliasing", True)
        aa.set_editor_property("anti_aliasing_method", unreal.AntiAliasingMethod.AAM_NONE)
        aa.set_editor_property("render_warm_up_count", warm_up)
        aa.set_editor_property("engine_warm_up_count", warm_up)
        _set(aa, "use_camera_cut_for_warm_up", False)

        console_variables = dict(tier.get("cvars") or {})
        console_variables.update(req["consoleVariables"])
        if console_variables:
            cvars = config.find_or_add_setting_by_class(unreal.MoviePipelineConsoleVariableSetting)
            commands = list(cvars.get_editor_property("start_console_commands") or [])
            legacy = None
            for name, value in sorted(console_variables.items()):
                if isinstance(value, (int, float)) and not isinstance(value, bool):
                    if hasattr(cvars, "add_or_update_console_variable"):  # UE 5.4+
                        cvars.add_or_update_console_variable(name, float(value))
                    else:
                        if legacy is None:
                            legacy = dict(cvars.get_editor_property("console_variables") or {})
                        legacy[name] = float(value)
                else:
                    commands.append("%s %s" % (name, value))
            if legacy is not None:
                cvars.set_editor_property("console_variables", legacy)
            cvars.set_editor_property("start_console_commands", commands)

        job.expected_frames = _sequence_frames_at(req["sequencePath"], req["fps"])
        # Unreal checks a callable's full parameter count, defaulted ones included, so these are
        # closures over `job` rather than lambdas with a j=job default.
        def on_finished(_executor, success):
            self._on_executor_finished(job, success)

        def on_errored(_executor, _pipeline, fatal, text):
            self._on_executor_errored(job, fatal, text)

        def on_work_finished(output_data):
            self._on_job_work_finished(job, output_data)

        executor = unreal.MoviePipelinePIEExecutor()
        executor.on_executor_finished_delegate.add_callable_unique(on_finished)
        executor.on_executor_errored_delegate.add_callable_unique(on_errored)
        executor.on_individual_job_work_finished_delegate.add_callable_unique(on_work_finished)
        job.executor = executor
        job.state = "rendering"
        job.started_at = time.time()
        self.active_job = job
        log("render %s started (%s, %dx%d AA, warm-up %d): %s -> %s"
            % (job.job_id, req["quality"], spatial, temporal, warm_up, req["sequencePath"], req["outputDirectory"]))
        subsystem.render_queue_with_executor_instance(executor)
        self._event(job, "render.progress", {"percent": 0, "frame": 0, "totalFrames": job.expected_frames})

    def _on_executor_errored(self, job, fatal, text):
        job.errors.append(str(text))
        log_error("render %s error%s: %s" % (job.job_id, " (fatal)" if fatal else "", text))

    def _on_job_work_finished(self, job, output_data):
        try:
            if not output_data.get_editor_property("success"):
                job.errors.append("Movie Render Queue reported the job as unsuccessful")
            for shot in output_data.get_editor_property("shot_data") or []:
                for pass_data in (shot.get_editor_property("render_pass_data") or {}).values():
                    job.output_files.extend(str(p) for p in pass_data.get_editor_property("file_paths") or [])
        except Exception:
            log_warning("could not read MRQ output data:\n%s" % traceback.format_exc())

    def _on_executor_finished(self, job, success):
        try:
            ok = bool(success) and not any("unsuccessful" in e for e in job.errors)
            self._finish(job, ok, "; ".join(job.errors) or "Movie Render Queue reported failure")
        except Exception:
            log_error("render completion handling failed:\n%s" % traceback.format_exc())

    def _finish(self, job, success, error):
        if job.terminal:
            return
        req = job.request
        ext = ".exr" if req["format"] == "exr" else ".png"
        files = [f for f in job.output_files if f.lower().endswith(ext)] or self._scan_frames(job, ext)
        seconds = round(time.time() - (job.started_at or job.queued_at), 3)
        if success and files:
            job.state = "complete"
            data = {
                "outputDirectory": req["outputDirectory"],
                "frameCount": len(files),
                "framePattern": "%s%s" % (req["fileNameFormat"], ext),
                "seconds": seconds,
            }
            job.terminal = ("render.complete", data)
            log("render %s complete: %d frames in %.1fs" % (job.job_id, len(files), seconds))
        else:
            job.state = "failed"
            message = error if not success else "render finished but no %s frames were written" % ext
            job.terminal = ("render.failed", {"error": message, "seconds": seconds})
            log_error("render %s failed: %s" % (job.job_id, message))
        if self.active_job is job:
            self.active_job = None
        job.executor = None
        self._event(job, job.terminal[0], job.terminal[1])

    def _report_progress(self, job):
        now = time.time()
        if now - job.last_progress_at < PROGRESS_INTERVAL_S:
            return
        job.last_progress_at = now
        ext = ".exr" if job.request["format"] == "exr" else ".png"
        written = len(self._scan_frames(job, ext))
        percent = None
        if job.expected_frames:
            percent = min(99.0, 100.0 * written / job.expected_frames)
        if job.executor is not None:
            try:
                status = float(job.executor.get_status_progress()) * 100.0
                if status > 0 and (percent is None or status > percent):
                    percent = min(99.0, status)
            except Exception:
                pass
        if percent is None or percent <= job.last_percent:
            return
        job.last_percent = percent
        self._event(job, "render.progress",
                    {"percent": round(percent, 1), "frame": written, "totalFrames": job.expected_frames})

    def _scan_frames(self, job, ext):
        since = (job.started_at or job.queued_at) - 1.0
        out = []
        try:
            for root, _dirs, names in os.walk(job.request["outputDirectory"]):
                for n in names:
                    if n.lower().endswith(ext):
                        p = os.path.join(root, n)
                        try:
                            if os.path.getmtime(p) >= since:
                                out.append(p)
                        except OSError:
                            pass
        except OSError:
            pass
        return out


# ---------------------------------------------------------------------------------------------
# Unreal helpers
# ---------------------------------------------------------------------------------------------


def _require_unreal():
    if unreal is None:
        raise CommandError("this command requires the Unreal Editor (listener is running standalone)")


def _is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def _req_str(obj, key):
    v = obj.get(key)
    if not isinstance(v, str) or not v:
        raise CommandError("%s must be a non-empty string" % key)
    return v


def _file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def _split_asset_path(path):
    path = path.split(".")[0].rstrip("/")
    if not path.startswith("/") or path.count("/") < 2:
        raise CommandError("invalid content path %r (expected /Game/Folder/Name)" % path)
    head, name = path.rsplit("/", 1)
    return head, name


def _object_path(path):
    """'/Game/Maps/Realm' -> '/Game/Maps/Realm.Realm' (SoftObjectPath form)."""
    if "." in path.rsplit("/", 1)[-1]:
        return path
    return "%s.%s" % (path, path.rsplit("/", 1)[-1])


def _set(obj, prop, value):
    try:
        obj.set_editor_property(prop, value)
        return True
    except Exception:
        return False


def _try(fn, *args):
    try:
        return fn(*args)
    except Exception:
        return None


def _load_typed(path, cls):
    if not path or not unreal.EditorAssetLibrary.does_asset_exist(path):
        return None
    asset = unreal.load_asset(path)
    return asset if isinstance(asset, cls) else None


def _load_cached(cache, path, cls):
    if path not in cache:
        cache[path] = _load_typed(path, cls)
    return cache[path]


def _num(v, default=0.0):
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else default


def _vec_list(v, default=0.0):
    v = v or {}
    return [_num(v.get("x"), default), _num(v.get("y"), default), _num(v.get("z"), default)]


def _rot_list(r):
    """[roll, pitch, yaw] — the order of the transform section's rotation channels."""
    r = r or {}
    return [_num(r.get("roll")), _num(r.get("pitch")), _num(r.get("yaw"))]


def _vector(xyz):
    return unreal.Vector(xyz[0], xyz[1], xyz[2])


def _rotator_rpy(rpy):
    return unreal.Rotator(roll=rpy[0], pitch=rpy[1], yaw=rpy[2])


def _hex_to_linear(hex_str, default=(1.0, 1.0, 1.0)):
    m = re.match(r"^#?([0-9a-fA-F]{6})$", hex_str or "")
    if not m:
        rgb = default
    else:
        h = m.group(1)

        def channel(c):
            c /= 255.0
            return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

        rgb = tuple(channel(int(h[i:i + 2], 16)) for i in (0, 2, 4))
    return unreal.LinearColor(rgb[0], rgb[1], rgb[2], 1.0)


def _spawn(actors, cls, transform, label, folder, tags):
    loc = _vec_list(transform.get("location"))
    rot = _rot_list(transform.get("rotation"))
    actor = actors.spawn_actor_from_class(cls, _vector(loc), _rotator_rpy(rot))
    if actor is None:
        raise CommandError("failed to spawn %s %s" % (cls.__name__, label))
    if transform.get("scale"):
        actor.set_actor_scale3d(_vector(_vec_list(transform.get("scale"), 1.0)))
    actor.set_actor_label(str(label))
    actor.set_folder_path(folder)
    actor.set_editor_property("tags", [unreal.Name(t) for t in tags])
    return actor


def _make_movable(actor):
    root = actor.get_editor_property("root_component")
    if root is not None:
        _try(root.set_mobility, unreal.ComponentMobility.MOVABLE)


def _spawn_lighting(actors, lighting, tag_base):
    spawned = 0
    origin = {"location": {"x": 0, "y": 0, "z": 0}}

    sun = lighting.get("sun")
    if sun:
        t = {"location": {"x": 0, "y": 0, "z": 1000},
             "rotation": {"pitch": sun.get("pitch", -45), "yaw": sun.get("yaw", 0), "roll": 0}}
        actor = _spawn(actors, unreal.DirectionalLight, t, "Sun", OUTLINER_FOLDER + "/Lighting", tag_base + [TAG_ID_PREFIX + "sun"])
        _make_movable(actor)
        comp = actor.get_component_by_class(unreal.DirectionalLightComponent)
        comp.set_intensity(_num(sun.get("intensityLux"), 10.0))  # directional lights are in lux
        _try(comp.set_use_temperature, True)
        _try(comp.set_temperature, _num(sun.get("colorTemperatureK"), 6500.0))
        comp.set_cast_shadows(bool(sun.get("castShadows", True)))
        _set(comp, "atmosphere_sun_light", True)
        _set(comp, "cast_cloud_shadows", True)
        _set(comp, "source_angle", 0.5357)  # the real sun's angular diameter: soft, physically sized penumbrae
        _set(comp, "light_source_angle", 0.5357)
        spawned += 1

        _spawn(actors, unreal.SkyAtmosphere, origin, "SkyAtmosphere", OUTLINER_FOLDER + "/Lighting",
               tag_base + [TAG_ID_PREFIX + "sky_atmosphere"])
        spawned += 1
        clouds_cls = getattr(unreal, "VolumetricCloud", None)
        if clouds_cls is not None:
            clouds = _spawn(actors, clouds_cls, origin, "VolumetricClouds", OUTLINER_FOLDER + "/Lighting",
                            tag_base + [TAG_ID_PREFIX + "clouds"])
            cloud_comp = clouds.get_component_by_class(unreal.VolumetricCloudComponent)
            if cloud_comp is not None:
                _set(cloud_comp, "view_sample_count_scale", 2.0)
                _set(cloud_comp, "shadow_view_sample_count_scale", 2.0)
            spawned += 1

    sky = lighting.get("skyLight")
    if sky:
        actor = _spawn(actors, unreal.SkyLight, origin, "SkyLight", OUTLINER_FOLDER + "/Lighting", tag_base + [TAG_ID_PREFIX + "sky_light"])
        _make_movable(actor)
        comp = actor.get_component_by_class(unreal.SkyLightComponent)
        comp.set_intensity(_num(sky.get("intensity"), 1.0))
        comp.set_light_color(_hex_to_linear(sky.get("tintHex")))
        _set(comp, "real_time_capture", bool(sky.get("realTimeCapture", True)))
        _try(comp.recapture_sky)
        spawned += 1

    fog = lighting.get("fog")
    if fog and fog.get("enabled"):
        actor = _spawn(actors, unreal.ExponentialHeightFog, origin, "HeightFog", OUTLINER_FOLDER + "/Lighting",
                       tag_base + [TAG_ID_PREFIX + "fog"])
        comp = actor.get_component_by_class(unreal.ExponentialHeightFogComponent)
        # RealmParser's densities read as "how foggy" (0.008 clear … 0.09 storm). Unreal's density is
        # far stronger per unit on a 200 m realm, so it is scaled down to keep distant ridges visible.
        comp.set_fog_density(_num(fog.get("density"), 0.02) * FOG_DENSITY_SCALE)
        comp.set_fog_height_falloff(_num(fog.get("heightFalloff"), 0.2))
        color = _hex_to_linear(fog.get("colorHex"))
        if not _set(comp, "fog_inscattering_luminance", color):  # UE 5.1+
            _set(comp, "fog_inscattering_color", color)
        # Volumetric fog is what gives sun shafts and aerial depth; it is always on for the photoreal look.
        _try(comp.set_volumetric_fog, True)
        _set(comp, "volumetric_fog_scattering_distribution", 0.6 if fog.get("volumetric") else 0.3)
        _set(comp, "volumetric_fog_extinction_scale", 0.5)
        spawned += 1

    post = lighting.get("postProcess") or {}
    actor = _spawn(actors, unreal.PostProcessVolume, origin, "PostProcess", OUTLINER_FOLDER + "/Lighting",
                   tag_base + [TAG_ID_PREFIX + "post_process"])
    actor.set_editor_property("unbound", True)
    settings = actor.get_editor_property("settings")
    for prop, key in (("bloom_intensity", "bloomIntensity"),
                      ("vignette_intensity", "vignetteIntensity"), ("film_grain_intensity", "filmGrainIntensity"),
                      ("white_temp", "whiteBalanceTempK")):
        if isinstance(post.get(key), (int, float)):
            _set(settings, "override_" + prop, True)
            _set(settings, prop, float(post[key]))
    _apply_photoreal_post(settings, lighting)
    actor.set_editor_property("settings", settings)
    spawned += 1

    for accent in lighting.get("accents") or []:
        spot = accent.get("kind") == "spot"
        t = {"location": accent.get("location"), "rotation": {"pitch": -90 if spot else 0, "yaw": 0, "roll": 0}}
        cls, comp_cls = (unreal.SpotLight, unreal.SpotLightComponent) if spot else (unreal.PointLight, unreal.PointLightComponent)
        actor = _spawn(actors, cls, t, accent.get("id", "accent"), OUTLINER_FOLDER + "/Lighting/Accents",
                       tag_base + [TAG_ID_PREFIX + str(accent.get("id"))])
        _make_movable(actor)
        comp = actor.get_component_by_class(comp_cls)
        _set(comp, "intensity_units", unreal.LightUnits.CANDELAS)  # set units before intensity
        comp.set_intensity(_num(accent.get("intensityCandela"), 10.0))
        comp.set_light_color(_hex_to_linear(accent.get("colorHex")))
        comp.set_attenuation_radius(_num(accent.get("attenuationRadiusCm"), 1000.0))
        _set(comp, "volumetric_scattering_intensity", 0.25)  # a soft glow in fog, not a blown-out orb
        spawned += 1
    return spawned


def _pie_running():
    try:
        return unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_game_world() is not None
    except Exception:
        return False


def _editor_world():
    return unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_editor_world()


def _ensure_map(map_path, create):
    package = map_path.split(".")[0]
    world = _editor_world()
    if world is not None and world.get_path_name().split(".")[0] == package:
        return
    level_editor = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)
    if unreal.EditorAssetLibrary.does_asset_exist(package):
        if not level_editor.load_level(package):
            raise CommandError("could not load map %s" % package)
    elif create:
        if not level_editor.new_level(package):
            raise CommandError("could not create map %s" % package)
        log("created map %s" % package)
    else:
        raise CommandError("map %s does not exist" % package)


def _save_current_level():
    if not unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).save_current_level():
        log_warning("save_current_level returned false; the map may need a manual save")


def _level_actors():
    return unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors()


def _has_tag(actor, tag):
    return any(str(t) == tag for t in actor.get_editor_property("tags") or [])


def _destroy_tagged(tag):
    doomed = [a for a in _level_actors() if _has_tag(a, tag)]
    if doomed:
        unreal.get_editor_subsystem(unreal.EditorActorSubsystem).destroy_actors(doomed)
    return len(doomed)


def _find_actor_by_tag(tag):
    for a in _level_actors():
        if _has_tag(a, tag):
            return a
    return None


def _find_actor_by_id(entity_or_mesh_id):
    if not entity_or_mesh_id:
        return None
    return _find_actor_by_tag(TAG_ID_PREFIX + str(entity_or_mesh_id))


def _asset_class_name(asset_data):
    try:
        return str(asset_data.asset_class_path.asset_name)  # UE 5.1+
    except Exception:
        return str(asset_data.asset_class)


def _find_anim(skeletal_path):
    """Animation imported with the character FBX; the Blender generator names its take *_IdleLoop."""
    if not skeletal_path:
        return None
    folder, base = _split_asset_path(skeletal_path)
    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    candidates = [a for a in registry.get_assets_by_path(unreal.Name(folder), recursive=False)
                  if _asset_class_name(a) == "AnimSequence" and str(a.asset_name).startswith(base)]
    if not candidates:
        return None
    candidates.sort(key=lambda a: (0 if "IdleLoop" in str(a.asset_name) else 1, str(a.asset_name)))
    return candidates[0].get_asset()


IDLE_ANIM_WORDS = ("idle", "breath", "rest", "stand", "loop")
AVOID_ANIM_WORDS = ("death", "die", "attack", "hit", "dead", "hurt")


def _actor_skeletal_mesh(actor):
    comp = actor.get_component_by_class(unreal.SkeletalMeshComponent)
    if comp is None:
        return None
    for getter in ("get_skinned_asset", "get_skeletal_mesh_asset"):
        if hasattr(comp, getter):
            mesh = getattr(comp, getter)()
            if mesh is not None:
                return mesh
    return comp.get_editor_property("skeletal_mesh")


def _find_anim_for_actor(actor, generated_path):
    """The generated character's own *_IdleLoop, or for a library creature (Fab etc.) the
    animation on its skeleton that looks most like an idle."""
    mesh = _actor_skeletal_mesh(actor)
    if mesh is None or mesh.get_path_name().split(".")[0] == (generated_path or "").split(".")[0]:
        return _find_anim(generated_path)
    skeleton = mesh.get_editor_property("skeleton")
    if skeleton is None:
        return None
    skel_path = skeleton.get_path_name()
    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    try:
        assets = registry.get_assets_by_class(unreal.TopLevelAssetPath("/Script/Engine", "AnimSequence"))
    except Exception:
        assets = [a for a in registry.get_all_assets() if _asset_class_name(a) == "AnimSequence"]
    candidates = []
    for data in assets:
        tag = str(data.get_tag_value("Skeleton") or "")
        if skel_path not in tag:
            continue
        name = str(data.asset_name).lower()
        if any(w in name for w in AVOID_ANIM_WORDS):
            continue
        candidates.append((0 if any(w in name for w in IDLE_ANIM_WORDS) else 1, name, data))
    if not candidates:
        return None
    candidates.sort(key=lambda c: (c[0], c[1]))
    return candidates[0][2].get_asset()


def _creature_scale(mesh, entity):
    """Uniform scale so a library creature matches the manifest: body length for serpents,
    height for everything else."""
    ext = None
    for getter in ("get_bounds", "get_imported_bounds"):
        if hasattr(mesh, getter):
            try:
                ext = getattr(mesh, getter)().box_extent
                break
            except Exception:
                continue
    if ext is None:
        return 1.0
    if entity.get("archetype") == "serpent":
        size, target = 2.0 * max(ext.x, ext.y), _num(entity.get("bodyLengthCm"), 0.0)
    else:
        size, target = 2.0 * ext.z, _num(entity.get("heightCm"), 0.0)
    if size <= 1.0 or target <= 0.0:
        return 1.0
    return min(max(target / size, 0.05), 20.0)


def _purge_generated_character(dest_dir, dest_name):
    """Deletes a generated character's assets (mesh, skeleton, physics asset, animations, baked skin
    textures and material) so the next import starts clean. Realm actors are removed first; they
    reference the mesh and are respawned by the next realm.inject_manifest anyway."""
    _destroy_tagged(TAG_REALM)
    registry = unreal.AssetRegistryHelpers.get_asset_registry()
    prefixes = (dest_name, "T_%s_" % dest_name, "M_%s_" % dest_name)
    # Dependents first: an animation cannot even be loaded (to delete it) once its skeleton is gone.
    order = {"AnimSequence": 0, "AnimMontage": 0, "PhysicsAsset": 1, "SkeletalMesh": 2, "Skeleton": 3}
    found = [(order.get(_asset_class_name(a), 1), str(a.package_name))
             for a in registry.get_assets_by_path(unreal.Name(dest_dir), recursive=False)
             if str(a.asset_name).startswith(prefixes)]
    doomed = [path for _, path in sorted(found)]
    for path in doomed:
        try:
            if not unreal.EditorAssetLibrary.delete_asset(path):
                log_warning("could not delete %s before re-import" % path)
        except Exception as e:
            log_warning("could not delete %s before re-import: %s" % (path, e))
    if doomed:
        log("re-import of %s: removed %d old assets" % (dest_name, len(doomed)))


def _import_texture(path, dest_dir, name, normal=False, masks=False):
    task = unreal.AssetImportTask()
    task.set_editor_property("filename", path)
    task.set_editor_property("destination_path", dest_dir)
    task.set_editor_property("destination_name", name)
    task.set_editor_property("automated", True)
    task.set_editor_property("replace_existing", True)
    task.set_editor_property("save", False)
    unreal.AssetToolsHelpers.get_asset_tools().import_asset_tasks([task])
    tex = _load_typed("%s/%s" % (dest_dir, name), unreal.Texture2D)
    if tex is None:
        raise CommandError("texture import failed for %s" % path)
    if normal:
        tex.set_editor_property("compression_settings", unreal.TextureCompressionSettings.TC_NORMALMAP)
        tex.set_editor_property("srgb", False)
    elif masks:
        tex.set_editor_property("compression_settings", unreal.TextureCompressionSettings.TC_MASKS)
        tex.set_editor_property("srgb", False)
    unreal.EditorAssetLibrary.save_loaded_asset(tex, False)
    return tex


def _apply_baked_skin(mesh, fbx_path, dest_path):
    """If the Blender generator baked skin textures next to the FBX (<stem>_BaseColor/_Normal/_ORM.png),
    build a PBR material from them and put it on every non-eye material slot of the mesh."""
    stem = os.path.splitext(fbx_path)[0]
    files = dict((k, "%s_%s.png" % (stem, s)) for k, s in (("base", "BaseColor"), ("normal", "Normal"), ("orm", "ORM")))
    if not all(os.path.isfile(p) for p in files.values()):
        return None
    dest_dir, name = _split_asset_path(dest_path)
    base = _import_texture(files["base"], dest_dir, "T_%s_BaseColor" % name)
    normal = _import_texture(files["normal"], dest_dir, "T_%s_Normal" % name, normal=True)
    orm = _import_texture(files["orm"], dest_dir, "T_%s_ORM" % name, masks=True)

    mat_path = "%s/M_%s_Skin" % (dest_dir, name)
    mel = unreal.MaterialEditingLibrary
    mat = _load_typed(mat_path, unreal.Material)
    if mat is None:
        mat = unreal.AssetToolsHelpers.get_asset_tools().create_asset(
            "M_%s_Skin" % name, dest_dir, unreal.Material, unreal.MaterialFactoryNew())
    else:
        mel.delete_all_material_expressions(mat)
    _set(mat, "used_with_skeletal_mesh", True)
    samplers = unreal.MaterialSamplerType
    for tex, sampler, y, outputs in ((base, samplers.SAMPLERTYPE_COLOR, -300, (("RGB", unreal.MaterialProperty.MP_BASE_COLOR),)),
                                     (normal, samplers.SAMPLERTYPE_NORMAL, 0, (("RGB", unreal.MaterialProperty.MP_NORMAL),)),
                                     (orm, samplers.SAMPLERTYPE_MASKS, 300, (("R", unreal.MaterialProperty.MP_AMBIENT_OCCLUSION),
                                                                            ("G", unreal.MaterialProperty.MP_ROUGHNESS),
                                                                            ("B", unreal.MaterialProperty.MP_METALLIC)))):
        expr = mel.create_material_expression(mat, unreal.MaterialExpressionTextureSample, -400, y)
        expr.set_editor_property("texture", tex)
        expr.set_editor_property("sampler_type", sampler)
        for output, prop in outputs:
            mel.connect_material_property(expr, output, prop)
    mel.recompile_material(mat)
    unreal.EditorAssetLibrary.save_loaded_asset(mat, False)

    slots = list(mesh.get_editor_property("materials") or [])
    assigned = 0
    for slot in slots:
        if "eye" in str(slot.get_editor_property("material_slot_name")).lower():
            continue
        slot.set_editor_property("material_interface", mat)
        assigned += 1
    mesh.set_editor_property("materials", slots)
    return {"material": mat_path, "slots": assigned}


def _add_track(sequence, track_class):
    if hasattr(sequence, "add_track"):  # UE 5.2+
        return sequence.add_track(track_class)
    return sequence.add_master_track(track_class)


def _binding_id(sequence, binding):
    attempts = (
        lambda: sequence.get_portable_binding_id(sequence, binding),
        lambda: sequence.get_binding_id(binding),
        lambda: sequence.make_binding_id(binding, unreal.MovieSceneObjectBindingSpace.LOCAL),
        lambda: binding.get_binding_id(),
    )
    for attempt in attempts:
        try:
            result = attempt()
            if result is not None:
                return result
        except Exception:
            continue
    raise CommandError("could not resolve a camera binding id on this engine version")


def _sequence_frames_at(sequence_path, fps):
    try:
        seq = unreal.load_asset(sequence_path)
        rate = seq.get_display_rate()
        frames = seq.get_playback_end() - seq.get_playback_start()
        seconds = frames * float(rate.denominator) / float(rate.numerator)
        return max(1, int(round(seconds * fps)))
    except Exception:
        return None


# ---------------------------------------------------------------------------------------------
# Photoreal look
#
# Software Lumen (GI + reflections), Virtual Shadow Maps, Nanite, volumetric clouds and fog and a
# wide-range exposure are what make UE5 scenes read as photographs; none of it needs ray-tracing
# hardware. The Path Tracer tier does, and is refused on GPUs without it.
# ---------------------------------------------------------------------------------------------

LIBRARY_CONFIG_NAME = "realm_assets.json"
# Asset discovery scans all of /Game except these (generated content and engine sample filler).
# Fab installs UE-format packs into their own pack folders (e.g. Project Nature), so a folder-name
# allow-list would miss them; realm_assets.json "libraryFolders" can still narrow the scan.
LIBRARY_EXCLUDED_FOLDERS = ("/game/primordia/", "/game/startercontent/", "/game/probe/", "/game/developers/",
                            "/game/collections/")
GENERATED_FOLDER = "/Game/Primordia/Realm/Generated"
TERRAIN_UPSAMPLE = 4  # 64x64 manifest samples -> 253x253 vertices (~80 cm spacing on a 200 m realm)
TERRAIN_UV_TILE_CM = 400.0
FOG_DENSITY_SCALE = 0.3

MESH_KEYWORDS = {
    "tree": ("tree", "pine", "spruce", "fir", "oak", "birch", "beech", "trunk", "conifer", "alder", "hornbeam",
             "maple", "willow", "aspen", "hazel", "larch", "cedar", "cypress", "elm", "sapling"),
    "rock": ("rock", "boulder", "cliff", "stone", "cairn", "scree"),
    "structure": ("ruin", "wall", "pillar", "column", "arch", "temple", "castle", "statue", "brick", "tower", "gate"),
    "crystal": ("crystal", "gem", "quartz", "ice", "geode", "shard"),
    "foliage": ("grass", "fern", "plant", "bush", "shrub", "flower", "weed", "moss", "nettle", "clover", "reed"),
    "emitter": ("brazier", "torch", "lava", "ember", "magma", "volcanic"),
}
# Archetypes with no scanned match borrow from these, in order.
MESH_FALLBACK_ARCHETYPES = {"crystal": ("rock",), "emitter": ("rock",), "structure": ("rock",), "tree": (), "foliage": ()}
CREATURE_KEYWORDS = {
    "serpent": ("dragon", "wyrm", "wyvern", "drake", "serpent", "snake", "naga", "basilisk", "leviathan", "eel"),
    "quadruped": ("wolf", "hound", "dog", "lion", "tiger", "panther", "horse", "stag", "deer", "bear", "boar", "fox"),
    "biped": ("golem", "troll", "giant", "ogre", "knight", "warrior", "guardian", "titan", "robot", "android"),
    "avian": ("bird", "raven", "crow", "eagle", "hawk", "owl", "phoenix", "griffin", "gryphon", "harpy"),
}
SURFACE_KEYWORDS = {
    "dark-fantasy": ("forest_floor", "forest", "mud", "moss", "soil", "ground", "rock"),
    "verdant": ("grass", "moss", "forest_floor", "meadow", "soil", "ground"),
    "sci-fi": ("concrete", "asphalt", "gravel", "rock", "ground"),
    "desert": ("sand", "desert", "dune", "dry", "soil", "rock"),
    "arctic": ("snow", "ice", "frost", "rock"),
    "volcanic": ("lava", "ash", "basalt", "volcanic", "rock", "soil"),
    "oceanic": ("sand", "beach", "pebble", "shore", "grass", "rock"),
}

# Movie Render Queue tiers. Request consoleVariables are applied on top and win.
RENDER_TIERS = {
    "preview": {
        "maxSpatialSamples": 1, "maxTemporalSamples": 4, "maxWarmUpFrames": 16,
        "cvars": {"r.Lumen.ScreenProbeGather.DownsampleFactor": 16, "r.VolumetricFog.GridPixelSize": 8},
    },
    "cinematic": {
        "cvars": {
            "r.ScreenPercentage": 100,
            "r.ViewDistanceScale": 10,
            "r.Lumen.TraceMeshSDFs": 1,
            "r.Lumen.ScreenProbeGather.DownsampleFactor": 8,
            "r.Lumen.Reflections.DownsampleFactor": 1,
            "r.Shadow.Virtual.SMRT.RayCountDirectional": 16,
            "r.Shadow.Virtual.SMRT.SamplesPerRayDirectional": 8,
            "r.Shadow.Virtual.SMRT.RayCountLocal": 16,
            "r.VolumetricFog.GridPixelSize": 4,
            "r.VolumetricFog.GridSizeZ": 128,
            "r.MotionBlurQuality": 4,
            "r.DepthOfFieldQuality": 4,
        },
    },
    "pathtracer": {
        "cvars": {"r.PathTracing.MaxBounces": 16, "r.PathTracing.SamplesPerPixel": 1},
    },
}


SKY_TO_SUN_RATIO = 0.15  # skylight on the ground relative to the sun's normal illuminance


def scene_ev100(lighting):
    """Exposure an incident light meter on the ground would pick: EV100 = log2(E / 2.5), where E is
    the sun's illuminance at its actual elevation (a low sun spreads its light thin) plus skylight.
    Noon (100 000 lux, 62 deg) meters EV 15.3, dawn (18 000 lux, 8 deg) EV 11.0, dusk (12 000 lux,
    6 deg) EV 10.3. The manifest's exposureCompensation (brighten, in stops) is subtracted and the
    result is clamped to Unreal's extended range."""
    sun = lighting.get("sun") or {}
    lux = max(_num(sun.get("intensityLux"), 10000.0), 0.01)
    elevation = math.radians(max(-_num(sun.get("pitch"), -45.0), 0.0))  # pitch is negative when the sun is up
    ground_lux = lux * (math.sin(elevation) + SKY_TO_SUN_RATIO)
    ev = math.log(ground_lux / 2.5, 2) - _num((lighting.get("postProcess") or {}).get("exposureCompensation"), 0.0)
    return min(max(ev, -6.0), 16.0)


def _apply_photoreal_post(settings, lighting):
    """Post-process overrides shared by every realm: Lumen everywhere, exposure anchored to the sun."""
    gi = getattr(getattr(unreal, "DynamicGlobalIlluminationMethod", None), "LUMEN", None)
    if gi is not None:
        _set(settings, "override_dynamic_global_illumination_method", True)
        _set(settings, "dynamic_global_illumination_method", gi)
    refl = getattr(getattr(unreal, "ReflectionMethod", None), "LUMEN", None)
    if refl is not None:
        _set(settings, "override_reflection_method", True)
        _set(settings, "reflection_method", refl)
    # The histogram may only nudge exposure around the metered value: a dark foreground can no
    # longer push the sky to white, nor a bright sky crush the ground to black.
    ev = scene_ev100(lighting)
    for prop, value in (("lumen_scene_lighting_quality", 2.0), ("lumen_scene_detail", 2.0),
                        ("lumen_final_gather_quality", 2.0), ("lumen_reflection_quality", 2.0),
                        ("lumen_scene_view_distance", 40000.0),
                        ("auto_exposure_bias", 0.0),
                        ("auto_exposure_min_brightness", ev - 2.0), ("auto_exposure_max_brightness", ev + 1.5),
                        ("motion_blur_amount", 0.5)):
        if _set(settings, prop, value):
            _set(settings, "override_" + prop, True)
    histogram = getattr(getattr(unreal, "AutoExposureMethod", None), "AEM_HISTOGRAM", None)
    if histogram is not None:
        _set(settings, "override_auto_exposure_method", True)
        _set(settings, "auto_exposure_method", histogram)


def _cvar_int(name, default=None):
    try:
        return int(unreal.SystemLibrary.get_console_variable_int_value(name))
    except Exception:
        return default


_RT_SUPPORT = []


def _hardware_ray_tracing():
    """The r.RayTracing cvars only reflect project settings. Whether the GPU/RHI can actually ray
    trace is decided at startup and is not exposed to Python in 5.4, but the renderer logs it."""
    if not _RT_SUPPORT:
        supported = _cvar_int("r.RayTracing", 0) == 1
        try:
            # The newest log is this session's (it is <Project>_2.log when the usual name is locked).
            log_dir = unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_log_dir())
            logs = [os.path.join(log_dir, n) for n in os.listdir(log_dir) if n.endswith(".log") and "-backup-" not in n]
            log_file = max(logs, key=os.path.getmtime)
            with open(log_file, "r", encoding="utf-8", errors="replace") as f:
                if "Ray tracing is disabled" in f.read(32 * 1024 * 1024):
                    supported = False
        except (OSError, AttributeError):
            pass
        _RT_SUPPORT.append(supported)
    return _RT_SUPPORT[0]


def photoreal_diagnostics():
    """Project settings that decide whether the photoreal path actually works on this machine."""
    return {
        "lumenGI": _cvar_int("r.DynamicGlobalIlluminationMethod") == 1,
        "lumenReflections": _cvar_int("r.ReflectionMethod") == 1,
        "virtualShadowMaps": _cvar_int("r.Shadow.Virtual.Enable") == 1,
        "meshDistanceFields": _cvar_int("r.GenerateMeshDistanceFields") == 1,
        "nanite": _cvar_int("r.Nanite") != 0,
        "hardwareRayTracing": _hardware_ray_tracing(),
    }


def _warn_photoreal_settings():
    diag = photoreal_diagnostics()
    if not diag["meshDistanceFields"]:
        log_warning("Project Settings > Rendering > 'Generate Mesh Distance Fields' is off; software Lumen "
                    "falls back to screen traces only and loses most of its GI and reflections")
    if not diag["virtualShadowMaps"]:
        log_warning("Virtual Shadow Maps are off (r.Shadow.Virtual.Enable=0); shadows will be soft and blurry")
    return diag


def _script_dir():
    try:
        return os.path.dirname(os.path.abspath(__file__))
    except NameError:
        return os.getcwd()


def _stable_index(key, n):
    return int(hashlib.sha256(key.encode("utf-8")).hexdigest()[:8], 16) % n


class PhotorealLibrary(object):
    """Scanned meshes and surfaces found in the project (Fab / Megascans), plus realm_assets.json overrides.

    realm_assets.json (next to this script, or at $PRIMORDIA_ASSETS_JSON) may contain:
      { "searchRoots": ["/Game"], "libraryFolders": ["Megascans", "Fab", "MyKit"],
        "meshes":   { "rock": ["/Game/.../SM_Rock_A", ...], "tree": [...] },
        "surfaces": { "arctic": "/Game/.../MI_Snow", "*": "/Game/.../MI_Ground" },
        "water": "/Game/.../MI_Water" }
    Listed assets take priority over discovered ones.
    """

    _cached = None
    _cached_at = 0.0
    CACHE_S = 30.0

    @classmethod
    def get(cls):
        now = time.time()
        if cls._cached is None or now - cls._cached_at > cls.CACHE_S:
            cls._cached = cls()
            cls._cached_at = now
        return cls._cached

    def __init__(self):
        self.config = self._load_config()
        self.meshes = dict((a, []) for a in MESH_KEYWORDS)
        self.surfaces = []  # (lower-case path, object path)
        self.water = []
        self.creatures = []  # (lower-case path, object path) of skeletal meshes
        self._loaded = {}
        hints = tuple(h.lower() for h in self.config.get("libraryFolders") or ())
        registry = unreal.AssetRegistryHelpers.get_asset_registry()
        for root in self.config.get("searchRoots") or ["/Game"]:
            for data in registry.get_assets_by_path(unreal.Name(root), recursive=True):
                path = str(data.package_name)
                low = path.lower()
                if low.startswith(LIBRARY_EXCLUDED_FOLDERS):
                    continue
                cls_name = _asset_class_name(data)
                # Marketplace creatures often land in their own pack folder, not under Fab/, so
                # skeletal meshes are indexed anywhere and matched by name instead.
                if cls_name == "SkeletalMesh":
                    if any(w in low for words in CREATURE_KEYWORDS.values() for w in words):
                        self.creatures.append((low, path))
                    continue
                if hints and not any(h in low for h in hints):
                    continue
                if cls_name == "StaticMesh":
                    for archetype, words in MESH_KEYWORDS.items():
                        if any(w in low for w in words):
                            self.meshes[archetype].append(path)
                            break
                elif cls_name in ("MaterialInstanceConstant", "Material"):
                    if "water" in low or "ocean" in low:
                        self.water.append(path)
                    elif "/3d" not in low and "decal" not in low:  # surfaces, not the materials of 3D scans
                        self.surfaces.append((low, path))
        for archetype, paths in (self.config.get("meshes") or {}).items():
            self.meshes.setdefault(archetype, [])
            self.meshes[archetype] = list(paths) + self.meshes[archetype]
        for archetype in self.meshes:
            self.meshes[archetype] = sorted(set(self.meshes[archetype]), key=self.meshes[archetype].index)
        self.surfaces.sort()
        self.water.sort()
        self.creatures.sort()

    def creature_for(self, entity):
        """A library creature for a manifest entity: the entity's own word first ("dragon" for
        Dragon_1), then its archetype's keywords; a stable choice per entity id."""
        word = re.sub(r"[^a-z]", "", str(entity.get("name") or "").split("_")[0].lower())
        configured = self.config.get("creatures") or {}
        groups = [list(configured.get(word) or []), list(configured.get(entity.get("archetype")) or [])]
        if word:
            groups.append([p for low, p in self.creatures if word in low.rsplit("/", 1)[-1]])
            groups.append([p for low, p in self.creatures if word in low])
        groups.append([p for low, p in self.creatures
                       if any(w in low for w in CREATURE_KEYWORDS.get(entity.get("archetype"), ()))])
        for paths in groups:
            if paths:
                mesh = self._load(paths[_stable_index(str(entity.get("id")), len(paths))], unreal.SkeletalMesh)
                if mesh is not None:
                    return mesh
        return None

    def _load_config(self):
        path = os.environ.get("PRIMORDIA_ASSETS_JSON") or os.path.join(_script_dir(), LIBRARY_CONFIG_NAME)
        if not os.path.isfile(path):
            return {}
        try:
            with open(path, "r", encoding="utf-8") as f:
                config = json.load(f)
            log("photoreal library config: %s" % path)
            return config if isinstance(config, dict) else {}
        except (OSError, ValueError) as e:
            log_warning("ignoring %s: %s" % (path, e))
            return {}

    def _load(self, path, cls):
        key = (path, cls)
        if key not in self._loaded:
            self._loaded[key] = _load_typed(path, cls)
        return self._loaded[key]

    def mesh_for(self, archetype, theme, seed):
        for candidate in (archetype,) + MESH_FALLBACK_ARCHETYPES.get(archetype, ()):
            paths = self.meshes.get(candidate) or []
            if paths:
                mesh = self._load(paths[_stable_index("%s/%s" % (theme, seed), len(paths))], unreal.StaticMesh)
                if mesh is not None:
                    return mesh
        return None

    def surface_for(self, theme):
        configured = self.config.get("surfaces") or {}
        for path in (configured.get(theme), configured.get("*")):
            if path:
                mat = self._load(path, unreal.MaterialInterface)
                if mat is not None:
                    return mat
        # Real surface materials (Megascans "Surfaces", landscape/terrain/ground folders) outrank
        # whatever else shares a word, such as a tree pack's bark material matching "forest".
        def surface_rank(low):
            return 0 if any(w in low for w in ("/surfaces/", "landscape", "terrain", "ground")) else 1

        ranked = sorted(self.surfaces, key=lambda s: (surface_rank(s[0]), s[0]))
        for word in SURFACE_KEYWORDS.get(theme, ("ground", "soil", "rock")):
            for low, path in ranked:
                if word in low:
                    mat = self._load(path, unreal.MaterialInterface)
                    if mat is not None:
                        return mat
        return None

    def water_material(self):
        for path in [self.config.get("water")] + self.water:
            if path:
                mat = self._load(path, unreal.MaterialInterface)
                if mat is not None:
                    return mat
        return None

    def summary(self):
        return {
            "meshes": dict((a, len(p)) for a, p in self.meshes.items()),
            "surfaces": len(self.surfaces),
            "water": len(self.water),
            "creatures": len(self.creatures),
        }


def _catmull_rom(p0, p1, p2, p3, t):
    return 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t)


def _upsample_heights(samples, res, factor):
    """Bicubic (Catmull-Rom) upsampling of a row-major res x res grid to (res-1)*factor+1 per side."""
    def at(i, j):
        return float(samples[min(max(j, 0), res - 1) * res + min(max(i, 0), res - 1)])

    n = (res - 1) * factor + 1
    rows = []
    for jj in range(n):
        fj = jj / float(factor)
        j = min(int(fj), res - 2)
        tj = fj - j
        row = []
        for ii in range(n):
            fi = ii / float(factor)
            i = min(int(fi), res - 2)
            ti = fi - i
            cols = [_catmull_rom(at(i - 1, j + dj), at(i, j + dj), at(i + 1, j + dj), at(i + 2, j + dj), ti)
                    for dj in (-1, 0, 1, 2)]
            row.append(_catmull_rom(cols[0], cols[1], cols[2], cols[3], tj))
        rows.append(row)
    return rows, n


# UE (x, y, z) -> OBJ axes. UE 5.4 Interchange imports OBJ as Z-up centimetres and only mirrors Y
# (right- to left-handed): a probe triangle at OBJ (100,0,0), (0,200,0), (0,0,300) imported with
# bounds x 0..100, y -200..0, z 0..300.
def _ue_to_obj(x, y, z):
    return (x, -y, z)


def _write_terrain_obj(path, heights, n, extent):
    half = extent / 2.0
    step = extent / float(n - 1)
    lines = ["# primordia terrain %dx%d, %.0f cm" % (n, n, extent)]
    for j in range(n):
        for i in range(n):
            lines.append("v %.2f %.2f %.2f" % _ue_to_obj(-half + i * step, -half + j * step, heights[j][i]))
    for j in range(n):
        for i in range(n):
            lines.append("vt %.5f %.5f" % ((-half + i * step) / TERRAIN_UV_TILE_CM, (-half + j * step) / TERRAIN_UV_TILE_CM))
    for j in range(n):
        for i in range(n):
            dzdx = (heights[j][min(i + 1, n - 1)] - heights[j][max(i - 1, 0)]) / (2 * step)
            dzdy = (heights[min(j + 1, n - 1)][i] - heights[max(j - 1, 0)][i]) / (2 * step)
            nx, ny, nz = -dzdx, -dzdy, 1.0
            length = math.sqrt(nx * nx + ny * ny + nz * nz)
            lines.append("vn %.5f %.5f %.5f" % _ue_to_obj(nx / length, ny / length, nz / length))
    for j in range(n - 1):
        for i in range(n - 1):
            a = j * n + i + 1
            b, c, d = a + 1, a + n, a + n + 1
            # Counter-clockwise seen from +Z in OBJ space (where y is mirrored), i.e. facing up.
            lines.append("f %d/%d/%d %d/%d/%d %d/%d/%d" % (a, a, a, d, d, d, b, b, b))
            lines.append("f %d/%d/%d %d/%d/%d %d/%d/%d" % (a, a, a, c, c, c, d, d, d))
    with open(path, "w", encoding="ascii") as f:
        f.write("\n".join(lines))
        f.write("\n")


CAMERA_CLEARANCE_CM = 200.0


def _terrain_record_path(map_path):
    saved = unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_saved_dir())
    name = re.sub(r"[^A-Za-z0-9_]", "_", map_path.split(".")[0].strip("/"))
    return os.path.join(saved, "Primordia", "Terrain", "%s.heights.json" % name)


def _record_terrain(map_path, terrain):
    """Remember the injected heightfield per map, so camera paths can be kept above ground later
    (even after an editor restart)."""
    path = _terrain_record_path(map_path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"resolution": terrain.get("resolution"), "extentCm": terrain.get("extentCm"),
                   "heightSamples": terrain.get("heightSamples")}, f)


def _ground_sampler(map_path):
    """Returns f(x, y) -> ground z in cm, or None where unknown."""
    try:
        with open(_terrain_record_path(map_path), "r", encoding="utf-8") as f:
            rec = json.load(f)
        res, extent, samples = int(rec["resolution"]), float(rec["extentCm"]), rec["heightSamples"]

        def bilinear(x, y):
            half = extent / 2.0
            fx = min(max((x + half) / extent * (res - 1), 0.0), res - 1.0)
            fy = min(max((y + half) / extent * (res - 1), 0.0), res - 1.0)
            i0, j0 = int(fx), int(fy)
            i1, j1 = min(i0 + 1, res - 1), min(j0 + 1, res - 1)
            tx, ty = fx - i0, fy - j0
            top = samples[j0 * res + i0] * (1 - tx) + samples[j0 * res + i1] * tx
            bottom = samples[j1 * res + i0] * (1 - tx) + samples[j1 * res + i1] * tx
            return top * (1 - ty) + bottom * ty

        return bilinear
    except (OSError, ValueError, KeyError, TypeError):
        pass

    world = _editor_world()

    def trace(x, y):
        try:
            hit = unreal.SystemLibrary.line_trace_single(
                world, unreal.Vector(x, y, 1.0e6), unreal.Vector(x, y, -1.0e6),
                unreal.TraceTypeQuery.TRACE_TYPE_QUERY1, True, [], unreal.DrawDebugTrace.NONE, True)
            return float(hit.to_tuple()[4].z) if hit is not None else None
        except Exception:
            return None

    return trace


def _ground_clearance_lift(ground, a, b, samples=16):
    """How far to raise a straight camera move a->b so every point stays CAMERA_CLEARANCE_CM above ground."""
    if ground is None:
        return 0.0
    lift = 0.0
    for k in range(samples + 1):
        t = k / float(samples)
        x, y, z = (a[i] + (b[i] - a[i]) * t for i in range(3))
        g = ground(x, y)
        if g is not None:
            lift = max(lift, g + CAMERA_CLEARANCE_CM - z)
    return lift


def _build_terrain(actors, terrain, manifest_id, material, tag_base):
    res = int(terrain.get("resolution") or 0)
    samples = terrain.get("heightSamples") or []
    extent = float(terrain.get("extentCm") or 20000)
    if res < 2 or len(samples) != res * res:
        raise CommandError("terrain.heightSamples must hold resolution^2 values")
    n = (res - 1) * TERRAIN_UPSAMPLE + 1

    # Manifests are deterministic, so a terrain already built for this manifestId is reused.
    name = "SM_Terrain_%s" % re.sub(r"[^A-Za-z0-9_]", "_", manifest_id)
    mesh = _load_typed("%s/%s" % (GENERATED_FOLDER, name), unreal.StaticMesh)
    reused = mesh is not None
    if not reused:
        heights, n = _upsample_heights(samples, res, TERRAIN_UPSAMPLE)
        out_dir = os.path.join(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_saved_dir()), "Primordia", "Terrain")
        os.makedirs(out_dir, exist_ok=True)
        obj_path = os.path.join(out_dir, name + ".obj")
        _write_terrain_obj(obj_path, heights, n, extent)

        task = unreal.AssetImportTask()
        task.set_editor_property("filename", obj_path)
        task.set_editor_property("destination_path", GENERATED_FOLDER)
        task.set_editor_property("destination_name", name)
        task.set_editor_property("automated", True)
        task.set_editor_property("replace_existing", True)
        # Not saved here: saving waits for the Nanite and distance-field builds (most of a minute
        # on small machines), which would outlast the dispatcher's ack timeout. mrq.queue_render
        # saves dirty packages before rendering, and the builds finish in the background meanwhile.
        task.set_editor_property("save", False)
        unreal.AssetToolsHelpers.get_asset_tools().import_asset_tasks([task])
        mesh = _load_typed("%s/%s" % (GENERATED_FOLDER, name), unreal.StaticMesh)
        if mesh is None:
            raise CommandError("terrain import produced no static mesh (see the Output Log)")
        # Deliberately not Nanite: at 64k triangles it buys nothing visible, and switching it on
        # after import forces a synchronous rebuild including the Lumen distance field (20+ s on
        # small machines). Left alone, that build finishes in the background.

    # Interchange may treat OBJ units as metres; rescale so the mesh spans the realm extent.
    box = mesh.get_bounding_box()
    size_x = float(box.max.x - box.min.x)
    scale = extent / size_x if size_x > 0 else 1.0
    if abs(scale - 1.0) < 0.01:
        scale = 1.0
    actor = _spawn(actors, unreal.StaticMeshActor, {"scale": {"x": scale, "y": scale, "z": scale}}, "Terrain",
                   OUTLINER_FOLDER, tag_base + [TAG_ID_PREFIX + "terrain"])
    comp = actor.get_component_by_class(unreal.StaticMeshComponent)
    comp.set_static_mesh(mesh)
    if material is not None:
        comp.set_material(0, material)
    return {
        "mesh": "%s/%s" % (GENERATED_FOLDER, name),
        "vertices": n * n,
        "reused": reused,
        "material": material.get_path_name() if material is not None else None,
        "importScale": scale,
        "boundsZ": [round(float(box.min.z) * scale, 1), round(float(box.max.z) * scale, 1)],
    }


# ---------------------------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------------------------


def stop_active():
    active = getattr(sys, _ACTIVE_ATTR, None)
    if active is not None:
        active.stop()
        setattr(sys, _ACTIVE_ATTR, None)


def start_from_env():
    stop_active()  # re-running the script replaces the previous listener instead of fighting it for the port
    listener = PrimordiaUdpListener(
        port=int(os.environ.get("UE_PORT") or DEFAULT_PORT),
        bind_host=os.environ.get("UE_BIND") or "127.0.0.1",
        secret=os.environ.get("UE_SECRET") or "",
    )
    listener.start()
    setattr(sys, _ACTIVE_ATTR, listener)
    return listener


def main(argv):
    if "--stop" in argv:
        stop_active()
        return
    listener = start_from_env()
    if unreal is None:
        try:
            listener.run_forever()
        except KeyboardInterrupt:
            listener.stop()


if __name__ == "__main__":
    main(sys.argv[1:])
