# Unreal listener (`primordia.ue/1`)

`PrimordiaUdpListener.py` runs inside the Unreal Editor and answers
[`MoviePipelineDispatcher.ts`](../MoviePipelineDispatcher.ts). Without it, the `unreal` stage of
`master-orchestrator.ts` times out.

## Requirements (UE 5.4)

In **Edit → Plugins**, enable these plugins, then restart the editor:

| Plugin | Used for |
| --- | --- |
| **Python Editor Script Plugin** | running the script and the `unreal` module |
| **Movie Render Queue** | `mrq.queue_render` (EXR/PNG output, AA, warm-up, cvars) |
| **Sequencer Scripting** | `cinematic.build_sequence` (LevelSequence, camera cuts, keys) |
| Editor Scripting Utilities | editor asset/level helpers |

FBX import uses the built-in FBX importer (`AssetImportTask` and `FbxImportUI`). The terrain is
imported as OBJ through Interchange, which is on by default in 5.4.

## Photoreal look

Realms are built to look photographic with the same features UE5's photoreal demos use. None of
them needs ray-tracing hardware, so they work on integrated GPUs:

- **Lumen** global illumination and reflections, forced on by an unbound post-process volume.
- **Virtual Shadow Maps** with a physically sized sun disc, for sharp contact shadows and soft penumbrae.
- **Terrain**, built from the manifest heightfield as a 253×253 mesh. Its Lumen distance field builds in the background.
- **Sky and air:** SkyAtmosphere, volumetric clouds, and volumetric height fog for sun shafts and aerial depth. RealmParser fog densities are scaled by 0.3 to suit Unreal at realm scale.
- **Metered exposure:** the scene is exposed the way a light meter on the ground would read it.
  - It uses EV100 = log2(E / 2.5), where E is the sun's illuminance at its actual elevation plus skylight.
  - The manifest's exposure compensation is subtracted. Noon meters EV 15.3, dawn 10.4 and dusk 9.5.
  - Auto exposure may only move −2/+1.5 stops from that value, so a dark foreground can't blow out the sky.
- **Camera clearance:** camera moves are lifted so they stay at least 2 m above the terrain along their whole path. RealmParser places cameras without checking ground height. The sequence result reports any lift in `camerasRaisedCm`.

Set these in **Project Settings → Rendering**. The listener logs a warning at startup for any that are off,
and `system.ping` reports them under `photoreal`:

| Setting | Value |
| --- | --- |
| Dynamic Global Illumination Method | Lumen |
| Reflection Method | Lumen |
| Shadow Map Method | Virtual Shadow Maps |
| Generate Mesh Distance Fields | on (software Lumen needs it) |
| Extend default luminance range in Auto Exposure settings | on |

**Scanned assets** make the biggest difference. The listener uses scanned meshes and materials
instead of grey shapes, picked in this order:

1. The manifest's own asset path, if that asset exists in the project.
2. Assets found automatically anywhere under `/Game`, except `/Game/Primordia`, `StarterContent`, `Developers` and `Collections`. Fab installs UE-format packs such as Project Nature into their own folders, so the scan isn't limited to `Fab/`.
   - Meshes are sorted by name into realm archetypes (rock, cliff, tree, pine, ruin, pillar, grass, fern, …).
   - Surface materials are picked per theme: snow for arctic, sand for desert, forest floor for dark-fantasy, and so on. Materials in Megascans `Surfaces` folders, or in landscape, terrain and ground folders, rank first.
   - Each mesh id always maps to the same variant, so re-injecting a realm gives the same result.
3. `realm_assets.json`, placed next to the script or named by `$PRIMORDIA_ASSETS_JSON`. Use it to pin assets, or set `libraryFolders` to limit the scan to certain folders:

   ```json
   { "libraryFolders": ["Megascans", "Fab", "MyKit"],
     "meshes":   { "rock": ["/Game/Fab/Megascans/3D/Rock_A/SM_Rock_A"] },
     "surfaces": { "arctic": "/Game/Fab/Megascans/Surfaces/Snow/MI_Snow", "*": "/Game/.../MI_Ground" },
     "water": "/Game/.../MI_Water" }
   ```

4. An `/Engine/BasicShapes` placeholder. This is not photoreal.

**Creatures** follow the same idea:

