/**
 * MoviePipelineDispatcher — UDP command client for an Unreal Engine listener.
 *
 * Wire protocol "primordia.ue/1" (UTF-8 JSON, one object per datagram):
 *
 *   client -> UE   { p, t: "chunk", id, seq, total, data, sig? }
 *       The command envelope { id, command, args, idempotencyKey, sentAt } is JSON-encoded,
 *       split into ≤chunkBytes slices, base64'd into `data`. UE reassembles by `id` once all
 *       `total` chunks arrive (any order). Resent ids must be treated as duplicates by UE.
 *
 *   UE -> client   { p, t: "ack", id, ok, result?, error?, sig? }
 *       Exactly one ack per command id, sent to the datagram's source address.
 *
 *   UE -> client   { p, t: "event", event, jobId, data, sig? }
 *       Asynchronous render lifecycle: "render.progress" | "render.complete" | "render.failed".
 *
 * When a shared secret is configured, `sig` is HMAC-SHA256 (hex) over the canonical JSON of the
 * datagram without `sig`, and unsigned or mis-signed inbound datagrams are dropped.
 *
 * Commands: realm.import_assets, realm.inject_manifest, cinematic.build_sequence,
 * mrq.queue_render, system.ping.
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import dgram from "node:dgram";

import { canonicalJson } from "../../engine/MoneyPlugHubEngine.js";
import type { CameraShot, EntitySpec, SpatialManifest } from "../text-to-realm/RealmParser.js";

export const PROTOCOL = "primordia.ue/1";
const MAX_UDP_PAYLOAD = 65_000;

/* ------------------------------------------------------------------------- */
/* Types                                                                      */
/* ------------------------------------------------------------------------- */

export type UnrealCommand =
  | "system.ping"
  | "realm.import_assets"
  | "realm.inject_manifest"
  | "cinematic.build_sequence"
  | "mrq.queue_render";

export interface DispatcherOptions {
  host: string;
  port: number;
  /** Time to wait for an ack per command. Default 10s. */
  ackTimeoutMs?: number;
  /** Raw bytes per chunk before base64. Default 8192 (stays far below typical MTU fragmentation limits on loopback/LAN). */
  chunkBytes?: number;
  /** Enables HMAC-SHA256 signing and verification. */
  sharedSecret?: string;
  logger?: (line: string) => void;
}

export interface AckResult<T = unknown> {
  id: string;
  result: T;
}

export interface AssetImport {
  entityId: string;
  fbxPath: string;
  destinationPath: string;
  skeletal: boolean;
  importAnimations: boolean;
}

export interface CinematicRequest {
  sequencePath: string;
  mapPath: string;
  fps: number;
  shots: CameraShot[];
  /** Entity ids to bind into the sequence with their looping animation. */
  animatedEntities: Pick<EntitySpec, "id" | "unrealAssetPath">[];
}

export interface RenderRequest {
  jobName: string;
  sequencePath: string;
  mapPath: string;
  outputDirectory: string;
  /** e.g. "{sequence_name}.{frame_number}" — MRQ filename format tokens. */
  fileNameFormat: string;
  resolution: { width: number; height: number };
  fps: number;
  format: "exr" | "png";
  spatialSamples: number;
  temporalSamples: number;
  warmUpFrames: number;
  consoleVariables?: Record<string, number | string>;
}

export interface RenderQueued {
  jobId: string;
}

export interface RenderProgress {
  jobId: string;
  percent: number;
  frame?: number;
  totalFrames?: number;
}

export interface RenderComplete {
  jobId: string;
  outputDirectory: string;
  frameCount: number;
  /** Example: "Realm.{frame:04}.exr" — informational; the Resolve bridge rescans the directory. */
  framePattern?: string;
  seconds?: number;
}

export class UnrealDispatchError extends Error {
  readonly command: string;
  readonly remote: boolean;
  constructor(command: string, message: string, remote: boolean) {
    super(`${command}: ${message}`);
    this.name = "UnrealDispatchError";
    this.command = command;
    this.remote = remote;
  }
}

export class UnrealAckTimeoutError extends UnrealDispatchError {
  constructor(command: string, ms: number) {
    super(command, `no ack within ${ms}ms`, false);
    this.name = "UnrealAckTimeoutError";
  }
}

interface AckDatagram {
  p: string;
  t: "ack";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  sig?: string;
}

interface EventDatagram {
  p: string;
  t: "event";
  event: "render.progress" | "render.complete" | "render.failed";
  jobId: string;
  data?: Record<string, unknown>;
  sig?: string;
}

