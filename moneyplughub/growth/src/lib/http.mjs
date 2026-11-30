// fetch with a timeout and bounded exponential backoff. Retries network errors, 429 and 5xx only;
// any other 4xx is the caller's mistake and is returned straight away.
export class HttpRetryError extends Error {
  constructor(message, { status = 0, retryable = true } = {}) { super(message); this.status = status; this.retryable = retryable; }
}

const wait = ms => new Promise(r => setTimeout(r, ms));

export function backoffMs(attempt, { baseMs = 500, capMs = 30_000, random = Math.random } = {}) {
  const ceiling = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.round(ceiling / 2 + random() * (ceiling / 2));     // "equal jitter": never less than half the step
}

export async function fetchRetry(url, init = {}, { fetchImpl = globalThis.fetch, retries = 3, baseMs = 500, capMs = 30_000, timeoutMs = 15_000, sleep = wait, random = Math.random } = {}) {
  let last = new HttpRetryError("request was never attempted");
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status !== 429 && res.status < 500) return res;
      last = new HttpRetryError(`HTTP ${res.status} from ${new URL(url).host}`, { status: res.status });
      if (attempt < retries) {
        const after = Number(res.headers?.get?.("retry-after"));
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, capMs) : backoffMs(attempt, { baseMs, capMs, random }));
      }
    } catch (e) {
      last = new HttpRetryError(`${e?.name === "TimeoutError" ? "timed out" : "network error"} calling ${new URL(url).host}: ${e?.message ?? e}`);
      if (attempt < retries) await sleep(backoffMs(attempt, { baseMs, capMs, random }));
    }
  }
  throw last;
}
