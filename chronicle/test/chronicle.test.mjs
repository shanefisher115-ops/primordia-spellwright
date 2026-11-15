import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createChronicle, story, ancestors, descendants, find, canonical } from "../chronicle.mjs";

const sha = t => createHash("sha256").update(t, "utf8").digest("hex");
const workspace = () => createChronicle({ genesis: sha("test-v1"), hash: (prev, text) => sha(`${prev}:${text}`) });

test("append numbers entries and keeps only the fields that were set", () => {
  const c = workspace(), log = [];
  const a = c.append(log, { type: "made", actor: undefined, cause: undefined });
  const b = c.append(log, { type: "used", cause: [a.seq, a.seq] });
  assert.deepEqual(log, [{ seq: 1, type: "made" }, { seq: 2, type: "used", cause: 1 }]);
  assert.equal(b.seq, 2);
});

test("cause and approves must name earlier entries", () => {
  const c = workspace(), log = [];
  c.append(log, { type: "made" });
  assert.throws(() => c.append(log, { type: "x", cause: 2 }), /isn't an earlier entry/);
  assert.throws(() => c.append(log, { type: "x", approves: 0 }), /isn't an earlier entry/);
  assert.throws(() => c.append(log, { type: "x", cause: "1" }), /isn't an earlier entry/);
  assert.equal(log.length, 1);
});

test("the chain breaks at the first edited, removed or inserted entry", () => {
  const c = workspace(), log = [];
  for (let i = 0; i < 5; i++) c.append(log, { type: "step", n: i });
  const head = c.seal(log);
  assert.deepEqual(c.audit(log), { intact: true, head, length: 5 });
  assert.equal(c.seal(log), head, "sealing twice changes nothing");

  const edited = structuredClone(log); edited[2].n = 99;
  assert.deepEqual(c.audit(edited), { intact: false, brokenAt: 2 });
  const removed = structuredClone(log); removed.splice(1, 1);
  assert.deepEqual(c.audit(removed), { intact: false, brokenAt: 1 });
  const inserted = structuredClone(log); inserted.splice(3, 0, { seq: 9, type: "forged", h: "0".repeat(64) });
  assert.deepEqual(c.audit(inserted), { intact: false, brokenAt: 3 });
});

test("a log written before seq existed keeps its hashes and can be continued", () => {
  const c = workspace(), genesis = sha("test-v1");
  // Chained by hand the way older code did it: no seq, no actor, no cause.
  const old = [{ type: "a", at: 1 }, { type: "b", at: 2 }];
  let prev = genesis;
  for (const e of old) { e.h = sha(`${prev}:${canonical({ type: e.type, at: e.at })}`); prev = e.h; }
  assert.equal(c.audit(old).intact, true);
  const next = c.append(old, { type: "c", at: 3, cause: 2 });
  assert.equal(next.seq, 3);
  c.seal(old);
  assert.equal(c.audit(old).intact, true);
  assert.equal(find(old, 2).type, "b");
  assert.deepEqual(ancestors(old, 3).map(e => e.type), ["b"]);
});

test("story answers who, why, what caused it, who approved it and what it became", () => {
  const c = workspace(), log = [];
  const order = c.append(log, { type: "order.placed", actor: "person:customer" });
  const design = c.append(log, { type: "part.designed", cause: order.seq, why: "for the order" });
  c.append(log, { type: "unrelated" });
  const check = c.append(log, { type: "design.checked", actor: "agent:spec", approves: design.seq });
  const part = c.append(log, { type: "part.machined", actor: "agent:cnc", cause: design.seq });
  const signoff = c.append(log, { type: "part.signed-off", actor: "person:inspector", approves: part.seq });
  const shipped = c.append(log, { type: "part.shipped", cause: part.seq });

  const s = story(log, part.seq, { owner: "person:owner" });
  assert.equal(s.who, "agent:cnc");
  assert.deepEqual(s.causes.map(e => [e.type, e.actor]), [["part.designed", "person:owner"], ["order.placed", "person:customer"]]);
  assert.deepEqual(s.approvals.map(e => e.seq), [check.seq, signoff.seq], "approvals of the part and of what it was made from");
  assert.deepEqual(s.effects.map(e => e.seq), [shipped.seq]);
  assert.equal(story(log, design.seq).why, "for the order");
  assert.deepEqual(descendants(log, order.seq).map(e => e.type), ["part.designed", "part.machined", "part.shipped"]);
  assert.equal(story(log, 99), null);
});

test("an entry that approves what it follows from is not listed as its own approval", () => {
  const c = workspace(), log = [];
  const run = c.append(log, { type: "run", actor: "agent:cnc" });
  const signoff = c.append(log, { type: "completed", actor: "reviewer:ada", cause: run.seq, approves: run.seq });
  assert.deepEqual(story(log, signoff.seq).approvals, []);
  assert.deepEqual(story(log, run.seq).approvals.map(e => e.seq), [signoff.seq], "it still vouches for the run");
});

test("the same module carries a deterministic simulation's chain (no clock, FNV, its own hash field)", () => {
  // The shape of the Atlas event chain: a counter instead of a clock, FNV-1a instead of SHA-256.
  const fnv = (str, seed) => { let h = seed >>> 0; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; };
  const hex = n => n.toString(16).padStart(8, "0");
  const run = () => {
    const c = createChronicle({ genesis: hex(fnv("seed:7", 0x811c9dc5)), hash: (prev, text) => hex(fnv(text, parseInt(prev, 16))), hashField: "fp" });
    const log = [];
    const born = c.append(log, { cycle: 1, kind: "birth", actor: "founder-0" });
    const taught = c.append(log, { cycle: 3, kind: "teaching", actor: "founder-0", cause: born.seq, student: "founder-0-f1" });
    c.append(log, { cycle: 9, kind: "founding", actor: "founder-0-f1", cause: taught.seq, institution: "inst-1" });
    return { c, log, head: c.seal(log) };
  };
  const a = run(), b = run();
  assert.equal(a.head, b.head, "same inputs, same fingerprint");
  assert.equal(a.c.audit(a.log).intact, true);
  assert.deepEqual(story(a.log, 3).causes.map(e => e.kind), ["teaching", "birth"], "who taught the founder");
});
