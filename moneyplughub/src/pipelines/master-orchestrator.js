/**
 * master-orchestrator — Text Prompt -> Realm Manifest -> Blender Characters ->
 * Unreal Spatial Injection -> Movie Render Queue -> DaVinci Resolve Post.
 *
 * Every stage runs through MoneyPlugHubEngine, so each step is depth-bounded (≤12),
 * retried with exponential backoff (budget 3), idempotency-keyed and traced to ./traces/.
 *
 * CLI:
 *   node dist/pipelines/master-orchestrator.js --prompt "a moonlit ruined temple guarded by a wyrm" \
 *     --theme dark-fantasy --density 0.6 [--stages realm,blender,unreal,resolve] [--resume]
 *
 * Environment overrides: BLENDER_PATH, PYTHON_PATH, UE_HOST, UE_PORT, UE_SECRET, UE_MAP,
 * MPH_SCRIPTS_ROOT, MPH_OUT_DIR, MPH_TRACES_DIR.
 */
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { MoneyPlugHubEngine, NonRetryableError, serializeError, } from "../engine/MoneyPlugHubEngine.js";
import { MoviePipelineDispatcher, UnrealDispatchError, } from "./movie/MoviePipelineDispatcher.js";
import { REALM_THEMES, RealmParser, RealmParseError, } from "./text-to-realm/RealmParser.js";
/* ------------------------------------------------------------------------- */
/* Types                                                                      */
/* ------------------------------------------------------------------------- */
export const STAGES = ["realm", "blender", "unreal", "resolve"];
/* ------------------------------------------------------------------------- */
/* Subprocess runner                                                          */
/* ------------------------------------------------------------------------- */
const RESULT_PREFIX = "PRIMORDIA_RESULT ";
export async function runScript(executable, args, options) {
    return new Promise((resolve, reject) => {
        const child = spawn(executable, args, {
            cwd: options.cwd,
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        let resultLine = null;
        let settled = false;
        const keepTail = (s) => (s.length > 64000 ? s.slice(-64000) : s);
        const timer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            child.kill("SIGKILL");
            reject(new Error(`${options.label}: timed out after ${options.timeoutMs}ms`));
        }, options.timeoutMs);
        let lineBuffer = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
            stdout = keepTail(stdout + chunk);
            lineBuffer += chunk;
            const lines = lineBuffer.split(/\r?\n/);
            lineBuffer = lines.pop() ?? "";
            for (const line of lines) {
                if (line.startsWith(RESULT_PREFIX))
                    resultLine = line.slice(RESULT_PREFIX.length);
                else if (line.trim() !== "")
                    options.onLine?.(line);
            }
        });
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => {
            stderr = keepTail(stderr + chunk);
        });
        child.on("error", (error) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            const message = `${options.label}: failed to start "${executable}": ${error.message}`;
            // A missing binary will not appear on retry.
            reject(error.code === "ENOENT" || error.code === "EACCES" ? new NonRetryableError(message) : new Error(message));
        });
        child.on("close", (code) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            if (lineBuffer.startsWith(RESULT_PREFIX))
                resultLine = lineBuffer.slice(RESULT_PREFIX.length);
            const exitCode = code ?? -1;
            const tails = { stdoutTail: stdout.slice(-4000), stderrTail: stderr.slice(-4000) };
            if (resultLine === null) {
                reject(new Error(`${options.label}: exited ${exitCode} without a result line\n${tails.stderrTail || tails.stdoutTail}`));
                return;
            }
            let parsed;
            try {
                parsed = JSON.parse(resultLine);
            }
            catch (error) {
                reject(new Error(`${options.label}: unparseable result line: ${error.message}`));
                return;
            }
            if (!parsed.ok || exitCode !== 0) {
                reject(new Error(`${options.label}: ${parsed.error ?? `exit ${exitCode}`}\n${tails.stderrTail}`));
                return;
            }
            resolve({ result: parsed, exitCode, ...tails });
        });
    });
}
/* ------------------------------------------------------------------------- */
/* Orchestrator                                                               */
/* ------------------------------------------------------------------------- */
export class MasterOrchestrator {
    config;
    engine;
    parser = new RealmParser();
    log;
    constructor(config, logger) {
        this.config = config;
        this.log = logger ?? ((line) => process.stderr.write(`${line}\n`));
        this.engine = new MoneyPlugHubEngine({
            tracesDir: config.tracesDir,
            persistLedger: config.resume,
            logger: this.log,
        });
    }
    async run() {
        const cfg = this.config;
        const summary = {
            schema: "primordia.run-summary/1",
            status: "failed",
            manifestId: null,
            stages: cfg.stages,
            startedAt: new Date().toISOString(),
            finishedAt: "",
            outDir: path.resolve(cfg.outDir),
            manifestPath: null,
            characters: [],
            unreal: null,
            resolve: null,
            error: null,
        };
        try {
            await this.engine.execute({
                target: "orchestrator",
                action: "run",
                payload: {
                    prompt: cfg.prompt,
                    theme: cfg.theme,
                    density: cfg.density,
                    seedSalt: cfg.seedSalt,
                    stages: cfg.stages,
                    // The root run is never deduplicated; with --resume, completed child stages are.
                    nonce: summary.startedAt,
                },
                // Stage-level retries live in each child; never re-run the whole pipeline.
                retryable: () => false,
                run: async (ctx) => {
                    const manifest = await this.stageRealm(ctx);
                    summary.manifestId = manifest.manifestId;
                    const runDir = path.resolve(cfg.outDir, manifest.manifestId);
                    summary.outDir = runDir;
                    summary.manifestPath = path.join(runDir, "manifest.json");
                    if (cfg.stages.includes("blender")) {
                        summary.characters = await this.stageBlender(ctx, manifest, runDir);
                    }
                    let framesDir = cfg.resolve.framesDir ? path.resolve(cfg.resolve.framesDir) : null;
                    if (cfg.stages.includes("unreal")) {
                        summary.unreal = await this.stageUnreal(ctx, manifest, summary.characters, runDir);
                        framesDir = summary.unreal.render.outputDirectory;
                    }
                    if (cfg.stages.includes("resolve")) {
                        if (!framesDir) {
                            throw new NonRetryableError("resolve stage needs frames: enable the unreal stage or pass --frames-dir");
                        }
                        summary.resolve = await this.stageResolve(ctx, manifest, framesDir, runDir);
                    }
                    return { manifestId: manifest.manifestId };
                },
            });
            summary.status = "success";
        }
        catch (error) {
            summary.error = serializeError(error);
            this.log(`[orchestrator] FAILED: ${summary.error.message}`);
        }
        finally {
            summary.finishedAt = new Date().toISOString();
            await this.engine.drain();
            await writeJson(path.join(summary.outDir, "run-summary.json"), summary).catch((error) => this.log(`[orchestrator] could not write run summary: ${serializeError(error).message}`));
        }
        return summary;
    }
    /* ---------------- Stage 1: Text -> Realm manifest ---------------- */
    async stageRealm(ctx) {
        const cfg = this.config;
        const request = { prompt: cfg.prompt, theme: cfg.theme, density: cfg.density, seedSalt: cfg.seedSalt };
        const manifest = await ctx.dispatch({
            target: "realm",
            action: "parse",
            payload: request,
            retryable: (error) => !(error instanceof RealmParseError),
            run: async () => this.parser.parse(request),
        });
        const runDir = path.resolve(cfg.outDir, manifest.manifestId);
        await writeJson(path.join(runDir, "manifest.json"), manifest);
        this.log(`[realm] ${manifest.manifestId}: ${manifest.meshes.length} meshes, ${manifest.entities.length} entities, ` +
            `${manifest.lighting.timeOfDay} lighting`);
        return manifest;
    }
    /* ---------------- Stage 2: Blender characters ---------------- */
    async stageBlender(ctx, manifest, runDir) {
        const cfg = this.config;
        const script = path.join(cfg.scriptsRoot, "blender", "BlenderCharacterGenerator.py");
        await assertFile(script, "Blender generator script");
        const charDir = path.join(runDir, "characters");
        await fs.mkdir(charDir, { recursive: true });
        // Sequential: each Blender instance is memory-hungry and the voxel remesh is CPU-bound.
        const builds = [];
        for (const entity of manifest.entities) {
            const build = await ctx.dispatch({
                target: "blender",
                action: "generate-character",
                payload: { entity, fps: cfg.fps, script: path.basename(script) },
                run: async (child) => {
                    const specPath = path.join(charDir, `${entity.fbxName}.spec.json`);
                    const fbxPath = path.join(charDir, `${entity.fbxName}.fbx`);
                    await writeJson(specPath, entity);
                    child.note("blender-start", { entity: entity.id, attempt: child.attempt });
                    const { result } = await runScript(cfg.blender.executable, [
                        "--background",
                        "--factory-startup",
                        "--python-exit-code",
                        "1",
                        "--python",
                        script,
                        "--",
                        "--spec",
                        specPath,
                        "--out",
                        fbxPath,
                        "--fps",
                        String(cfg.fps),
                        "--report",
                        path.join(charDir, `${entity.fbxName}.report.json`),
                    ], { timeoutMs: cfg.blender.timeoutMs, label: `blender[${entity.id}]` });
                    await assertFile(result.fbxPath, `FBX for ${entity.id}`);
                    return { ...result, unrealAssetPath: entity.unrealAssetPath };
                },
            });
            this.log(`[blender] ${build.name}: ${build.faces} faces, bones=${build.bones.join(",")}, ${build.weighting.method}`);
            builds.push(build);
        }
        return builds;
    }
    /* ---------------- Stage 3+4: Unreal injection + Movie Render Queue ---------------- */
    async stageUnreal(ctx, manifest, characters, runDir) {
        const cfg = this.config;
        const ue = cfg.unreal;
        const dispatcher = new MoviePipelineDispatcher({
            host: ue.host,
            port: ue.port,
            sharedSecret: ue.sharedSecret,
            ackTimeoutMs: ue.ackTimeoutMs,
            logger: this.log,
        });
        await dispatcher.connect();
        const retryUe = (error) => !(error instanceof UnrealDispatchError && error.remote);
        try {
            await ctx.dispatch({
                target: "unreal",
                action: "ping",
                payload: { host: ue.host, port: ue.port, at: Date.now() },
                run: async () => (await dispatcher.ping()).result,
            });
            let imported = [];
            if (characters.length > 0) {
                const assets = characters.map((c) => ({
                    entityId: c.entityId,
                    fbxPath: path.resolve(c.fbxPath),
                    destinationPath: c.unrealAssetPath,
                    skeletal: true,
                    importAnimations: true,
                }));
                imported = await ctx.dispatch({
                    target: "unreal",
                    action: "import-assets",
                    payload: { assets },
                    retryable: retryUe,
                    run: async (child) => (await dispatcher.importAssets(assets, child.idempotencyKey)).result.imported,
                });
            }
            const injected = await ctx.dispatch({
                target: "unreal",
                action: "inject-manifest",
                payload: { manifestId: manifest.manifestId, seed: manifest.seed, mapPath: ue.mapPath },
                retryable: retryUe,
                run: async (child) => (await dispatcher.injectManifest(manifest, ue.mapPath, child.idempotencyKey)).result,
            });
            this.log(`[unreal] spawned ${injected.spawnedActors} actors into ${injected.mapPath}`);
            const sequencePath = `${ue.sequencePath}/LS_${manifest.manifestId}`;
            const animatedEntities = manifest.entities
                .filter((e) => characters.some((c) => c.entityId === e.id))
                .map((e) => ({ id: e.id, unrealAssetPath: e.unrealAssetPath }));
            const cinematic = await ctx.dispatch({
                target: "unreal",
                action: "build-cinematic",
                payload: { manifestId: manifest.manifestId, sequencePath, fps: manifest.cinematic.fps },
                retryable: retryUe,
                run: async (child) => (await dispatcher.buildCinematic({
                    sequencePath,
                    mapPath: ue.mapPath,
                    fps: cfg.fps,
                    shots: manifest.cinematic.shots,
                    animatedEntities,
                }, child.idempotencyKey)).result,
            });
            this.log(`[unreal] sequence ${cinematic.sequencePath} (${cinematic.frameCount} frames)`);
            const outputDirectory = path.join(runDir, "frames");
            await fs.mkdir(outputDirectory, { recursive: true });
            const renderRequest = {
                jobName: `Realm_${manifest.manifestId}`,
                sequencePath: cinematic.sequencePath,
                mapPath: ue.mapPath,
                outputDirectory,
                fileNameFormat: "{sequence_name}.{frame_number}",
                resolution: cfg.resolution,
                fps: cfg.fps,
                format: ue.format,
                spatialSamples: 8,
                temporalSamples: 4,
                warmUpFrames: 32,
                consoleVariables: { "r.MotionBlurQuality": 4, "r.DepthOfFieldQuality": 4, "r.Tonemapper.Sharpen": 0.5 },
            };
            const render = await ctx.dispatch({
                target: "unreal",
                action: "movie-render-queue",
                payload: renderRequest,
                retryable: retryUe,
                run: async (child) => {
                    const queued = await dispatcher.queueRender(renderRequest, child.idempotencyKey);
                    child.note("mrq-queued", { jobId: queued.result.jobId });
                    let lastBucket = -1;
                    return dispatcher.awaitRender(queued.result.jobId, ue.renderTimeoutMs, (p) => {
                        const bucket = Math.floor(p.percent / 10);
                        if (bucket !== lastBucket) {
                            lastBucket = bucket;
                            this.log(`[unreal] render ${p.jobId} ${p.percent.toFixed(0)}%`);
                        }
                    });
                },
            });
            this.log(`[unreal] render complete: ${render.frameCount} frames -> ${render.outputDirectory}`);
            return { imported, spawnedActors: injected.spawnedActors, sequencePath: cinematic.sequencePath, render };
        }
        finally {
            await dispatcher.close();
        }
    }
    /* ---------------- Stage 5: DaVinci Resolve post ---------------- */
    async stageResolve(ctx, manifest, framesDir, runDir) {
        const cfg = this.config;
        const script = path.join(cfg.scriptsRoot, "post", "ResolveEditorBridge.py");
        await assertFile(script, "Resolve bridge script");
        const outDir = path.join(runDir, "delivery");
        const args = [
            script,
            "--frames-dir",
            framesDir,
            "--out-dir",
            outDir,
            "--project",
            `Realm_${manifest.manifestId}`,
            "--look",
            cfg.resolve.look,
            "--codec",
            cfg.resolve.codec,
            "--fps",
            String(cfg.fps),
            "--width",
            String(cfg.resolution.width),
            "--height",
            String(cfg.resolution.height),
            "--timeout",
            String(Math.ceil(cfg.resolve.timeoutMs / 1000)),
        ];
        if (cfg.resolve.lut)
            args.push("--lut", path.resolve(cfg.resolve.lut));
        if (cfg.resolve.drx)
            args.push("--drx", path.resolve(cfg.resolve.drx));
        const delivery = await ctx.dispatch({
            target: "resolve",
            action: "post-process",
            payload: { manifestId: manifest.manifestId, framesDir, look: cfg.resolve.look, codec: cfg.resolve.codec, lut: cfg.resolve.lut, drx: cfg.resolve.drx },
            run: async () => (await runScript(cfg.python.executable, args, {
                timeoutMs: cfg.resolve.timeoutMs + 120000,
                label: "resolve",
                onLine: (line) => this.log(`[resolve] ${line}`),
            })).result,
        });
        this.log(`[resolve] delivered ${delivery.delivery.path} (${delivery.delivery.bytes} bytes)`);
        return delivery;
    }
}
/* ------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* ------------------------------------------------------------------------- */
async function writeJson(filePath, value) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await fs.rename(tmp, filePath);
}
async function assertFile(filePath, label) {
    try {
        const stat = await fs.stat(filePath);
        if (!stat.isFile() || stat.size === 0)
            throw new Error("empty or not a file");
    }
    catch (error) {
        throw new NonRetryableError(`${label} missing at ${filePath}: ${error.message}`);
    }
}
function numberArg(value, fallback, name) {
    if (value === undefined)
        return fallback;
    const n = Number(value);
    if (!Number.isFinite(n))
        throw new Error(`--${name} must be a number (got "${value}")`);
    return n;
}
export function configFromArgv(argv, env = process.env) {
    const { values } = parseArgs({
        args: argv,
        strict: true,
        options: {
            prompt: { type: "string" },
            theme: { type: "string", default: "dark-fantasy" },
            density: { type: "string", default: "0.5" },
            seed: { type: "string", default: "" },
            stages: { type: "string", default: STAGES.join(",") },
            out: { type: "string" },
            traces: { type: "string" },
            "scripts-root": { type: "string" },
            resume: { type: "boolean", default: false },
            fps: { type: "string", default: "60" },
            width: { type: "string", default: "3840" },
            height: { type: "string", default: "2160" },
            blender: { type: "string" },
            python: { type: "string" },
            "ue-host": { type: "string" },
            "ue-port": { type: "string" },
            "ue-map": { type: "string" },
            "ue-format": { type: "string", default: "exr" },
            "render-timeout-min": { type: "string", default: "240" },
            look: { type: "string", default: "aaa-teal-orange" },
            codec: { type: "string", default: "prores-hq" },
            lut: { type: "string" },
            drx: { type: "string" },
            "frames-dir": { type: "string" },
            help: { type: "boolean", default: false },
        },
    });
    if (values.help) {
        process.stdout.write("master-orchestrator --prompt <text> [--theme " + REALM_THEMES.join("|") + "] [--density 0..1]\n" +
            "  [--stages realm,blender,unreal,resolve] [--resume] [--seed salt] [--out ./out] [--traces ./traces]\n" +
            "  [--blender path] [--python path] [--ue-host 127.0.0.1] [--ue-port 7790] [--ue-map /Game/Maps/Realm]\n" +
            "  [--look aaa-teal-orange|aaa-noir|aaa-natural|aaa-bleach-bypass|aaa-ember] [--codec prores-hq|h265|h264]\n" +
            "  [--lut file.cube] [--drx grade.drx] [--frames-dir dir]\n");
        process.exit(0);
    }
    if (!values.prompt || values.prompt.trim() === "")
        throw new Error("--prompt is required");
    const theme = values.theme;
    if (!REALM_THEMES.includes(theme))
        throw new Error(`--theme must be one of ${REALM_THEMES.join(", ")}`);
    const stages = values.stages
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    for (const s of stages)
        if (!STAGES.includes(s))
            throw new Error(`unknown stage "${s}"`);
    if (!stages.includes("realm"))
        stages.unshift("realm");
    const ordered = STAGES.filter((s) => stages.includes(s));
    const looks = ["aaa-teal-orange", "aaa-noir", "aaa-natural", "aaa-bleach-bypass", "aaa-ember"];
    if (!looks.includes(values.look))
        throw new Error(`--look must be one of ${looks.join(", ")}`);
    const codecs = ["prores-hq", "h265", "h264"];
    if (!codecs.includes(values.codec))
        throw new Error(`--codec must be one of ${codecs.join(", ")}`);
    if (values["ue-format"] !== "exr" && values["ue-format"] !== "png")
        throw new Error("--ue-format must be exr or png");
    const fps = numberArg(values.fps, 60, "fps");
    if (!Number.isInteger(fps) || fps < 1 || fps > 240)
        throw new Error("--fps must be an integer 1–240");
    return {
        prompt: values.prompt,
        theme,
        density: numberArg(values.density, 0.5, "density"),
        seedSalt: values.seed,
        stages: ordered,
        outDir: path.resolve(values.out ?? env["MPH_OUT_DIR"] ?? "./out"),
        tracesDir: path.resolve(values.traces ?? env["MPH_TRACES_DIR"] ?? "./traces"),
        scriptsRoot: path.resolve(values["scripts-root"] ?? env["MPH_SCRIPTS_ROOT"] ?? "./src/pipelines"),
        resume: values.resume,
        fps,
        resolution: { width: numberArg(values.width, 3840, "width"), height: numberArg(values.height, 2160, "height") },
        blender: { executable: values.blender ?? env["BLENDER_PATH"] ?? "blender", timeoutMs: 20 * 60000 },
        python: { executable: values.python ?? env["PYTHON_PATH"] ?? (process.platform === "win32" ? "python" : "python3") },
        unreal: {
            host: values["ue-host"] ?? env["UE_HOST"] ?? "127.0.0.1",
            port: numberArg(values["ue-port"] ?? env["UE_PORT"], 7790, "ue-port"),
            sharedSecret: env["UE_SECRET"] ?? "",
            mapPath: values["ue-map"] ?? env["UE_MAP"] ?? "/Game/Primordia/Maps/Realm",
            sequencePath: "/Game/Primordia/Cinematics",
            ackTimeoutMs: 30000,
            renderTimeoutMs: numberArg(values["render-timeout-min"], 240, "render-timeout-min") * 60000,
            format: values["ue-format"],
        },
        resolve: {
            look: values.look,
            codec: values.codec,
            lut: values.lut ?? null,
            drx: values.drx ?? null,
            timeoutMs: 2 * 60 * 60000,
            framesDir: values["frames-dir"] ?? null,
        },
    };
}
async function main() {
    let config;
    try {
        config = configFromArgv(process.argv.slice(2));
    }
    catch (error) {
        process.stderr.write(`master-orchestrator: ${error.message}\n(run with --help)\n`);
        process.exitCode = 2;
        return;
    }
    const summary = await new MasterOrchestrator(config).run();
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    process.exitCode = summary.status === "success" ? 0 : 1;
}
const stripExt = (p) => path.resolve(p).replace(/\.(ts|js)$/, "");
const invokedDirectly = typeof process.argv[1] === "string" && stripExt(process.argv[1]) === stripExt(fileURLToPath(import.meta.url));
if (invokedDirectly) {
    main().catch((error) => {
        process.stderr.write(`master-orchestrator: fatal ${serializeError(error).message}\n`);
        process.exitCode = 1;
    });
}