interface PendingAck {
  command: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface RenderWaiter {
  resolve: (value: RenderComplete) => void;
  reject: (error: Error) => void;
  onProgress?: (p: RenderProgress) => void;
  timer: NodeJS.Timeout;
}

/* ------------------------------------------------------------------------- */
/* Dispatcher                                                                 */
/* ------------------------------------------------------------------------- */

export class MoviePipelineDispatcher {
  private readonly host: string;
  private readonly port: number;
  private readonly ackTimeoutMs: number;
  private readonly chunkBytes: number;
  private readonly secret: string | undefined;
  private readonly log: (line: string) => void;
  private socket: dgram.Socket | null = null;
  private readonly pending = new Map<string, PendingAck>();
  private readonly renderWaiters = new Map<string, RenderWaiter>();
  /** Terminal render events that arrived before anyone awaited them. */
  private readonly earlyRenderEvents = new Map<string, EventDatagram>();

  constructor(options: DispatcherOptions) {
    if (!options.host) throw new TypeError("MoviePipelineDispatcher: host is required");
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      throw new TypeError("MoviePipelineDispatcher: port must be 1–65535");
    }
    this.host = options.host;
    this.port = options.port;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 10_000;
    this.chunkBytes = options.chunkBytes ?? 8192;
    if (this.chunkBytes < 256 || Math.ceil(this.chunkBytes / 3) * 4 + 512 > MAX_UDP_PAYLOAD) {
      throw new TypeError("MoviePipelineDispatcher: chunkBytes out of range");
    }
    this.secret = options.sharedSecret || undefined;
    this.log = options.logger ?? ((line) => process.stderr.write(`${line}\n`));
  }

