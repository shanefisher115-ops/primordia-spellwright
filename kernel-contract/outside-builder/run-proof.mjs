// One command outside-builder proof:
//   node run-proof.mjs
// Fresh temp profile, install the SDK tarball, run the hostile suite,
// compare the result hash against expected.json, append every run to
// failure-ledger.jsonl with exact output. A rerun never hides a failure.
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const ledgerPath = join(here, "failure-ledger.jsonl");
const expected = JSON.parse(readFileSync(join(here, "expected.json"), "utf8"));
const tarball = join(here, expected.tarball);
const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

function ledger(record) {
  appendFileSync(ledgerPath, JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n");
}

if (!existsSync(tarball)) {
  ledger({ stage: "tarball", ok: false, output: `missing ${expected.tarball}` });
  console.error(`FAIL missing tarball ${expected.tarball}. Run: npm pack ./sdk`);
  process.exit(1);
}
const tarballHash = sha256File(tarball);
if (expected.tarballSha256 && tarballHash !== expected.tarballSha256) {
  ledger({ stage: "tarball-hash", ok: false, output: `expected ${expected.tarballSha256} got ${tarballHash}` });
  console.error("FAIL tarball hash mismatch, recorded in failure-ledger.jsonl");
  process.exit(1);
}
console.log(`tarball=${expected.tarball} sha256=${tarballHash}`);

const fresh = mkdtempSync(join(tmpdir(), "primordia-outside-builder-"));
const env = {
  ...process.env,
  HOME: fresh,
  USERPROFILE: fresh,
  npm_config_cache: join(fresh, ".npm-cache"),
  npm_config_userconfig: join(fresh, ".npmrc"),
};
writeFileSync(join(fresh, "package.json"), JSON.stringify({ name: "outside-builder-fresh", private: true, type: "module" }));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
try {
  execFileSync(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball],
    { cwd: fresh, env, stdio: "pipe", shell: process.platform === "win32" });
} catch (error) {
  const output = String(error.stdout ?? "") + String(error.stderr ?? "");
  ledger({ stage: "install", ok: false, output });
  console.error("FAIL fresh install, exact output in failure-ledger.jsonl");
  process.exit(1);
}
console.log("fresh-install=ok");

copyFileSync(join(here, "suite.mjs"), join(fresh, "suite.mjs"));
let output = "";
let exitCode = 0;
try {
  output = execFileSync(process.execPath, ["suite.mjs"], { cwd: fresh, env, encoding: "utf8" });
} catch (error) {
  exitCode = error.status ?? 1;
  output = String(error.stdout ?? "") + String(error.stderr ?? "");
}
process.stdout.write(output);
const hashLine = output.split("\n").find((l) => l.startsWith("result-hash=")) ?? "";
const resultHash = hashLine.slice("result-hash=".length).trim();
const hashOk = resultHash === expected.resultHash;
const ok = exitCode === 0 && hashOk;
ledger({ stage: "hostile-suite", ok, exitCode, resultHash, expectedHash: expected.resultHash, output });
if (!hashOk) console.error(`FAIL result hash ${resultHash} != expected ${expected.resultHash}, recorded in failure-ledger.jsonl`);
console.log(ok ? "PASS outside-builder clean proof" : "FAIL outside-builder clean proof");
process.exit(ok ? 0 : 1);
