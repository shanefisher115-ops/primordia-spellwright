// Loop B / Loop C mutation breaks. Each break is a test-only patch applied
// to a throwaway copy of the pipeline; the real lib/ is never touched. For
// every break this runs the loop's named tests against the patched copy and
// records which tests fail and their first failure line. A break that no
// named test catches is reported as a finding, not hidden.
// Usage: node scripts/loop-bc-breaks.mjs [--write]   (writes evidence/loop-bc/breaks.json)
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pipeline = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(pipeline, '../..');

const CIV = 'lib/civilization.mjs';
const LT = 'lib/living-tick.mjs';

export const BREAKS = [
  {
    id: 'B1', loop: 'B', title: 'wall-clock injection into a tick decision',
    file: CIV, edits: [['  const hungry = a.energy < 45;\n', '  const hungry = a.energy < 45 + Number(process.hrtime.bigint() % 2n); // BREAK B1\n']],
  },
  {
    id: 'B2', loop: 'B', title: 'insertion-order hash-map iteration (resource index re-inserted on every gather, so tie-breaks follow touch history)',
    file: CIV, edits: [[
      '    cell.amount -= yieldAmt;\n',
      '    cell.amount -= yieldAmt;\n    if (world.resourceIndex) { // BREAK B2: delete + re-insert, like Map.delete/Map.set\n      const list = world.resourceIndex[cell.resource];\n      const i = list.findIndex((q) => q.x === agent.x && q.y === agent.y);\n      if (i >= 0) list.push(...list.splice(i, 1));\n    }\n',
    ]],
  },
  {
    id: 'B3', loop: 'B', title: 'unseeded RNG in an agent decision',
    file: CIV, edits: [['export function decide(world, a) {\n', 'export function decide(world, a) {\n  if (Math.random() < 0.02) return { sigil: a.sigil, kind: "civ.rest" }; // BREAK B3\n']],
  },
  {
    id: 'B4', loop: 'B', title: 'skipped audit append (trade commits)',
    file: CIV, edits: [[
      '  audit(world, kind, agent ? agent.sigil : "kernel", "committed", null, detail);\n  return { committed: true };',
      '  if (kind !== "civ.trade") audit(world, kind, agent ? agent.sigil : "kernel", "committed", null, detail); // BREAK B4\n  return { committed: true };',
    ]],
  },
  {
    id: 'C1', loop: 'C', title: 'validator accepts on violation (every law-stage refusal becomes ok)',
    file: LT, edits: [[
      '  const reject = (policyId, detail) => {\n',
      "  const reject = (policyId, detail) => {\n    if (POLICIES[policyId]?.stage === 'law') return { ok: true, identity }; // BREAK C1\n",
    ]],
  },
  {
    id: 'C2', loop: 'C', title: 'audit append skipped on the rejection path',
    file: LT, edits: [["      this.#record({\n        outcome: 'rejected',", "      false && this.#record({ // BREAK C2\n        outcome: 'rejected',"]],
  },
  {
    id: 'C3', loop: 'C', title: 'apply-then-inverse-rollback (mutation applied and made visible, then restored on refusal)',
    file: LT, edits: [
      [
        '  submit(proposal) {\n    const verdict = julesValidate(this.world, proposal, this.kernels);\n    if (!verdict.ok) {\n',
        '  submit(proposal) {\n    // BREAK C3: apply first, validate, roll back with the inverse on refusal.\n    const before = this.world;\n    let tentative = null;\n    try { tentative = applyMutation(before, proposal); } catch { tentative = null; }\n    if (tentative) { this.world = tentative; if (this.onVisible) this.onVisible(null, this.world); }\n    const verdict = julesValidate(before, proposal, this.kernels);\n    if (!verdict.ok) {\n      this.world = before;\n',
      ],
      ['    const prev = this.world;\n    const next = applyMutation(prev, proposal);', '    this.world = before;\n    const prev = this.world;\n    const next = applyMutation(prev, proposal);'],
    ],
  },
  {
    id: 'C4', loop: 'C', title: 'identity bypass at advisor confidence >= 0.9',
    file: LT, edits: [
      ['  const stamp = proposal.identity;\n', "  const bypass = proposal.advice?.confidence >= 0.9; // BREAK C4\n  const stamp = bypass && !proposal.identity?.sigil ? { sigil: String(proposal.proposer), stamp: '' } : proposal.identity;\n"],
      ['  if (proposal.proposer !== stamp.sigil) {', '  if (!bypass && proposal.proposer !== stamp.sigil) {'],
      ["  if (typeof kernel.verify !== 'function' || !kernel.verify(proposal)) {", "  if (!bypass && (typeof kernel.verify !== 'function' || !kernel.verify(proposal))) {"],
    ],
  },
];

