// Loop B (Replay): same seed + same inputs replay to the identical world
// hash; any changed input changes it. Built on the CIV-0 settlement run
// (Living Tick v1 branch) and the owner's cross-machine settlement hash.
// Run: node --test test/loop-b.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runCivilization, replayCivilization, settlementReport } from '../lib/civilization.mjs';
import { settlementInputs, inputSha256, verifyAuditChain, auditCompleteness } from '../lib/civ-replay.mjs';
import { canonical } from '../lib/living-tick.mjs';

const GOLDEN = JSON.parse(readFileSync(new URL('../../../evidence/loop-b/golden.json', import.meta.url), 'utf8'));
// The owner's cross-machine settlement hash prefix, reported before this loop
// existed. The pinned golden must agree with it, not just with itself.
const OWNER_SETTLEMENT_PREFIX = 'd2474e09';

const runFrom = (inputs) => runCivilization(inputs);
const replayFrom = (inputs, proposalLog) =>
  replayCivilization({ seed: inputs.seed, agents: inputs.agents, proposalLog });
const logHash = (log) => createHash('sha256').update(canonical(log)).digest('hex');

let cached;
function goldenRun() {
  if (!cached) {
    const inputs = settlementInputs();
    const run = runFrom(inputs);
    cached = { inputs, run, replay: replayFrom(inputs, run.proposalLog) };
  }
  return cached;
}

test('replay_same_seed_same_hash', () => {
  const inputs = settlementInputs();
  const a = runFrom(inputs);
  const b = runFrom(inputs);
  assert.equal(b.hash, a.hash, 'two fresh runs from the same inputs must reach the same world hash');
  assert.equal(logHash(b.proposalLog), logHash(a.proposalLog), 'two fresh runs must propose the same log');
  assert.equal(replayFrom(inputs, a.proposalLog).hash, a.hash, 'seed + proposal log must replay to the run hash');
  // A smaller world too, so the claim is not one lucky configuration.
  const small = settlementInputs({ seed: 7, agents: 32, ticks: 300 });
  const s1 = runFrom(small);
  const s2 = runFrom(small);
  assert.equal(s2.hash, s1.hash);
  assert.equal(replayFrom(small, s1.proposalLog).hash, s1.hash);
});

test('replay_golden_hash_pinned', () => {
  const { inputs, run, replay } = goldenRun();
  assert.equal(canonical(inputs), GOLDEN.canonicalInputs, 'pinned inputs changed');
  assert.equal(inputSha256(inputs), GOLDEN.inputSha256, 'inputSha256 differs from the pinned golden');
  assert.ok(GOLDEN.finalHash.startsWith(OWNER_SETTLEMENT_PREFIX), 'golden disagrees with the owner settlement hash');
  assert.equal(run.hash, GOLDEN.finalHash, 'live world hash differs from the pinned golden');
  assert.equal(replay.hash, GOLDEN.finalHash, 'replayed world hash differs from the pinned golden');
  const chain = verifyAuditChain(run.world.audit);
  assert.equal(chain.head, GOLDEN.auditChainHead, 'audit chain head differs from the pinned golden');
  assert.equal(run.world.audit.length, GOLDEN.auditRecords, 'audit record count differs from the pinned golden');
  const report = settlementReport(run);
  assert.deepEqual(report.population, GOLDEN.population);
  assert.equal(report.structures.complete, GOLDEN.structuresComplete);
  assert.equal(report.economy.trades, GOLDEN.trades);
});

test('replay_input_change_changes_hash', () => {
  const { inputs, run } = goldenRun();
  // Each configuration input, changed alone, changes both hashes.
  for (const change of [{ agents: 63 }, { ticks: 999 }, { learning: false }]) {
    const changed = settlementInputs({ ...inputs, ...change });
    assert.notEqual(inputSha256(changed), inputSha256(inputs), `inputSha256 ignores ${JSON.stringify(change)}`);
    assert.notEqual(runFrom(changed).hash, run.hash, `world hash ignores ${JSON.stringify(change)}`);
  }
  // One proposal changed in the log, everything else equal: the replay hash moves.
  const log = structuredClone(run.proposalLog);
  const entry = log.find((e) => e.tick >= 500 && e.proposals.some((p) => p.kind === 'civ.gather'));
  const idx = entry.proposals.findIndex((p) => p.kind === 'civ.gather');
  entry.proposals[idx] = { sigil: entry.proposals[idx].sigil, kind: 'civ.rest' };
  assert.notEqual(replayFrom(inputs, log).hash, run.hash, 'a changed proposal must change the replay hash');
  // Dropping one tick of proposals changes it too.
  const dropped = run.proposalLog.filter((e) => e.tick !== 700);
  assert.notEqual(replayFrom(inputs, dropped).hash, run.hash, 'a dropped tick must change the replay hash');
});

test('replay_seed_change_changes_hash', () => {
  const { inputs, run } = goldenRun();
  const seen = new Set([run.hash]);
  for (const seed of [1235, 1233, 0, 4321]) {
    const changed = settlementInputs({ ...inputs, seed });
    assert.notEqual(inputSha256(changed), inputSha256(inputs));
    const h = runFrom(changed).hash;
    assert.ok(!seen.has(h), `seed ${seed} collided with an earlier world hash`);
    seen.add(h);
  }
});

test('replay_audit_chain_matches', () => {
  const { run, replay } = goldenRun();
  const live = verifyAuditChain(run.world.audit);
  assert.ok(live.ok, `live audit chain broken: ${live.why}`);
  const again = verifyAuditChain(replay.world.audit);
  assert.ok(again.ok, `replay audit chain broken: ${again.why}`);
  assert.equal(replay.world.audit.length, run.world.audit.length, 'replay wrote a different number of audit records');
  assert.equal(again.head, live.head, 'replay audit chain head differs from the live run');
  for (let i = 0; i < run.world.audit.length; i++) {
    if (run.world.audit[i].chain !== replay.world.audit[i].chain) {
      assert.deepEqual(replay.world.audit[i], run.world.audit[i], `first audit divergence at seq ${i + 1}`);
    }
  }
  const liveDone = auditCompleteness(run.world);
  assert.ok(liveDone.ok, `live run has state changes without audit records: ${liveDone.gaps.join('; ')}`);
  const replayDone = auditCompleteness(replay.world);
  assert.ok(replayDone.ok, `replay has state changes without audit records: ${replayDone.gaps.join('; ')}`);
  assert.equal(live.head, GOLDEN.auditChainHead, 'audit chain head differs from the pinned golden');
});
