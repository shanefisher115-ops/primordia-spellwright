// Bolt adapter tests: jobs in, governed world out. No Bolt server needed —
// the worker is a plain object with run(job, ctx), same shape as workers.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { worldWorker } from '../bolt/world-worker.mjs';

const ctx = { log: () => {}, progress: () => {}, signal: undefined };
const job = (kind, payload = {}) => ({ id: `test-${kind}`, kind, payload });

test('world.intent lights the lantern and the world reacts', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'living-tick-'));
  const events = [];
  const w = worldWorker({ dataDir, broadcast: (m) => events.push(m) });
  const r = await w.run(job('world.intent', { kind: 'world.light_lantern', payload: {} }), ctx);
  assert.equal(r.committed, 3);
  assert.equal(r.world.entities.dragon.state, 'awake');
  assert.ok(existsSync(join(dataDir, 'world.json')));
  assert.ok(existsSync(join(dataDir, 'world-audit.jsonl')));
  assert.equal(events.filter((e) => e.type === 'world.mutation').length, 3);
});

test('world.replay matches the live world', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'living-tick-'));
  const w = worldWorker({ dataDir });
  await w.run(job('world.intent', { kind: 'world.light_lantern', payload: {} }), ctx);
  const r = await w.run(job('world.replay'), ctx);
  assert.equal(r.match, true);
  assert.equal(r.mutations, 3);
});

test('spell-step shape: illuminate cast carries spell provenance into the audit', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'living-tick-'));
  const events = [];
  const w = worldWorker({ dataDir, broadcast: (m) => events.push(m) });
  // Spellwright executor shape: flat string args from the template step.
  const r = await w.run(job('world.intent', { kind: 'world.light_lantern', spell: 'illuminate', caster: 'owner' }), ctx);
  assert.equal(r.committed, 3);
  assert.equal(r.dragon, 'awake');
  const lantern = events.find((e) => e.mutation?.kind === 'world.light_lantern');
  assert.deepEqual(lantern.mutation.provenance, { spell: 'illuminate', caster: 'owner' });
});

test('spell-step shape: wake before lantern is refused on the record, with provenance', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'living-tick-'));
  const w = worldWorker({ dataDir });
  const r = await w.run(job('world.intent', { kind: 'world.wake_entity', entity: 'dragon', spell: 'wake', caster: 'owner' }), ctx);
  assert.equal(r.committed, 0);
  assert.equal(r.dragon, 'sleeping');
  assert.match(r.rejection, /wakes only after the lantern is lit/);
  const replay = await w.run(job('world.replay', { spell: 'chronicle', caster: 'owner' }), ctx);
  assert.equal(replay.match, true);
  assert.equal(replay.mutations, 0);
});

test('world.tick honours a ticks count from a spell step', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'living-tick-'));
  const w = worldWorker({ dataDir });
  const r = await w.run(job('world.tick', { ticks: '3', spell: 'tick', caster: 'owner' }), ctx);
  assert.equal(r.tick, 3);
});

test('world.intent rejects a missing kind instead of guessing', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'living-tick-'));
  const w = worldWorker({ dataDir });
  await assert.rejects(() => w.run(job('world.intent', {}), ctx), /payload.kind is missing/);
});
