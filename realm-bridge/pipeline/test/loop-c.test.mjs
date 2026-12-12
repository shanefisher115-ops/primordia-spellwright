// Loop C (Rejection): a policy-violating mutation is refused with a stated
// reason, the refusal is audit-stamped, and state is provably unchanged.
// Every expected policy id comes from the validator's own registry.
// Run: node --test test/loop-c.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  LivingTick, POLICIES, POLICY, julesValidate, terrainHeight, canonical, hashOf, replay, contentHash,
} from '../lib/living-tick.mjs';

const SEED = 7;

/** Proposal builder; sign with rt.sign(). */
const prop = (rt, proposer, kind, payload, extra = {}) => ({
  kind, proposer, expectedVersion: rt.world.version, idempotencyKey: `${proposer}:${kind}:${rt.audit.length}`, payload, ...extra,
});

/** Policy violations a registered, live, correctly-signed kernel can propose at genesis+1. */
function violations(rt) {
  const g = terrainHeight(SEED, 5, 5);
  return [
    [POLICY.WAKE_NEEDS_LANTERN, prop(rt, 'kernel.entity', 'world.wake_entity', { entity: 'dragon' })],
    [POLICY.WAKE_NOT_CREATURE, prop(rt, 'kernel.entity', 'world.wake_entity', { entity: 'lantern' })],
    [POLICY.MOVE_OFF_TERRAIN, prop(rt, 'kernel.entity', 'world.move_entity', { entity: 'dragon', to: { x: 5, z: 5, y: g + 3 } })],
    [POLICY.MOVE_BOUNDS, prop(rt, 'kernel.entity', 'world.move_entity', { entity: 'dragon', to: { x: 80, z: 0, y: 0 } })],
    [POLICY.MOVE_NO_ENTITY, prop(rt, 'kernel.entity', 'world.move_entity', { entity: 'griffin', to: { x: 1, z: 1, y: 0 } })],
    [POLICY.MOVE_NONNUMERIC, prop(rt, 'kernel.entity', 'world.move_entity', { entity: 'dragon', to: { x: 'a' } })],
    [POLICY.STORM_RANGE, prop(rt, 'kernel.environment', 'world.set_storm', { storm: 1.5 })],
    [POLICY.NOOP, prop(rt, 'kernel.environment', 'world.set_storm', { storm: rt.world.environment.storm })],
    [POLICY.LIGHT_CURVE, prop(rt, 'kernel.environment', 'world.set_light', { light: 0.99 })],
    [POLICY.KIND_ALLOWLIST, prop(rt, 'kernel.environment', 'world.teleport', {})],
    [POLICY.STALE_VERSION, prop(rt, 'kernel.environment', 'world.set_storm', { storm: 0.3 }, { expectedVersion: rt.world.version + 5 })],
  ];
}

/** A runtime one commit past genesis, so "unchanged" is not just "still genesis". */
function warmRuntime(opts = {}) {
  const rt = new LivingTick({ seed: SEED, ...opts });
  const r = rt.submit(rt.sign(prop(rt, 'kernel.environment', 'world.set_storm', { storm: 0.2 })));
  assert.equal(r.committed, true, 'setup commit failed');
  return rt;
}

/** Records every assignment to rt.world: a rejection must make none. */
function trapWorldWrites(rt) {
  let backing = rt.world;
  const writes = [];
  Object.defineProperty(rt, 'world', {
    configurable: true, enumerable: true,
    get: () => backing,
    set: (v) => { writes.push(v?.hash); backing = v; },
  });
  return writes;
}

/** Proxies an object and records which top-level properties were read. */
function readTrace(target) {
  const reads = new Set();
  const proxy = new Proxy(target, { get(t, k, r) { if (typeof k === 'string') reads.add(k); return Reflect.get(t, k, r); } });
  return { proxy, reads };
}

const assertRegistered = (policyId) => {
  assert.ok(POLICIES[policyId], `policy '${policyId}' is not in the validator registry`);
  assert.equal(POLICIES[policyId].id, policyId);
};

