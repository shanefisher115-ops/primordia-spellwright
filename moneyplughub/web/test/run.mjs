// Test runner: `npm test` from the moneyplughub folder.
//   1. balance.test.mjs  - XP pacing rules, no server
//   2. server.test.mjs   - starts a production-mode server on a temporary data folder that holds
//                          old-format accounts (to test migration), then runs the end-to-end suite
//   3. google.test.mjs   - "Continue with Google" against a fake Google (fakegoogle.mjs)
//   4. forge.test.mjs, forge.server.test.mjs - Sigil Forge rules, then forging and seals on the server
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeGoogle } from "./fakegoogle.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.resolve(here, "../server.mjs");
const PORT = 5191 + Math.floor(Math.random() * 500);
const BASE = `http://localhost:${PORT}`;
const PROVIDER = "test-provider-token";

const run = (file, args = [], env = {}) => new Promise(resolve => {
  const p = spawn(process.execPath, ["--no-warnings", path.join(here, file), ...args], { stdio: "inherit", env: { ...process.env, ...env } });
  p.on("exit", code => resolve(code ?? 1));
});

let failed = 0;
failed += await run("balance.test.mjs") ? 1 : 0;
failed += await run("forge.test.mjs") ? 1 : 0;

const data = await mkdtemp(path.join(os.tmpdir(), "mph-test-"));
await mkdir(path.join(data, "users"));
const legacyState = {
  version: 1, createdAt: Date.now(), clockOffsetMs: 0, profile: { name: "Old Timer", classId: "guardian", monthlyExpenses: 0 },
  xp: { lifetime: 1234 }, streak: { current: 0, longest: 3, lastDay: null, shields: 0, golden: 0 }, completions: [], events: [],
  savings: [], evidence: [], receipts: {}, sigils: {}, equipped: {}, achievements: {}, verified: {}, verifications: 0,
};
// Two old-format accounts: one is claimed with a passkey (server.test), one with Google (google.test).
const legacy = [["u_legacy", "uh_legacy00000000", "legacy-device-token"], ["u_legacy2", "uh_legacy00000002", "legacy-device-token-2"]];
for (const [id, userRef] of legacy) await writeFile(path.join(data, "users", `${id}.json`), JSON.stringify({ id, userRef, createdAt: new Date().toISOString(), state: legacyState }));
const sha = t => createHash("sha256").update(t).digest("hex");
await writeFile(path.join(data, "index.json"), JSON.stringify({
  tokens: Object.fromEntries(legacy.map(([id, , token]) => [sha(token), id])),
  refs: Object.fromEntries(legacy.map(([id, ref]) => [ref, id])),
}));

const CLIENT_ID = "test-client.apps.googleusercontent.com";
const fake = await startFakeGoogle({ clientId: CLIENT_ID, clientSecret: "test-secret", redirectUri: `${BASE}/api/auth/google/callback` });

const srv = spawn(process.execPath, ["--no-warnings", server, "--port", String(PORT)], {
  env: {
    ...process.env, MPH_DATA_DIR: data, MPH_PROVIDER_TOKEN: PROVIDER, MPH_RATE_AUTH: "1000",
    MPH_GOOGLE_CLIENT_ID: CLIENT_ID, MPH_GOOGLE_CLIENT_SECRET: "test-secret",
    MPH_GOOGLE_AUTH_URL: `${fake.base}/auth`, MPH_GOOGLE_TOKEN_URL: `${fake.base}/token`, MPH_GOOGLE_JWKS_URL: `${fake.base}/certs`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
srv.stdout.on("data", d => { log += d; });
srv.stderr.on("data", d => { log += d; });
try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    try { up = (await fetch(`${BASE}/api/health`)).ok; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  if (!up) { console.log("Server didn't start:\n" + log); failed++; }
  else {
    failed += await run("server.test.mjs", [BASE, PROVIDER, data]) ? 1 : 0;
    failed += await run("google.test.mjs", [BASE, fake.base, CLIENT_ID]) ? 1 : 0;
    failed += await run("forge.server.test.mjs", [BASE]) ? 1 : 0;
  }
} finally {
  srv.kill();
  await fake.close();
  await new Promise(r => srv.on("exit", r));
  await rm(data, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} suite(s) failed` : "\nAll suites passed");
process.exit(failed ? 1 : 0);
