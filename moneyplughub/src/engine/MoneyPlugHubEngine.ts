/**
 * MoneyPlugHubEngine — sovereign execution kernel for MoneyPlugHub pipelines.
 *
 * Guarantees:
 *  - Loop Depth Ceiling = 12. Any request with depth > 12 is refused and its full
 *    record is written to ./traces/quarantine/.
 *  - Retry Budget = 3. A failing handler is retried up to 3 times after the first
 *    attempt, sleeping 500ms * 2^attempt between tries (500, 1000, 2000 ms).
 *  - Idempotency: every request is keyed by SHA-256 over the canonical JSON of
 *    (target, action, payload). Concurrent duplicates share one execution, completed
 *    duplicates return the cached result, and (optionally) a disk ledger makes that
 *    hold across process restarts.
 *  - Every execution flushes a JSON trace to ./traces/.
 *
 * Zero runtime dependencies: node:crypto, node:fs, node:path only.
 */

import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export const LOOP_DEPTH_CEILING = 12;
export const RETRY_BUDGET = 3;
export const BACKOFF_BASE_MS = 500;
const IDEMPOTENCY_DOMAIN = "primordia.moneyplughub/v1";

/* ------------------------------------------------------------------------- */
/* Types                                                                      */
/* ------------------------------------------------------------------------- */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type TraceStatus = "success" | "failed" | "quarantined" | "deduplicated" | "ledger-hit";

export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
  cause?: SerializedError;
}

export interface AttemptRecord {
  attempt: number;
  startedAt: string;
  durationMs: number;
  outcome: "success" | "error";
  error?: SerializedError;
  backoffMs?: number;
}

export interface TraceNote {
  at: string;
  event: string;
  data?: JsonValue;
}

export interface TraceRecord {
  schema: "primordia.trace/1";
  traceId: string;
  parentTraceId: string | null;
  idempotencyKey: string;
  target: string;
  action: string;
  depth: number;
  status: TraceStatus;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  payloadDigest: string;
  payloadBytes: number;
  attempts: AttemptRecord[];
  notes: TraceNote[];
  error?: SerializedError;
  /** Only present in quarantine records, for forensic replay. */
  payload?: JsonValue;
}

export interface ExecutionContext {
  readonly traceId: string;
  readonly idempotencyKey: string;
  readonly depth: number;
  readonly attempt: number;
  /** Execute a child request one level deeper, linked to this trace. */
  dispatch<P, R>(child: ChildRequest<P, R>): Promise<R>;
  /** Attach a structured note to this execution's trace. */
  note(event: string, data?: JsonValue): void;
}

export interface ExecutionRequest<P, R> {
  target: string;
  action: string;
  payload: P;
  run: (ctx: ExecutionContext) => Promise<R>;
  /** Depth of this request in the dispatch chain. Root requests are depth 0. */
  depth?: number;
  parentTraceId?: string;
  /** Return false to stop retrying for a given error. Defaults to retrying everything except NonRetryableError. */
  retryable?: (error: unknown) => boolean;
}

export type ChildRequest<P, R> = Omit<ExecutionRequest<P, R>, "depth" | "parentTraceId">;