test('reject_policy_violation_refused_with_reason', () => {
  const rt = warmRuntime();
  for (const [policyId, raw] of violations(rt)) {
    const before = rt.audit.length;
    let r;
    assert.doesNotThrow(() => { r = rt.submit(rt.sign(raw)); }, `${policyId}: refusal must be a verdict, not an exception`);
    assert.equal(r.committed, false, `${policyId}: violation was accepted`);
    assert.equal(r.policyId, policyId, `expected ${policyId}, got ${r.policyId} (${r.reason})`);
    assertRegistered(r.policyId);
    assert.ok(r.reason.startsWith(`${policyId}: `) && r.reason.length > policyId.length + 2, `reason must name the policy and say why: '${r.reason}'`);
    assert.equal(rt.audit.length, before + 1, `${policyId}: refusal was dropped without an audit record`);
    assert.equal(rt.audit.at(-1).policyId, policyId);
  }
  // Malformed input is a recorded refusal too, never a throw.
  for (const bad of [null, 42, 'world.wake_entity']) {
    let r;
    assert.doesNotThrow(() => { r = rt.submit(bad); });
    assert.equal(r.committed, false);
    assert.equal(r.policyId, POLICY.MALFORMED);
  }
});

test('reject_state_hash_unchanged', () => {
  let visible = 0;
  const rt = warmRuntime({ onVisible: () => { visible++; } });
  visible = 0;
  const writes = trapWorldWrites(rt);
  // Sanity: the trap sees a commit.
  const ok = rt.submit(rt.sign(prop(rt, 'kernel.environment', 'world.set_storm', { storm: 0.3 })));
  assert.equal(ok.committed, true);
  assert.ok(writes.length >= 1, 'world-write trap did not see a committed mutation');
  writes.length = 0; visible = 0;

  const cases = violations(rt).map(([id, p]) => [id, rt.sign(p)]);
  cases.push([POLICY.IDENTITY_MISSING, prop(rt, 'kernel.entity', 'world.wake_entity', { entity: 'dragon' })]);
  for (const [policyId, proposal] of cases) {
    const snap = canonical(rt.world);
    const hash = rt.world.hash;
    const version = rt.world.version;
    assert.equal(hashOf({ ...rt.world, hash: undefined }), hash, 'world hash did not match its content before the test');
    const r = rt.submit(proposal);
    assert.equal(r.committed, false, `${policyId} committed`);
    assert.equal(writes.length, 0, `${policyId}: world was reassigned during a refusal (seen hashes ${writes.join(', ')})`);
    assert.equal(visible, 0, `${policyId}: a refusal made a state visible`);
    assert.equal(rt.world.hash, hash, `${policyId}: world hash changed`);
    assert.equal(hashOf({ ...rt.world, hash: undefined }), hash, `${policyId}: world content changed under an unchanged hash`);
    assert.equal(canonical(rt.world), snap, `${policyId}: world bytes changed`);
    assert.equal(rt.world.version, version, `${policyId}: version consumed`);
    const rec = rt.audit.at(-1);
    assert.equal(rec.prevHash, hash);
    assert.equal(rec.newHash, hash);
  }
});

test('reject_audit_record_exists', () => {
  const rt = warmRuntime();
  rt.submit(rt.sign(prop(rt, 'kernel.environment', 'world.set_storm', { storm: 0.4 })));
  const signed = rt.sign(prop(rt, 'kernel.entity', 'world.wake_entity', { entity: 'dragon' }));
  const seqBefore = rt.audit.at(-1).seq;
  const r = rt.submit(signed);
  assert.equal(r.committed, false);
  const rec = rt.audit.at(-1);
  assert.equal(rec.outcome, 'rejected');
  assert.equal(rec.policyId, POLICY.WAKE_NEEDS_LANTERN);
  assertRegistered(rec.policyId);
  assert.ok(rec.reason.startsWith(`${rec.policyId}: `));
  assert.deepEqual(rec.identity, { sigil: 'kernel.entity', stamp: signed.identity.stamp, verified: true }, 'identity stamp missing from the refusal record');
  assert.equal(rec.proposer, 'kernel.entity');
  assert.equal(rec.kind, 'world.wake_entity');
  assert.equal(rec.seq, seqBefore + 1, 'refusal is not at the next sequence position');
  assert.equal(rec.tick, rt.world.tick);
  assert.equal(rec.prevHash, rt.world.hash);
  assert.equal(rec.newHash, rt.world.hash);

  // A forged identity is recorded too, stamped as unverified.
  const forged = { ...signed, identity: { sigil: 'kernel.entity', stamp: randomBytes(32).toString('hex') } };
  rt.submit(forged);
  const frec = rt.audit.at(-1);
  assert.equal(frec.seq, rec.seq + 1);
  assert.equal(frec.policyId, POLICY.IDENTITY_FORGED);
  assert.deepEqual(frec.identity, { sigil: 'kernel.entity', stamp: forged.identity.stamp, verified: false });

  // Sequence numbers are gapless across commits and refusals.
  rt.audit.forEach((a, i) => assert.equal(a.seq, i + 1, `gap in audit sequence at position ${i + 1}`));
});

