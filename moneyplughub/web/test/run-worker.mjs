// Runs the end-to-end suites against the Cloudflare Worker (web/worker) in Wrangler's local runtime,
// with a fresh local D1 database: `npm run test:worker` from the moneyplughub folder.
// Same suites as run.mjs; the old JSON-store migration is replaced by seeding the same legacy
// accounts straight into D1, since the Worker never had a file store.
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, writeFile, rm, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { startFakeGoogle } from "./fakegoogle.mjs";
import { startFakePlaid } from "./fakeplaid.mjs";
import { startFakeGrowth } from "./fakegrowth.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.resolve(here, "../worker");
const wrangler = path.resolve(here, "../../node_modules/wrangler/bin/wrangler.js");
const PORT = 8800 + Math.floor(Math.random() * 400);
const BASE = `http://localhost:${PORT}`;
const PROVIDER = "test-provider-token";
const CLIENT_ID = "test-client.apps.googleusercontent.com";

const run = (file, args = []) => new Promise(resolve => {
  const p = spawn(process.execPath, ["--no-warnings", path.join(here, file), ...args], { stdio: "inherit" });
  p.on("exit", (code, signal) => { if (code !== 0) console.log(`${file} exited with ${code ?? signal}`); resolve(code ?? 1); });
});
// Wrangler keeps several SQLite files in its state folder; the D1 one has the app's tables.
async function findSqlite(dir) {
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile() || !e.name.endsWith(".sqlite")) continue;
    const file = path.join(e.parentPath ?? e.path, e.name);
    try {
      const db = new DatabaseSync(file, { readOnly: true });
      const ok = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
      db.close();
      if (ok) return file;
    } catch { /* not a database we can read */ }
  }
  return null;
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "mph-worker-"));
const fake = await startFakeGoogle({ clientId: CLIENT_ID, clientSecret: "test-secret", redirectUri: `${BASE}/api/auth/google/callback` });
const plaid = await startFakePlaid({ clientId: "test-plaid-client", secret: "test-plaid-secret" });
const growth = await startFakeGrowth({ token: "test-growth-token" });
const vars = {
  MPH_ORIGIN: BASE, MPH_PROVIDER_TOKEN: PROVIDER, MPH_RATE_AUTH: "1000",
  MPH_RECEIPT_KEY: Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"),
  MPH_GOOGLE_CLIENT_ID: CLIENT_ID, MPH_GOOGLE_CLIENT_SECRET: "test-secret",
  MPH_GOOGLE_AUTH_URL: `${fake.base}/auth`, MPH_GOOGLE_TOKEN_URL: `${fake.base}/token`, MPH_GOOGLE_JWKS_URL: `${fake.base}/certs`,
  MPH_PLAID_CLIENT_ID: "test-plaid-client", MPH_PLAID_SECRET: "test-plaid-secret", MPH_PLAID_ENV: "sandbox", MPH_PLAID_URL: plaid.base,
  MPH_BANK_KEY: randomBytes(32).toString("base64"),
  MPH_GROWTH_URL: growth.base, MPH_GROWTH_TOKEN: "test-growth-token",
};
const envFile = path.join(tmp, "test.vars");
await writeFile(envFile, Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");

const p = spawn(process.execPath, [wrangler, "dev", "--local", "--port", String(PORT), "--ip", "localhost", "--env-file", envFile, "--persist-to", path.join(tmp, "state"), "--show-interactive-dev-session=false"],
  { cwd: workerDir, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
p.stdout.on("data", d => { log += d; });
p.stderr.on("data", d => { log += d; });
let up = false;
// Up to three minutes: the asset build plus Wrangler's first start can be slow on Windows.
for (let i = 0; i < 360 && !up; i++) {
  try { up = (await fetch(`${BASE}/api/health`)).ok; } catch { /* starting */ }
  if (!up) await new Promise(r => setTimeout(r, 500));
}

let failed = 0;
try {
  if (!up) { console.log("Worker didn't start:\n" + log); failed++; }
  else {
    // Seed the two legacy accounts the suites claim (server.test with a passkey, google.test with Google).
    const dbPath = await findSqlite(path.join(tmp, "state"));
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    const legacyState = {
      version: 1, createdAt: Date.now(), clockOffsetMs: 0, profile: { name: "Old Timer", classId: "guardian", monthlyExpenses: 0 },
      xp: { lifetime: 1234 }, streak: { current: 0, longest: 3, lastDay: null, shields: 0, golden: 0 }, completions: [], events: [],
      savings: [], evidence: [], receipts: {}, sigils: {}, equipped: {}, achievements: {}, verified: {}, verifications: 0,
    };
    const sha = t => createHash("sha256").update(t).digest("hex");
    for (const [id, userRef, token] of [["u_legacy", "uh_legacy00000000", "legacy-device-token"], ["u_legacy2", "uh_legacy00000002", "legacy-device-token-2"]]) {
      db.prepare("INSERT INTO users (id, user_ref, user_handle, display_name, created_at, state_json) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, userRef, randomBytes(16).toString("base64url"), "Old Timer", Date.now(), JSON.stringify(legacyState));
      db.prepare("INSERT INTO legacy_tokens (token_hash, user_id) VALUES (?, ?)").run(sha(token), id);
    }
    db.close();

    failed += await run("server.test.mjs", [BASE, PROVIDER, dbPath]) ? 1 : 0;
    failed += await run("google.test.mjs", [BASE, fake.base, CLIENT_ID]) ? 1 : 0;
    failed += await run("forge.server.test.mjs", [BASE]) ? 1 : 0;
    failed += await run("bank.test.mjs", [BASE, plaid.base, dbPath]) ? 1 : 0;
    failed += await run("referrals.test.mjs", [BASE, dbPath]) ? 1 : 0;
    failed += await run("account.test.mjs", [BASE, plaid.base, dbPath]) ? 1 : 0;
    failed += await run("offers.test.mjs", [BASE, growth.base]) ? 1 : 0;
    if (failed && process.env.MPH_TEST_LOG) console.log(log);
  }
} finally {
  p.kill();
  await new Promise(r => p.exitCode !== null ? r() : p.on("exit", r));
  await fake.close();
  await plaid.close();
  await growth.close();
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}
console.log(failed ? `\n${failed} worker suite(s) failed` : "\nAll worker suites passed");
process.exit(failed ? 1 : 0);