- **Fab creature, if the project has one.** The listener looks for a skeletal mesh anywhere under `/Game` (outside `/Game/Primordia/`).
  - It matches by the entity's word first (`dragon` for an entity named `Dragon_1`), then by its archetype's keywords (`dragon`, `wyrm`, `wyvern`, … for serpents).
  - The creature is scaled to the manifest's body length (serpents) or height (everything else).
  - It's animated with the clip on its skeleton that looks most like an idle (`idle`, `breath`, `rest`; clips like `death` or `attack` are skipped).
  - `realm_assets.json` can pin creatures with `"creatures": { "dragon": ["/Game/…/SK_Dragon"] }`.
  - The inject result's `entitySources` shows which mesh each entity got.
- **Otherwise, the Blender-generated character.** When the generator baked skin textures next to the FBX (`<stem>_BaseColor.png`, `_Normal.png`, `_ORM.png`), `realm.import_assets` imports them and builds an `M_<name>_Skin` PBR material. It assigns that material to every slot except the eyes.

`realm.import_assets` skips an FBX whose SHA-256 (plus the import-settings revision) matches the
last import. When the FBX has changed, it first deletes that character's old Unreal assets: its
animations, mesh, physics asset, skeleton, skin textures and material. Re-importing over an old
Skeleton merges the new bones into it, and the stale reference pose then distorts every animation. The `meshSources` count in the inject result shows how many meshes ended up as placeholders.

To get scanned content, open **Window → Fab** in UE 5.4 and add assets to the project.
[STARTER_ASSETS.md](STARTER_ASSETS.md) lists 32 that are free under every licence and work in 5.4.
Many Megascans listings that show as "Free" are free only under the UEFN licence.
They import under `/Game/Fab/…` and are picked up the next time a manifest is injected; you don't
need to restart.

**Render quality tiers.** Set `quality` in the `mrq.queue_render` args, or `PRIMORDIA_RENDER_QUALITY` in the editor's environment:

| Tier | What it does | Hardware |
| --- | --- | --- |
| `cinematic` (default) | Epic scalability, LOD 0, texture streaming off, high-quality Lumen/VSM/volumetric-fog cvars | any UE5 GPU, including integrated |
| `preview` | caps samples at 1×4 and warm-up at 16 frames for quick looks | any |
| `pathtracer` | Movie Render Queue Path Tracer pass | needs hardware ray tracing; refused otherwise |

The request's own `consoleVariables` are applied last, so they override the tier.

## Launch

Set the environment before you start the editor. Use the same values as the orchestrator:

| Variable | Default | Notes |
| --- | --- | --- |
| `UE_PORT` | `7790` | the port the dispatcher sends to |
| `UE_BIND` | `127.0.0.1` | use `0.0.0.0` only when the orchestrator runs on another machine |
| `UE_SECRET` | *(empty)* | when set, datagrams are HMAC-SHA256 signed and verified. It must match the orchestrator's `UE_SECRET` |

To run it in a session that is already open, switch the Output Log input from `Cmd` to `Python` and run:

```
py "C:/path/to/moneyplughub/src/pipelines/movie/unreal/PrimordiaUdpListener.py"
```

To start it together with the editor, use `-ExecCmds`:

```bash
UnrealEditor.exe "C:/Projects/MyProject/MyProject.uproject" -ExecCmds="py C:/path/to/PrimordiaUdpListener.py"
```

Don't use `-ExecutePythonScript`. In UE 5.4 it sends `QUIT_EDITOR` as soon as the script returns, so
the editor closes a few seconds after the listener starts.

To start it every time the project opens, create `Content/Python/init_unreal.py` in the project. The
editor runs that file automatically at startup:

```python
import sys
sys.path.insert(0, r"C:/path/to/moneyplughub/src/pipelines/movie/unreal")
import PrimordiaUdpListener
PrimordiaUdpListener.start_from_env()
```

Unreal can't load or save maps and assets during Play-in-Editor. While you're playing in the editor,
`realm.*` and `cinematic.*` commands are refused with a message saying so, and queued renders wait
until the play session ends.

Keep the Movie Render Queue preview window open during a render. Closing it, or pressing Escape in it,
ends the play session; the job then fails with `render.failed`.