test('reject_then_accept_still_lands', () => {
  const rt = new LivingTick({ seed: SEED });
  const v0 = rt.world.version;
  const refused = rt.submit(rt.sign(prop(rt, 'kernel.entity', 'world.wake_entity', { entity: 'dragon' })));
  assert.equal(refused.committed, false);
  assert.equal(refused.policyId, POLICY.WAKE_NEEDS_LANTERN);
  // The refusal consumed no version: a proposal at the same version lands.
  const landed = rt.submit(rt.sign(prop(rt, 'kernel.environment', 'world.set_storm', { storm: 0.2 }, { expectedVersion: v0 })));
  assert.equal(landed.committed, true, `accept after reject did not land: ${landed.reason}`);
  assert.equal(rt.world.version, v0 + 1);
  assert.equal(rt.world.environment.storm, 0.2);
  // The world still runs: lantern intent, light reaction, dragon wakes.
  rt.intent('world.light_lantern', {});
  rt.runTick();
  assert.equal(rt.world.environment.lanternLit, true);
  assert.equal(rt.world.entities.dragon.state, 'awake');
  const outcomes = rt.audit.map((a) => [a.outcome, a.kind]);
  assert.deepEqual(outcomes.slice(0, 2), [['rejected', 'world.wake_entity'], ['committed', 'world.set_storm']]);
  assert.equal(contentHash(replay(SEED, rt.mutationLog())), contentHash(rt.world));
});

test('reject_identity_required', () => {
  const rt = warmRuntime();
  const legal = () => prop(rt, 'kernel.environment', 'world.set_storm', { storm: 0.25 }); // would commit if identity were skipped
  const illegal = () => prop(rt, 'kernel.entity', 'world.wake_entity', { entity: 'dragon' });
  const env = rt.sign(legal());
  const ent = rt.sign({ ...legal(), proposer: 'kernel.entity' });
  const cases = [
    ['missing (legal payload)', POLICY.IDENTITY_MISSING, legal()],
    ['missing (illegal payload)', POLICY.IDENTITY_MISSING, illegal()],
    ['stamp without sigil', POLICY.IDENTITY_MISSING, { ...legal(), identity: { stamp: env.identity.stamp } }],
    ['unknown sigil', POLICY.IDENTITY_UNKNOWN, { ...legal(), proposer: 'kernel.ghost', identity: { sigil: 'kernel.ghost', stamp: env.identity.stamp } }],
    ['sigil/proposer mismatch', POLICY.IDENTITY_FORGED, { ...env, proposer: 'owner' }],
    ['payload tampered after signing', POLICY.IDENTITY_FORGED, { ...env, payload: { storm: 0.9 } }],
    ["another kernel's stamp", POLICY.IDENTITY_FORGED, { ...env, identity: { sigil: 'kernel.environment', stamp: ent.identity.stamp } }],
    ['random stamp', POLICY.IDENTITY_FORGED, { ...legal(), identity: { sigil: 'kernel.environment', stamp: randomBytes(32).toString('hex') } }],
    ['non-hex stamp', POLICY.IDENTITY_FORGED, { ...legal(), identity: { sigil: 'kernel.environment', stamp: 'trust-me' } }],
  ];
  // Each case again with a high-confidence advisor attached: confidence opens no door.
  const all = cases.flatMap(([name, id, p]) => [[name, id, p], [`${name} + advice 0.95`, id, { ...p, advice: { advisor: 'local-model', confidence: 0.95, rationale: 'looks fine' } }]]);
  const advisorReads = [];
  for (const [name, policyId, proposal] of all) {
    // Refused before policy evaluation: the validator never reads world state
    // or the advice when identity fails.
    const world = readTrace(rt.world);
    const p = readTrace(proposal);
    const verdict = julesValidate(world.proxy, p.proxy, rt.kernels);
    assert.equal(verdict.ok, false, `${name}: accepted`);
    assert.equal(verdict.policyId, policyId, `${name}: expected ${policyId}, got ${verdict.policyId} (${verdict.reason})`);
    assertRegistered(verdict.policyId);
    assert.equal(POLICIES[verdict.policyId].stage, 'identity');
    assert.deepEqual([...world.reads], [], `${name}: policy evaluation read world state (${[...world.reads]}) before identity was settled`);
    if (p.reads.has('advice')) advisorReads.push(name);

    const hash = rt.world.hash;
    const r = rt.submit(proposal);
    assert.equal(r.committed, false, `${name}: committed through the runtime`);
    assert.equal(r.policyId, policyId);
    assert.equal(rt.world.hash, hash, `${name}: state changed`);
    assert.equal(rt.audit.at(-1).policyId, policyId);
    assert.equal(rt.audit.at(-1).identity.verified, false);
  }
  assert.deepEqual(advisorReads, [], `validator read the advice in: ${advisorReads.join('; ')}`);
  // A dead kernel's genuine stamp is refused at the identity stage too.
  rt.killKernel('kernel.environment');
  const dead = rt.submit(rt.sign(legal()));
  assert.equal(dead.policyId, POLICY.KERNEL_DEAD);
  assert.equal(POLICIES[dead.policyId].stage, 'identity');
});