const TEST_FILE = { B: 'test/loop-b.test.mjs', C: 'test/loop-c.test.mjs' };

function stage() {
  const root = mkdtempSync(path.join(tmpdir(), 'loop-bc-break-'));
  const dst = path.join(root, 'realm-bridge', 'pipeline');
  for (const d of ['lib', 'test']) cpSync(path.join(pipeline, d), path.join(dst, d), { recursive: true });
  cpSync(path.join(pipeline, 'package.json'), path.join(dst, 'package.json'));
  cpSync(path.join(repo, 'evidence'), path.join(root, 'evidence'), { recursive: true });
  return { root, dst };
}

function applyEdits(dst, file, edits) {
  const p = path.join(dst, file);
  let s = readFileSync(p, 'utf8');
  for (const [from, to] of edits) {
    const n = s.split(from).length - 1;
    if (n !== 1) throw new Error(`patch anchor found ${n} times in ${file}: ${JSON.stringify(from.slice(0, 80))}`);
    s = s.replace(from, () => to);
  }
  writeFileSync(p, s);
}

/** Parses node's TAP output into per-test results with the first failure line. */
function parseTap(out) {
  const results = [];
  const lines = out.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(not ok|ok) \d+ - (\S+)/);
    if (!m) continue;
    const r = { name: m[2], pass: m[1] === 'ok' };
    if (!r.pass) {
      for (let j = i + 1; j < lines.length && !/^(not ok|ok) \d+ - /.test(lines[j]); j++) {
        const em = lines[j].match(/^\s+error: (.*)$/);
        if (em && !r.error) {
          r.error = em[1] === "|-" || em[1] === '>-' ? lines[j + 1].trim() : em[1].replace(/^'|'$/g, '');
        }
        const xm = lines[j].match(/^\s+(expected|actual): (.+)$/);
        if (xm && r[xm[1]] === undefined) r[xm[1]] = xm[2].replace(/^'|'$/g, '');
        const lm = lines[j].match(/^\s+location: '(.*)'$/);
        if (lm && !r.location) r.location = lm[1].replace(/^.*realm-bridge\/pipeline\//, '');
      }
    }
    results.push(r);
  }
  return results;
}

function run(dst, loop) {
  const res = spawnSync(process.execPath, ['--test', '--test-reporter=tap', TEST_FILE[loop]], { cwd: dst, encoding: 'utf8', maxBuffer: 64 << 20 });
  return parseTap(res.stdout + res.stderr);
}

const only = process.argv.slice(2).filter((a) => /^[BC]\d$/.test(a));
const report = { generatedBy: 'realm-bridge/pipeline/scripts/loop-bc-breaks.mjs', node: process.version, controls: {}, breaks: [] };
for (const loop of ['B', 'C']) {
  if (only.length && !only.some((o) => o[0] === loop)) continue;
  const { root, dst } = stage();
  const results = run(dst, loop);
  rmSync(root, { recursive: true, force: true });
  report.controls[loop] = results;
  console.log(`control ${loop}: ${results.filter((r) => r.pass).length}/${results.length} pass (unpatched copy)`);
}
for (const brk of BREAKS) {
  if (only.length && !only.includes(brk.id)) continue;
  const { root, dst } = stage();
  applyEdits(dst, brk.file, brk.edits);
  const results = run(dst, brk.loop);
  rmSync(root, { recursive: true, force: true });
  const failed = results.filter((r) => !r.pass);
  const entry = { id: brk.id, title: brk.title, file: brk.file, caught: failed.length > 0, failed, passed: results.filter((r) => r.pass).map((r) => r.name) };
  report.breaks.push(entry);
  console.log(`\n${brk.id} ${brk.title}: ${entry.caught ? 'CAUGHT' : 'NOT CAUGHT (finding)'}`);
  for (const f of failed) {
    const ea = f.expected !== undefined || f.actual !== undefined ? ` [expected ${f.expected ?? '?'}, actual ${f.actual ?? '?'}]` : '';
    console.log(`  FAIL ${f.name}: ${f.error ?? '(no error line)'}${ea}${f.location ? ` @ ${f.location}` : ''}`);
  }
  if (entry.passed.length) console.log(`  still pass: ${entry.passed.join(', ')}`);
}
if (process.argv.includes('--write')) {
  mkdirSync(path.join(repo, 'evidence', 'loop-bc'), { recursive: true });
  writeFileSync(path.join(repo, 'evidence', 'loop-bc', 'breaks.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('\nwrote evidence/loop-bc/breaks.json');
}
process.exitCode = report.breaks.every((b) => b.caught) ? 0 : 1;