The listener reads datagrams from a Slate post-tick callback, so the editor stays responsive between
commands. Running the script again replaces the running listener. To stop it, run
`py ".../PrimordiaUdpListener.py" --stop`.

Commands run on the game thread when they arrive, so the editor pauses briefly during each FBX
import or manifest injection. Measured on a Ryzen 3 4300U laptop with integrated graphics:

| Command | First time | Repeat |
| --- | --- | --- |
| `realm.import_assets` | 20–48 s | 0.5 s (an FBX with the same SHA-256 is skipped) |
| `realm.inject_manifest`, new terrain, editor just started | 27 s (includes loading the map) | — |
| `realm.inject_manifest`, terrain already built | 1.4–14 s | 1.4–14 s (the terrain mesh is reused per `manifestId`) |
| render, 36 frames at 960×540, `cinematic` | about 2 min including warm-up | — |

The orchestrator's ack timeout is 30 s. If a first import runs over it, the retry reuses the same
`idempotencyKey` and is answered from cache as soon as the original finishes, so the run recovers.

The first editor launch on a new machine compiles shaders for about 40 minutes before the listener
starts. Later launches take about 1 minute.
`realm.*` and `cinematic.*` commands are refused while a render is running.
`mrq.queue_render` acks immediately. The render then runs in PIE and sends `render.progress`
about once a second, and finally `render.complete` or `render.failed`.

## What each command does

- **system.ping**: returns the engine version, the project name and the active render job.
- **realm.import_assets**: imports each FBX as a skeletal mesh with its animations, a physics asset and a skeleton, into `destinationPath`. Existing assets are replaced.
- **realm.inject_manifest**: loads `mapPath`, or creates the map if it does not exist. It removes actors from earlier injections (tag `primordia.realm`) and then spawns:
  - a terrain mesh built from `terrain.heightSamples`, upsampled bicubically by 4× and imported as OBJ;
  - a StaticMeshActor for each entry in `meshes[]`, chosen as described in [Photoreal look](#photoreal-look);
  - the sun, SkyAtmosphere, volumetric clouds, sky light, volumetric height fog, Lumen post-process volume and accent lights;
  - a water plane;
  - a SkeletalMeshActor for each entity.

  It then saves the map. The result includes `meshSources`, `terrain`, `photorealLibrary` and `missingAssets`.
- **cinematic.build_sequence**: rebuilds the LevelSequence at `sequencePath`. Each shot gets a spawnable CineCameraActor with:
  - start and end transform keys;
  - focal length and aperture;
  - manual focus at the distance to `focusTargetId`.

  Each shot also gets a camera-cut section. Every animated entity is bound with its imported `*_IdleLoop` animation, looped over the whole sequence.
- **mrq.queue_render**: renders with the Movie Render Queue PIE executor, using the deferred pass (or the Path Tracer pass for that tier) and EXR or PNG output. It uses your resolution, frame rate, spatial/temporal samples, warm-up frames and console variables, layered on top of the quality tier. Numeric cvars are set as cvars. String values are sent as start console commands.

Each command id gets exactly one ack. Chunks whose id was already seen are dropped. A command repeated
with the same `idempotencyKey` gets the cached result back and does not run again. A repeated
`mrq.queue_render` returns the original `jobId` and resends that job's final event.

## Testing without Unreal

`python PrimordiaUdpListener.py` runs the same transport in a blocking loop outside the editor. It
answers `system.ping` and sends an error ack for every other command, which is enough to check
chunking, signing and acks from the TypeScript side.

## Known gaps

- The terrain is a single static mesh, not a Landscape. Unreal's Python API in 5.4 can't create Landscape components. The mesh has no layer painting and no grass, so it uses one surface material.
- A generated terrain is reused for as long as `/Game/Primordia/Realm/Generated/SM_Terrain_<manifestId>` exists. Delete that asset to force a rebuild.
- Blender-generated creatures are procedural. Dragons now have a continuous body, horns, spines, clawed legs and folded wings, with a baked scale skin. They still won't match a sculpted Fab creature, which the listener prefers whenever one is in the project.
- The skin bake needs Blender with a working Cycles. Without it, the generator keeps the new body and rig but uses a flat material.
- Without scanned assets in the project, realms fall back to grey engine shapes. The lighting is still physically based, but the result won't look photographic.
