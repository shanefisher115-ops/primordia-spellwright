// Living Tick v1 — Loop A's six checks, translated to the world domain.
// Run: node --test test/*.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LivingTick, replay, contentHash, terrainHeight, expectedLight, julesValidate,
} from '../lib/living-tick.mjs';

function proofRun() {
  const rt = new LivingTick({ seed: 7 });
  rt.intent('world.light_lantern', {});
  const r = rt.runTick();
  return { rt, r };
}

test('proof run: one owner intent wakes the world through kernel reactions', () => {
  const { rt } = proofRun();
  assert.equal(rt.world.environment.lanternLit, true);
  assert.equal(rt.world.environment.light, expectedLight(rt.world.environment));
  assert.equal(rt.world.entities.dragon.state, 'awake');
  assert.equal(rt.world.entities.dragon.embers, true);
  const kinds = rt.audit.filter((a) => a.outcome === 'committed').map((a) => a.kind);
  assert.deepEqual(kinds, ['world.light_lantern', 'world.set_light', 'world.wake_entity']);
});

test('check 1 replay determinism: seed + mutation log reproduces the world', () => {
  const { rt } = proofRun();
  const log = rt.mutationLog();
  const a = replay(7, log);
  const b = replay(7, log);
  assert.equal(contentHash(a), contentHash(rt.world));
  assert.equal(contentHash(b), contentHash(a));
});

test('check 2 one-winner claim: conflicting proposals, exactly one commits', () => {
  const rt = new LivingTick({ seed: 7 });
  const v = rt.world.version;
  const p1 = rt.sign({ kind: 'world.set_storm', proposer: 'kernel.environment', expectedVersion: v, idempotencyKey: 'a', payload: { storm: 0.2 } });
  const p2 = rt.sign({ kind: 'world.set_storm', proposer: 'kernel.entity', expectedVersion: v, idempotencyKey: 'b', payload: { storm: 0.9 } });
  const r1 = rt.submit(p1);
  const r2 = rt.submit(p2); // same expectedVersion: stale after p1 commits
  assert.equal(r1.committed, true);
  assert.equal(r2.committed, false);
  assert.match(r2.reason, /stale version/);
  assert.equal(rt.world.environment.storm, 0.2);
  const rejected = rt.audit.filter((a) => a.outcome === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].newHash, rejected[0].prevHash);
});

test('check 3 audit before visibility: record exists while old state is still visible', () => {
  const seen = [];
  const rt = new LivingTick({
    seed: 7,
    onAudit: (rec, visibleWorld) => seen.push({ recHash: rec.newHash, visibleHash: visibleWorld.hash }),
    onVisible: (rec, visibleWorld) => seen.push({ visibleAfter: visibleWorld.hash }),
  });
  rt.intent('world.light_lantern', {});
  rt.runTick();
  const audits = seen.filter((s) => s.recHash);
  assert.ok(audits.length >= 3);
  for (const a of audits) assert.notEqual(a.recHash, a.visibleHash, 'new hash was visible before its audit record');
  // After the run, the last audit record's newHash is the visible world hash.
  const last = rt.audit.at(-1);
  assert.equal(last.newHash, rt.world.hash);
});

test('check 4 kill-switch cleanliness: kernel killed mid-tick leaves no partial state', () => {
  const rt = new LivingTick({ seed: 7 });
  rt.intent('world.light_lantern', {});
  rt.runTick({
    midTick: (runtime) => runtime.killKernel('kernel.entity'),
  });
  // Lantern + light committed; dragon never woke; world is internally consistent.
  assert.equal(rt.world.environment.lanternLit, true);
  assert.equal(rt.world.entities.dragon.state, 'sleeping');
  assert.equal(rt.world.entities.dragon.embers, false);
  // No committed audit entry lacks a matching state transition.
  for (const a of rt.audit.filter((x) => x.outcome === 'committed')) {
    assert.notEqual(a.prevHash, a.newHash);
  }
  // Replay of what did commit still reproduces the world.
  const replayed = replay(7, rt.mutationLog());
  assert.equal(contentHash(replayed), contentHash(rt.world));
});

test('check 5 fail-closed: illegal wake, off-terrain move, dead-kernel routing all reject', () => {
  const rt = new LivingTick({ seed: 7 });
  // Wake before lantern: world law rejects.
  const wake = rt.submit(rt.sign({
    kind: 'world.wake_entity', proposer: 'kernel.entity',
    expectedVersion: rt.world.version, idempotencyKey: 'w1', payload: { entity: 'dragon' },
  }));
  assert.equal(wake.committed, false);
  assert.match(wake.reason, /lantern is lit/);
  assert.equal(rt.world.entities.dragon.state, 'sleeping');

  // Off-terrain move rejects; on-terrain move commits.
  const ground = terrainHeight(7, 5, 5);
  const bad = rt.submit(rt.sign({
    kind: 'world.move_entity', proposer: 'kernel.entity',
    expectedVersion: rt.world.version, idempotencyKey: 'm1', payload: { entity: 'dragon', to: { x: 5, z: 5, y: ground + 3 } },
  }));
  assert.equal(bad.committed, false);
  assert.match(bad.reason, /off-terrain/);
  const good = rt.submit(rt.sign({
    kind: 'world.move_entity', proposer: 'kernel.entity',
    expectedVersion: rt.world.version, idempotencyKey: 'm2', payload: { entity: 'dragon', to: { x: 5, z: 5, y: ground } },
  }));
  assert.equal(good.committed, true);

  // Dead kernel: proposals fail closed, never silently applied.
  rt.killKernel('kernel.entity');
  const dead = rt.submit(rt.sign({
    kind: 'world.move_entity', proposer: 'kernel.entity',
    expectedVersion: rt.world.version, idempotencyKey: 'm3', payload: { entity: 'dragon', to: { x: 6, z: 6, y: terrainHeight(7, 6, 6) } },
  }));
  assert.equal(dead.committed, false);
  assert.match(dead.reason, /fail-closed/);

  // Unknown kind and unknown proposer reject too.
  const v = julesValidate(rt.world, { kind: 'world.teleport', proposer: 'kernel.entity', expectedVersion: rt.world.version, payload: {} }, rt.kernels);
  assert.equal(v.ok, false);
});

test('check 6 provenance: every commit traces to proposer, tick, and hash chain', () => {
  const { rt } = proofRun();
  let prev = null;
  for (const a of rt.audit) {
    assert.ok(a.proposer, 'audit entry missing proposer');
    assert.ok(a.seq > 0);
    if (a.outcome === 'committed') {
      if (prev) assert.equal(a.prevHash, prev, 'hash chain broken');
      prev = a.newHash;
    }
  }
  assert.equal(prev, rt.world.hash);
});

test('determinism: two identical runs produce identical audit outcomes', () => {
  const a = proofRun().rt;
  const b = proofRun().rt;
  assert.equal(a.world.hash, b.world.hash);
  assert.deepEqual(
    a.audit.map((x) => [x.outcome, x.kind, x.proposer]),
    b.audit.map((x) => [x.outcome, x.kind, x.proposer]),
  );
});