export interface EngineOptions {
  /** Root traces directory. Default: ./traces (resolved against cwd). */
  tracesDir?: string;
  /** Persist successful results to ./traces/ledger/<key>.json and honor them on later runs. Default false. */
  persistLedger?: boolean;
  /** Line logger. Default: stderr. Pass () => {} to silence. */
  logger?: (line: string) => void;
  /** Injectable sleep, for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/* ------------------------------------------------------------------------- */
/* Errors                                                                     */
/* ------------------------------------------------------------------------- */

export class MoneyPlugHubError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Throw from a handler to fail immediately without consuming retry budget. */
export class NonRetryableError extends MoneyPlugHubError {}

export class LoopDepthExceededError extends MoneyPlugHubError {
  readonly depth: number;
  readonly traceId: string;
  readonly quarantinePath: string;
  constructor(depth: number, traceId: string, quarantinePath: string) {
    super(
      `Loop depth ${depth} exceeds ceiling ${LOOP_DEPTH_CEILING}; request quarantined at ${quarantinePath}`,
    );
    this.depth = depth;
    this.traceId = traceId;
    this.quarantinePath = quarantinePath;
  }
}

export class RetryBudgetExhaustedError extends MoneyPlugHubError {
  readonly traceId: string;
  readonly attempts: number;
  constructor(target: string, action: string, traceId: string, attempts: number, cause: unknown) {
    super(`${target}.${action} failed after ${attempts} attempt(s) (trace ${traceId})`, { cause });
    this.traceId = traceId;
    this.attempts = attempts;
  }
}

/* ------------------------------------------------------------------------- */
/* Canonical JSON + idempotency                                               */
/* ------------------------------------------------------------------------- */

/**
 * Deterministic JSON: object keys sorted, undefined object members dropped,
 * undefined array members as null, Dates as ISO strings, bigint as decimal string.
 * Throws on functions, symbols and non-finite numbers, which have no stable encoding.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, new WeakSet<object>());
}

function encode(value: unknown, seen: WeakSet<object>): string {
  if (value === null || value === undefined) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: non-finite number ${value}`);
      return JSON.stringify(value);
    case "bigint":
      return JSON.stringify(value.toString());
    case "function":
    case "symbol":
      throw new TypeError(`canonicalJson: cannot encode ${typeof value}`);
    default:
      break;
  }
  const obj = value as object;
  if (obj instanceof Date) return JSON.stringify(obj.toISOString());
  if (seen.has(obj)) throw new TypeError("canonicalJson: circular structure");
  seen.add(obj);
  try {
    if (Array.isArray(obj)) return `[${obj.map((v) => encode(v, seen)).join(",")}]`;
    if (obj instanceof Uint8Array) return JSON.stringify(Buffer.from(obj).toString("base64"));
    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${encode(record[k], seen)}`).join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function idempotencyKey(target: string, action: string, payload: unknown): string {
  return sha256Hex(canonicalJson({ domain: IDEMPOTENCY_DOMAIN, target, action, payload }));
}

export function serializeError(error: unknown, depth = 0): SerializedError {
  if (error instanceof Error) {
    const out: SerializedError = { name: error.name, message: error.message };
    if (error.stack) out.stack = error.stack;
    if (error.cause !== undefined && depth < 5) out.cause = serializeError(error.cause, depth + 1);
    return out;
  }
  return { name: "NonErrorThrown", message: typeof error === "string" ? error : safeString(error) };
}

function safeString(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(canonicalJson(value)) as JsonValue;
}

/* ------------------------------------------------------------------------- */
/* Engine                                                                     */
/* ------------------------------------------------------------------------- */

interface LedgerEntry {
  schema: "primordia.ledger/1";
  idempotencyKey: string;
  target: string;
  action: string;
  completedAt: string;
  traceId: string;
  result: JsonValue;
}

export class MoneyPlugHubEngine {
  readonly tracesDir: string;
  readonly quarantineDir: string;
  readonly ledgerDir: string;
  private readonly persistLedger: boolean;
  private readonly log: (line: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly completed = new Map<string, unknown>();
  private readonly pendingFlushes = new Set<Promise<void>>();

  constructor(options: EngineOptions = {}) {
    this.tracesDir = path.resolve(options.tracesDir ?? "./traces");
    this.quarantineDir = path.join(this.tracesDir, "quarantine");
    this.ledgerDir = path.join(this.tracesDir, "ledger");
    this.persistLedger = options.persistLedger ?? false;
    this.log = options.logger ?? ((line) => process.stderr.write(`${line}\n`));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  static backoffMs(attempt: number): number {
    return BACKOFF_BASE_MS * 2 ** attempt;
  }

  async execute<P, R>(request: ExecutionRequest<P, R>): Promise<R> {
    validateRequest(request);
    const depth = request.depth ?? 0;
    const traceId = randomUUID();
    const startedAt = new Date();
    const payloadJson = canonicalJson(request.payload);
    const key = idempotencyKey(request.target, request.action, request.payload);

    const base: Omit<TraceRecord, "status" | "finishedAt" | "durationMs"> = {
      schema: "primordia.trace/1",
      traceId,
      parentTraceId: request.parentTraceId ?? null,
      idempotencyKey: key,
      target: request.target,
      action: request.action,
      depth,
      startedAt: startedAt.toISOString(),
      payloadDigest: sha256Hex(payloadJson),
      payloadBytes: Buffer.byteLength(payloadJson),
      attempts: [],
      notes: [],
    };

    // 1. Loop depth ceiling.
    if (depth > LOOP_DEPTH_CEILING) {
      const record = finish(base, "quarantined", startedAt);
      record.payload = JSON.parse(payloadJson) as JsonValue;
      const quarantinePath = this.tracePath(this.quarantineDir, record);
      const error = new LoopDepthExceededError(depth, traceId, quarantinePath);
      record.error = serializeError(error);
      await this.writeJson(quarantinePath, record);
      this.log(`[mph] QUARANTINE ${request.target}.${request.action} depth=${depth} -> ${quarantinePath}`);
      throw error;
    }

    // 2. Idempotency: completed in this process.
    if (this.completed.has(key)) {
      this.flushTrace(finish(base, "deduplicated", startedAt));
      return this.completed.get(key) as R;
    }

    // 3. Idempotency: concurrent duplicate.
    const running = this.inFlight.get(key);
    if (running) {
      base.notes.push({ at: new Date().toISOString(), event: "joined-in-flight" });
      try {
        const result = (await running) as R;
        this.flushTrace(finish(base, "deduplicated", startedAt));
        return result;
      } catch (error) {
        const record = finish(base, "failed", startedAt);
        record.error = serializeError(error);
        this.flushTrace(record);
        throw error;
      }
    }

    // 4. Idempotency: durable ledger.
    if (this.persistLedger) {
      const entry = await this.readLedger(key);
      if (entry) {
        base.notes.push({ at: new Date().toISOString(), event: "ledger-hit", data: { traceId: entry.traceId } });
        this.completed.set(key, entry.result);
        this.flushTrace(finish(base, "ledger-hit", startedAt));
        return entry.result as R;
      }
    }

    const execution = this.runWithRetries(request, base, key, depth, startedAt);
    this.inFlight.set(key, execution);
    try {
      const result = await execution;
      this.completed.set(key, result);
      return result;
    } finally {
      this.inFlight.delete(key);
    }
  }

  /** Wait for every trace write started so far. Call before process exit. */
  async drain(): Promise<void> {
    while (this.pendingFlushes.size > 0) {
      await Promise.allSettled([...this.pendingFlushes]);
    }
  }

  /** Forget an idempotency key in memory and on disk so the next request re-executes. */
  async invalidate(key: string): Promise<void> {
    this.completed.delete(key);
    await fs.rm(path.join(this.ledgerDir, `${key}.json`), { force: true });
  }

  private async runWithRetries<P, R>(
    request: ExecutionRequest<P, R>,
    base: Omit<TraceRecord, "status" | "finishedAt" | "durationMs">,
    key: string,
    depth: number,
    startedAt: Date,
  ): Promise<R> {
    const isRetryable = request.retryable ?? (() => true);
    let lastError: unknown;

    for (let attempt = 0; attempt <= RETRY_BUDGET; attempt++) {
      const ctx: ExecutionContext = {
        traceId: base.traceId,
        idempotencyKey: key,
        depth,
        attempt,
        dispatch: <P2, R2>(child: ChildRequest<P2, R2>) =>
          this.execute<P2, R2>({ ...child, depth: depth + 1, parentTraceId: base.traceId }),
        note: (event, data) => {
          const n: TraceNote = { at: new Date().toISOString(), event };
          if (data !== undefined) n.data = toJsonValue(data);
          base.notes.push(n);
        },
      };

      const attemptStart = Date.now();
      const record: AttemptRecord = {
        attempt,
        startedAt: new Date(attemptStart).toISOString(),
        durationMs: 0,
        outcome: "success",
      };
      base.attempts.push(record);

      try {
        const result = await request.run(ctx);
        record.durationMs = Date.now() - attemptStart;
        const trace = finish(base, "success", startedAt);
        this.flushTrace(trace);
        if (this.persistLedger) await this.writeLedger(key, request, base.traceId, result, ctx);
        return result;
      } catch (error) {
        lastError = error;
        record.durationMs = Date.now() - attemptStart;
        record.outcome = "error";
        record.error = serializeError(error);

        const retryAllowed =
          !(error instanceof NonRetryableError) &&
          !(error instanceof LoopDepthExceededError) &&
          isRetryable(error);
        if (!retryAllowed || attempt === RETRY_BUDGET) break;

        const delay = MoneyPlugHubEngine.backoffMs(attempt);
        record.backoffMs = delay;
        this.log(
          `[mph] retry ${request.target}.${request.action} attempt=${attempt + 1}/${RETRY_BUDGET} ` +
            `in ${delay}ms: ${record.error.message}`,
        );
        await this.sleep(delay);
      }
    }

    const attempts = base.attempts.length;
    const failure =
      lastError instanceof NonRetryableError || lastError instanceof LoopDepthExceededError
        ? lastError
        : new RetryBudgetExhaustedError(request.target, request.action, base.traceId, attempts, lastError);
    const trace = finish(base, "failed", startedAt);
    trace.error = serializeError(failure);
    this.flushTrace(trace);
    throw failure;
  }

  private async writeLedger<P, R>(
    key: string,
    request: ExecutionRequest<P, R>,
    traceId: string,
    result: R,
    ctx: ExecutionContext,
  ): Promise<void> {
    let json: JsonValue;
    try {
      json = toJsonValue(result);
    } catch (error) {
      ctx.note("ledger-skip", { reason: serializeError(error).message });
      return;
    }
    const entry: LedgerEntry = {
      schema: "primordia.ledger/1",
      idempotencyKey: key,
      target: request.target,
      action: request.action,
      completedAt: new Date().toISOString(),
      traceId,
      result: json,
    };
    try {
      await this.writeJson(path.join(this.ledgerDir, `${key}.json`), entry);
    } catch (error) {
      this.log(`[mph] ledger write failed for ${key}: ${serializeError(error).message}`);
    }
  }

  private async readLedger(key: string): Promise<LedgerEntry | null> {
    try {
      const raw = await fs.readFile(path.join(this.ledgerDir, `${key}.json`), "utf8");
      const entry = JSON.parse(raw) as LedgerEntry;
      return entry.schema === "primordia.ledger/1" && entry.idempotencyKey === key ? entry : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.log(`[mph] ledger read failed for ${key}: ${serializeError(error).message}`);
      }
      return null;
    }
  }

  private flushTrace(record: TraceRecord): void {
    const target = this.tracePath(this.tracesDir, record);
    const write = this.writeJson(target, record)
      .catch((error) => this.log(`[mph] trace flush failed (${record.traceId}): ${serializeError(error).message}`))
      .finally(() => this.pendingFlushes.delete(write));
    this.pendingFlushes.add(write);
  }

  private tracePath(dir: string, record: TraceRecord): string {
    const stamp = record.startedAt.replace(/[:.]/g, "-");
    const label = `${record.target}.${record.action}`.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
    return path.join(dir, `${stamp}_${label}_${record.traceId}.json`);
  }

  /** Atomic write: temp file in the same directory, then rename. */
  private async writeJson(filePath: string, value: unknown): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await fs.rename(tmp, filePath);
  }
}

function finish(
  base: Omit<TraceRecord, "status" | "finishedAt" | "durationMs">,
  status: TraceStatus,
  startedAt: Date,
): TraceRecord {
  const now = new Date();
  return {
    ...base,
    attempts: base.attempts.map((a) => ({ ...a })),
    notes: [...base.notes],
    status,
    finishedAt: now.toISOString(),
    durationMs: now.getTime() - startedAt.getTime(),
  };
}

function validateRequest<P, R>(request: ExecutionRequest<P, R>): void {
  if (!request || typeof request !== "object") throw new TypeError("execute: request must be an object");
  if (typeof request.target !== "string" || request.target.trim() === "") {
    throw new TypeError("execute: target must be a non-empty string");
  }
  if (typeof request.action !== "string" || request.action.trim() === "") {
    throw new TypeError("execute: action must be a non-empty string");
  }
  if (typeof request.run !== "function") throw new TypeError("execute: run must be a function");
  const depth = request.depth ?? 0;
  if (!Number.isInteger(depth) || depth < 0) throw new TypeError("execute: depth must be a non-negative integer");
}
