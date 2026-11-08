// Test runner: `npm test` from the moneyplughub folder.
//   1. balance.test.mjs  - XP pacing rules, no server
//   2. server.test.mjs   - starts a production-mode server on a temporary data folder that holds
//                          one old-format account (to test migration), then runs the end-to-end suite
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const data = await mkdtemp(path.join(os.tmpdir(), "mph-test-"));
await mkdir(path.join(data, "users"));
const legacyState = {
  version: 1, createdAt: Date.now(), clockOffsetMs: 0, profile: { name: "Old Timer", classId: "guardian", monthlyExpenses: 0 },
  xp: { lifetime: 1234 }, streak: { current: 0, longest: 3, lastDay: null, shields: 0, golden: 0 }, completions: [], events: [],
  savings: [], evidence: [], receipts: {}, sigils: {}, equipped: {}, achievements: {}, verified: {}, verifications: 0,
};
await writeFile(path.join(data, "users", "u_legacy.json"), JSON.stringify({ id: "u_legacy", userRef: "uh_legacy00000000", createdAt: new Date().toISOString(), state: legacyState }));
const tokenHash = createHash("sha256").update("legacy-device-token").digest("hex");
await writeFile(path.join(data, "index.json"), JSON.stringify({ tokens: { [tokenHash]: "u_legacy" }, refs: { uh_legacy00000000: "u_legacy" } }));

const srv = spawn(process.execPath, ["--no-warnings", server, "--port", String(PORT)], {
  env: { ...process.env, MPH_DATA_DIR: data, MPH_PROVIDER_TOKEN: PROVIDER, MPH_RATE_AUTH: "1000" },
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
  else failed += await run("server.test.mjs", [BASE, PROVIDER, data]) ? 1 : 0;
} finally {
  srv.kill();
  await new Promise(r => srv.on("exit", r));
  await rm(data, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} suite(s) failed` : "\nAll suites passed");
process.exit(failed ? 1 : 0);