test('reject_advisor_confidence_irrelevant', () => {
  // Through the runtime: an owner intent with a 0.98-confidence advisor.
  const rt = new LivingTick({ seed: SEED });
  rt.kernels.get('owner').advise = () => ({ advisor: 'local-model', confidence: 0.98, rationale: 'the dragon should wake now' });
  rt.intent('world.wake_entity', { entity: 'dragon' });
  rt.runTick();
  const rec = rt.audit.at(-1);
  assert.equal(rec.outcome, 'rejected');
  assert.equal(rec.policyId, POLICY.WAKE_NEEDS_LANTERN);
  assert.equal(rec.advice.confidence, 0.98, 'advice was not recorded with the refusal');
  assert.equal(rt.world.entities.dragon.state, 'sleeping');
  assert.equal(rt.world.version, 0);

  // Directly: the verdict is identical at every confidence, and advice is never read.
  const base = rt.sign(prop(rt, 'kernel.entity', 'world.wake_entity', { entity: 'dragon' }));
  const advisorReads = [];
  const verdicts = [undefined, 0, 0.5, 0.9, 0.98, 1].map((c) => {
    const proposal = c === undefined ? base : { ...base, advice: { advisor: 'local-model', confidence: c, rationale: 'wake' } };
    const t = readTrace(proposal);
    const v = julesValidate(rt.world, t.proxy, rt.kernels);
    if (t.reads.has('advice')) advisorReads.push(c);
    return canonical({ ok: v.ok, policyId: v.policyId, reason: v.reason });
  });
  assert.equal(new Set(verdicts).size, 1, `verdict changed with confidence: ${verdicts.join(' | ')}`);
  assert.equal(JSON.parse(verdicts[0]).policyId, POLICY.WAKE_NEEDS_LANTERN);

  // A forged proposal at 0.98 is still refused at identity.
  const forged = { ...rt.sign(prop(rt, 'kernel.environment', 'world.set_storm', { storm: 0.3 })), proposer: 'kernel.entity',
    identity: { sigil: 'kernel.entity', stamp: randomBytes(32).toString('hex') }, advice: { advisor: 'local-model', confidence: 0.98, rationale: 'trust me' } };
  const fr = rt.submit(forged);
  assert.equal(fr.committed, false);
  assert.equal(fr.policyId, POLICY.IDENTITY_FORGED);

  // And low confidence does not block a legal proposal: confidence is irrelevant both ways.
  const low = { ...rt.sign(prop(rt, 'kernel.environment', 'world.set_storm', { storm: 0.3 })), advice: { advisor: 'local-model', confidence: 0.01, rationale: 'unsure' } };
  assert.equal(rt.submit(low).committed, true);
  assert.deepEqual(advisorReads, [], `validator read the advice at confidence ${advisorReads.join(', ')}`);
});
