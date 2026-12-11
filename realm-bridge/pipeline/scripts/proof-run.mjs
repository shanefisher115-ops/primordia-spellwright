#!/usr/bin/env node
// RealmZero Living Tick v1 — proof run.
// One owner intent ("light the lantern") and the world reacts on its own.
// Prints Loop A's six checks in the world domain. Exit 1 if any check fails.

import { LivingTick, replay, contentHash } from '../lib/living-tick.mjs';

const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok, detail });

// --- main run
const rt = new LivingTick({ seed: 7 });
rt.intent('world.light_lantern', {});
const r = rt.runTick();
console.log(`tick ${r.tick}  version ${r.version}  committed ${r.committed}`);
console.log(`world hash ${r.hash}`);
for (const a of rt.audit) {
  console.log(`  #${a.seq} ${a.outcome.padEnd(9)} ${a.kind} by ${a.proposer}${a.reason ? ` — ${a.reason}` : ''}`);
}
console.log(`dragon: ${rt.world.entities.dragon.state}, embers ${rt.world.entities.dragon.embers}, light ${rt.world.environment.light}`);

// 1 replay determinism
const replayed = replay(7, rt.mutationLog());
check('replay_determinism', contentHash(replayed) === contentHash(rt.world), `live ${contentHash(rt.world).slice(0, 12)} vs replay ${contentHash(replayed).slice(0, 12)}`);

// 2 one-winner claim
const race = new LivingTick({ seed: 7 });
const v = race.world.version;
const w1 = race.submit(race.sign({ kind: 'world.set_storm', proposer: 'kernel.environment', expectedVersion: v, idempotencyKey: 'r1', payload: { storm: 0.2 } }));
const w2 = race.submit(race.sign({ kind: 'world.set_storm', proposer: 'kernel.entity', expectedVersion: v, idempotencyKey: 'r2', payload: { storm: 0.9 } }));
check('one_winner_claim', w1.committed && !w2.committed, `winner committed, loser rejected: ${w2.reason}`);

// 3 audit before visibility
let auditFirst = true;
const av = new LivingTick({ seed: 7, onAudit: (rec, visible) => { if (rec.newHash === visible.hash) auditFirst = false; } });
av.intent('world.light_lantern', {});
av.runTick();
check('audit_before_visibility', auditFirst, 'every audit record existed while the old state was still visible');

// 4 kill-switch cleanliness
const ks = new LivingTick({ seed: 7 });
ks.intent('world.light_lantern', {});
ks.runTick({ midTick: (runtime) => runtime.killKernel('kernel.entity') });
check('kill_switch_no_partial_state',
  ks.world.environment.lanternLit === true && ks.world.entities.dragon.state === 'sleeping' &&
  contentHash(replay(7, ks.mutationLog())) === contentHash(ks.world),
  'entity kernel killed mid-tick: lantern committed, dragon untouched, replay matches');

// 5 fail-closed routing
const fc = new LivingTick({ seed: 7 });
const illegal = fc.submit(fc.sign({ kind: 'world.wake_entity', proposer: 'kernel.entity', expectedVersion: fc.world.version, idempotencyKey: 'f1', payload: { entity: 'dragon' } }));
check('fail_closed_routing', !illegal.committed && fc.world.entities.dragon.state === 'sleeping', `illegal wake rejected: ${illegal.reason}`);

// 6 provenance chain
let chainOk = true;
let prev = null;
for (const a of rt.audit.filter((x) => x.outcome === 'committed')) {
  if (prev && a.prevHash !== prev) chainOk = false;
  prev = a.newHash;
}
check('provenance_chain', chainOk && prev === rt.world.hash, 'committed hashes chain genesis -> current world');

console.log('');
let failed = 0;
for (const c of checks) {
  console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name} — ${c.detail}`);
  if (!c.ok) failed++;
}
process.exit(failed ? 1 : 0);
