// Loop B golden: runs the settlement from its pinned inputs and prints (or,
// with --write, writes) evidence/loop-b/golden.json. The test
// replay_golden_hash_pinned reads that file; this script never edits it
// unless asked.
// Usage: node scripts/loop-b-golden.mjs [--write]
import { writeFileSync, mkdirSync } from 'node:fs';
import { runCivilization, replayCivilization, settlementReport } from '../lib/civilization.mjs';
import { settlementInputs, inputSha256, verifyAuditChain } from '../lib/civ-replay.mjs';
import { canonical } from '../lib/living-tick.mjs';

const inputs = settlementInputs();
const run = runCivilization(inputs);
const replay = replayCivilization({ seed: inputs.seed, agents: inputs.agents, proposalLog: run.proposalLog });
const report = settlementReport(run);
const chain = verifyAuditChain(run.world.audit);
const golden = {
  method: 'runCivilization(settlementInputs()) in realm-bridge/pipeline/lib/civilization.mjs; stateHash() of the final world',
  inputs,
  canonicalInputs: canonical(inputs),
  inputSha256: inputSha256(inputs),
  finalHash: run.hash,
  replayHash: replay.hash,
  auditChainHead: chain.head,
  auditRecords: run.world.audit.length,
  population: report.population,
  structuresComplete: report.structures.complete,
  trades: report.economy.trades,
};
const out = JSON.stringify(golden, null, 2) + '\n';
if (process.argv.includes('--write')) {
  const dir = new URL('../../../evidence/loop-b/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL('golden.json', dir), out);
  console.log('wrote evidence/loop-b/golden.json');
}
process.stdout.write(out);