  async connect(): Promise<void> {
    if (this.socket) return;
    const socket = dgram.createSocket({ type: this.host.includes(":") ? "udp6" : "udp4" });
    socket.on("message", (msg) => this.onDatagram(msg));
    socket.on("error", (error) => {
      this.log(`[ue] socket error: ${error.message}`);
      this.failAll(new UnrealDispatchError("socket", error.message, false));
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, () => {
        socket.off("error", reject);
        resolve();
      });
    });
    this.socket = socket;
    const addr = socket.address();
    this.log(`[ue] dispatcher bound ${addr.address}:${addr.port} -> ${this.host}:${this.port}`);
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    this.failAll(new UnrealDispatchError("socket", "dispatcher closed", false));
    if (socket) await new Promise<void>((resolve) => socket.close(() => resolve()));
  }

  /* ---------------- High-level commands ---------------- */

  ping(): Promise<AckResult<{ engineVersion?: string; project?: string }>> {
    return this.send("system.ping", { at: new Date().toISOString() });
  }

  importAssets(assets: AssetImport[], idempotencyKey?: string): Promise<AckResult<{ imported: string[] }>> {
    if (assets.length === 0) throw new TypeError("importAssets: at least one asset required");
    return this.send("realm.import_assets", { assets }, idempotencyKey);
  }

  injectManifest(
    manifest: SpatialManifest,
    mapPath: string,
    idempotencyKey?: string,
  ): Promise<AckResult<{ spawnedActors: number; mapPath: string }>> {
    return this.send("realm.inject_manifest", { mapPath, manifest }, idempotencyKey);
  }

  buildCinematic(
    request: CinematicRequest,
    idempotencyKey?: string,
  ): Promise<AckResult<{ sequencePath: string; frameCount: number }>> {
    if (request.shots.length === 0) throw new TypeError("buildCinematic: at least one shot required");
    return this.send("cinematic.build_sequence", request, idempotencyKey);
  }

  queueRender(request: RenderRequest, idempotencyKey?: string): Promise<AckResult<RenderQueued>> {
    return this.send<RenderQueued>("mrq.queue_render", request, idempotencyKey).then((ack) => {
      if (!ack.result || typeof ack.result.jobId !== "string" || ack.result.jobId === "") {
        throw new UnrealDispatchError("mrq.queue_render", "ack missing jobId", true);
      }
      return ack;
    });
  }

  /** Resolves on render.complete, rejects on render.failed or timeout. */
  awaitRender(
    jobId: string,
    timeoutMs: number,
    onProgress?: (p: RenderProgress) => void,
  ): Promise<RenderComplete> {
    const early = this.earlyRenderEvents.get(jobId);
    if (early) {
      this.earlyRenderEvents.delete(jobId);
      return early.event === "render.complete"
        ? new Promise<RenderComplete>((resolve) => resolve(toRenderComplete(early)))
        : Promise.reject(new UnrealDispatchError("mrq.render", String(early.data?.["error"] ?? "render failed"), true));
    }
    if (this.renderWaiters.has(jobId)) throw new Error(`awaitRender: already awaiting ${jobId}`);
    return new Promise<RenderComplete>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.renderWaiters.delete(jobId);
        reject(new UnrealDispatchError("mrq.render", `job ${jobId} did not finish within ${timeoutMs}ms`, false));
      }, timeoutMs);
      const waiter: RenderWaiter = { resolve, reject, timer };
      if (onProgress) waiter.onProgress = onProgress;
      this.renderWaiters.set(jobId, waiter);
    });
  }

  /* ---------------- Transport ---------------- */

  async send<T = unknown>(command: UnrealCommand, args: unknown, idempotencyKey?: string): Promise<AckResult<T>> {
    const socket = this.socket;
    if (!socket) throw new UnrealDispatchError(command, "dispatcher not connected", false);

    const id = randomUUID();
    const envelope = canonicalJson({
      id,
      command,
      args,
      idempotencyKey: idempotencyKey ?? null,
      sentAt: new Date().toISOString(),
    });
    const body = Buffer.from(envelope, "utf8");
    const total = Math.max(1, Math.ceil(body.length / this.chunkBytes));

    const ack = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new UnrealAckTimeoutError(command, this.ackTimeoutMs));
      }, this.ackTimeoutMs);
      this.pending.set(id, { command, resolve, reject, timer });
    });

    try {
      for (let seq = 0; seq < total; seq++) {
        const slice = body.subarray(seq * this.chunkBytes, (seq + 1) * this.chunkBytes);
        const datagram = this.sign({ p: PROTOCOL, t: "chunk", id, seq, total, data: slice.toString("base64") });
        const bytes = Buffer.from(JSON.stringify(datagram), "utf8");
        await new Promise<void>((resolve, reject) => {
          socket.send(bytes, this.port, this.host, (error) => (error ? reject(error) : resolve()));
        });
      }
    } catch (error) {
      const entry = this.pending.get(id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
      }
      ack.catch(() => undefined);
      throw new UnrealDispatchError(command, `send failed: ${(error as Error).message}`, false);
    }

    this.log(`[ue] -> ${command} id=${id} bytes=${body.length} chunks=${total}`);
    const result = (await ack) as T;
    return { id, result };
  }

  private onDatagram(msg: Buffer): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(msg.toString("utf8"));
    } catch {
      this.log("[ue] dropped non-JSON datagram");
      return;
    }
    if (!isRecord(parsed) || parsed["p"] !== PROTOCOL) return;
    if (!this.verify(parsed)) {
      this.log("[ue] dropped datagram with bad signature");
      return;
    }

    if (parsed["t"] === "ack" && typeof parsed["id"] === "string") {
      const ack = parsed as unknown as AckDatagram;
      const entry = this.pending.get(ack.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(ack.id);
      if (ack.ok) entry.resolve(ack.result ?? null);
      else entry.reject(new UnrealDispatchError(entry.command, ack.error ?? "remote error", true));
      return;
    }

    if (parsed["t"] === "event" && typeof parsed["jobId"] === "string") {
      this.onEvent(parsed as unknown as EventDatagram);
    }
  }

  private onEvent(event: EventDatagram): void {
    const waiter = this.renderWaiters.get(event.jobId);
    if (event.event === "render.progress") {
      waiter?.onProgress?.({
        jobId: event.jobId,
        percent: Number(event.data?.["percent"] ?? 0),
        ...(typeof event.data?.["frame"] === "number" ? { frame: event.data["frame"] as number } : {}),
        ...(typeof event.data?.["totalFrames"] === "number" ? { totalFrames: event.data["totalFrames"] as number } : {}),
      });
      return;
    }
    if (event.event !== "render.complete" && event.event !== "render.failed") return;
    if (!waiter) {
      this.earlyRenderEvents.set(event.jobId, event);
      return;
    }
    clearTimeout(waiter.timer);
    this.renderWaiters.delete(event.jobId);
    if (event.event === "render.complete") {
      try {
        waiter.resolve(toRenderComplete(event));
      } catch (error) {
        waiter.reject(error as Error);
      }
    } else {
      waiter.reject(new UnrealDispatchError("mrq.render", String(event.data?.["error"] ?? "render failed"), true));
    }
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
    for (const [jobId, waiter] of this.renderWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
      this.renderWaiters.delete(jobId);
    }
  }

  private sign<T extends Record<string, unknown>>(datagram: T): T & { sig?: string } {
    if (!this.secret) return datagram;
    const sig = createHmac("sha256", this.secret).update(canonicalJson(datagram)).digest("hex");
    return { ...datagram, sig };
  }

  private verify(datagram: Record<string, unknown>): boolean {
    if (!this.secret) return true;
    const sig = datagram["sig"];
    if (typeof sig !== "string" || !/^[0-9a-f]{64}$/i.test(sig)) return false;
    const rest: Record<string, unknown> = { ...datagram };
    delete rest["sig"];
    const expected = createHmac("sha256", this.secret).update(canonicalJson(rest)).digest();
    return timingSafeEqual(expected, Buffer.from(sig, "hex"));
  }
}

function toRenderComplete(event: EventDatagram): RenderComplete {
  const data = event.data ?? {};
  const outputDirectory = data["outputDirectory"];
  const frameCount = data["frameCount"];
  if (typeof outputDirectory !== "string" || typeof frameCount !== "number") {
    throw new UnrealDispatchError("mrq.render", "render.complete missing outputDirectory/frameCount", true);
  }
  const out: RenderComplete = { jobId: event.jobId, outputDirectory, frameCount };
  if (typeof data["framePattern"] === "string") out.framePattern = data["framePattern"];
  if (typeof data["seconds"] === "number") out.seconds = data["seconds"];
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
