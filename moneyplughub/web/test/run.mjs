// Test runner: `npm test` from the moneyplughub folder.
//   1. balance.test.mjs  - XP pacing rules, no server
//      chronicle.test.mjs - the event log's who / why / cause / approval links, no server
//   2. server.test.mjs   - starts a production-mode server on a temporary data folder that holds
//                          old-format accounts (to test migration), then runs the end-to-end suite
//   3. google.test.mjs   - "Continue with Google" against a fake Google (fakegoogle.mjs)
//   4. forge.test.mjs, forge.server.test.mjs - Sigil Forge rules, then forging and seals on the server
//   5. bank.test.mjs     - bank connection against a fake Plaid (fakeplaid.mjs)
//   6. deploy.test.mjs   - a second server configured like the Tailscale beta: invites, trusted proxy,
//                          localhost bind, key from MPH_RECEIPT_KEY, backups
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, createPublicKey } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeGoogle } from "./fakegoogle.mjs";
import { startFakePlaid } from "./fakeplaid.mjs";
import { startFakeGrowth } from "./fakegrowth.mjs";
import { randomBytes } from "node:crypto";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.resolve(here, "../server.mjs");
const PORT = 5191 + Math.floor(Math.random() * 500);
const BASE = `http://localhost:${PORT}`;
const PROVIDER = "test-provider-token";
const CLIENT_ID = "test-client.apps.googleusercontent.com";

const run = (file, args = [], env = {}) => new Promise(resolve => {
  const p = spawn(process.execPath, ["--no-warnings", path.join(here, file), ...args], { stdio: "inherit", env: { ...process.env, ...env } });
  p.on("exit", (code, signal) => { if (code !== 0) console.log(`${file} exited with ${code ?? signal}`); resolve(code ?? 1); });
});

// Starts a server and waits for /api/health. Returns a stop function and the captured log.
async function startServer(port, env) {
  const p = spawn(process.execPath, ["--no-warnings", server, "--port", String(port)], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const out = { log: "" };
  p.stdout.on("data", d => { out.log += d; });
  p.stderr.on("data", d => { out.log += d; });
  for (let i = 0; i < 60 && !out.up; i++) {
    try { out.up = (await fetch(`http://localhost:${port}/api/health`)).ok; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  out.stop = async () => { if (p.exitCode === null) { p.kill(); await new Promise(r => p.on("exit", r)); } };
  return out;
}
const googleEnv = f => ({ MPH_GOOGLE_CLIENT_ID: CLIENT_ID, MPH_GOOGLE_CLIENT_SECRET: "test-secret", MPH_GOOGLE_AUTH_URL: `${f.base}/auth`, MPH_GOOGLE_TOKEN_URL: `${f.base}/token`, MPH_GOOGLE_JWKS_URL: `${f.base}/certs` });

let failed = 0;
failed += await run("balance.test.mjs") ? 1 : 0;
failed += await run("forge.test.mjs") ? 1 : 0;
failed += await run("bankrules.test.mjs") ? 1 : 0;
failed += await run("notes.test.mjs") ? 1 : 0;
failed += await run("chronicle.test.mjs") ? 1 : 0;

// ---------- main server: open sign-up, two old-format accounts to migrate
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

const fake = await startFakeGoogle({ clientId: CLIENT_ID, clientSecret: "test-secret", redirectUri: `${BASE}/api/auth/google/callback` });
const plaid = await startFakePlaid({ clientId: "test-plaid-client", secret: "test-plaid-secret" });
const growth = await startFakeGrowth({ token: "test-growth-token" });
const plaidEnv = { MPH_PLAID_CLIENT_ID: "test-plaid-client", MPH_PLAID_SECRET: "test-plaid-secret", MPH_PLAID_ENV: "sandbox", MPH_PLAID_URL: plaid.base, MPH_BANK_KEY: randomBytes(32).toString("base64") };
const main = await startServer(PORT, { MPH_DATA_DIR: data, MPH_PROVIDER_TOKEN: PROVIDER, MPH_RATE_AUTH: "1000", ...googleEnv(fake), ...plaidEnv, MPH_GROWTH_URL: growth.base, MPH_GROWTH_TOKEN: "test-growth-token" });
try {
  if (!main.up) { console.log("Server didn't start:\n" + main.log); failed++; }
  else {
    failed += await run("server.test.mjs", [BASE, PROVIDER, data]) ? 1 : 0;
    failed += await run("google.test.mjs", [BASE, fake.base, CLIENT_ID]) ? 1 : 0;
    failed += await run("forge.server.test.mjs", [BASE]) ? 1 : 0;
    failed += await run("bank.test.mjs", [BASE, plaid.base, data]) ? 1 : 0;
    failed += await run("referrals.test.mjs", [BASE, data]) ? 1 : 0;
    failed += await run("account.test.mjs", [BASE, plaid.base, data]) ? 1 : 0;
    failed += await run("offers.test.mjs", [BASE, growth.base]) ? 1 : 0;
  }
} finally {
  await main.stop();
  await fake.close();
  await plaid.close();
  await growth.close();
  await rm(data, { recursive: true, force: true });
}

// ---------- second server, configured like the closed beta behind Tailscale Funnel
const PORT2 = PORT + 1, BASE2 = `http://localhost:${PORT2}`;
const data2 = await mkdtemp(path.join(os.tmpdir(), "mph-beta-"));
const backups = path.join(data2, "backups");
const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
const keyX = createPublicKey(pem).export({ format: "jwk" }).x;
const fake2 = await startFakeGoogle({ clientId: CLIENT_ID, clientSecret: "test-secret", redirectUri: `${BASE2}/api/auth/google/callback` });
const beta = await startServer(PORT2, {
  MPH_DATA_DIR: path.join(data2, "data"), MPH_HOST: "127.0.0.1", MPH_TRUST_PROXY: "1", MPH_RATE_AUTH: "1000",
  MPH_INVITE_CODES: "Beta-Tide-7, second-code", MPH_ALLOWED_EMAILS: "invited@example.com",
  MPH_BACKUP_DIR: backups, MPH_RECEIPT_KEY: Buffer.from(pem).toString("base64"), ...googleEnv(fake2),
});
try {
  if (!beta.up) { console.log("Beta server didn't start:\n" + beta.log); failed++; }
  else failed += await run("deploy.test.mjs", [BASE2, fake2.base, CLIENT_ID, backups, keyX]) ? 1 : 0;
} finally {
  await beta.stop();
  await fake2.close();
  await rm(data2, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} suite(s) failed` : "\nAll suites passed");
process.exit(failed ? 1 : 0);
