import { test } from "node:test";
import assert from "node:assert/strict";
import { genesis, julesApply, applyTrades, runCivilization, replayCivilization, stateHash } from "../lib/civilization.mjs";

test("settlement run: crowd builds, trades, and replays to the same hash", () => {
  const run = runCivilization({ seed: 1234, agents: 64, ticks: 1000 });
  const replay = replayCivilization({ seed: 1234, agents: 64, proposalLog: run.proposalLog });
  assert.equal(replay.hash, run.hash, "seed + proposal log must replay identically");
  const hearths = run.world.structures.filter((s) => s.kind === "hearth" && s.stage >= 2);
  assert.ok(hearths.length >= 1, "agents raise at least one complete hearth unscripted");
  assert.ok(run.world.stats.trades >= 1, "atomic trades happen");
  assert.ok(run.world.agents.some((a) => a.alive), "settlement survives");
});

test("determinism: same seed, same civilization", () => {
  const a = runCivilization({ seed: 7, agents: 32, ticks: 300 });
  const b = runCivilization({ seed: 7, agents: 32, ticks: 300 });
  assert.equal(a.hash, b.hash);
});

test("trade is atomic: a one-sided offer refuses and stores do not move", () => {
  const world = genesis(1, 4);
  const [a, b] = world.agents;
  a.stores.wood = 2; b.stores.food = 2;
  applyTrades(world, [{ sigil: a.sigil, kind: "civ.trade_offer", give: "wood", want: "food" }]);
  assert.equal(a.stores.wood, 2);
  assert.equal(b.stores.food, 2);
  applyTrades(world, [
    { sigil: a.sigil, kind: "civ.trade_offer", give: "wood", want: "food" },
    { sigil: b.sigil, kind: "civ.trade_accept", counterparty: a.sigil, give: "food", want: "wood" },
  ]);
  assert.equal(a.stores.wood, 1);
  assert.equal(a.stores.food, 2);
  assert.equal(b.stores.food, 1);
});

test("build law: materials, stages in order, no-op refusal", () => {
  const world = genesis(2, 4);
  const a = world.agents[0];
  const poor = julesApply(world, { sigil: a.sigil, kind: "civ.build", blueprint: "hearth" });
  assert.equal(poor.committed, false);
  assert.match(poor.reason, /materials short/);
  a.stores.wood = 3;
  assert.equal(julesApply(world, { sigil: a.sigil, kind: "civ.build", blueprint: "hearth" }).committed, true);
  assert.equal(world.structures[0].stage, 1);
  assert.equal(julesApply(world, { sigil: a.sigil, kind: "civ.build", blueprint: "hearth" }).committed, true);
  assert.equal(world.structures[0].stage, 2);
  const noop = julesApply(world, { sigil: a.sigil, kind: "civ.build", blueprint: "hearth" });
  assert.equal(noop.committed, false);
  assert.match(noop.reason, /no-op/);
});

test("gather depletes and refuses empty cells", () => {
  const world = genesis(3, 4);
  const a = world.agents[0];
  const cell = world.cells[`${a.x},${a.y}`];
  cell.resource = "wood"; cell.amount = 1;
  assert.equal(julesApply(world, { sigil: a.sigil, kind: "civ.gather" }).committed, true);
  assert.equal(cell.amount, 0);
  const empty = julesApply(world, { sigil: a.sigil, kind: "civ.gather" });
  assert.equal(empty.committed, false);
  assert.match(empty.reason, /nothing here/);
});

test("learning: refusal memory beats no memory (ablation)", () => {
  const withLearning = runCivilization({ seed: 1234, agents: 64, ticks: 1000, learning: true });
  const without = runCivilization({ seed: 1234, agents: 64, ticks: 1000, learning: false });
  const share = (r) => {
    const w = r.world.stats.refusalsPerWindow;
    return w.slice(-4).reduce((s, x) => s + x, 0) / 4;
  };
  assert.ok(share(withLearning) < share(without),
    `learning should cut refusal share: with ${share(withLearning)}%, without ${share(without)}%`);
});

test("audit chain: every record links to the previous", () => {
  const run = runCivilization({ seed: 5, agents: 16, ticks: 120 });
  const audit = run.world.audit;
  assert.ok(audit.length > 50);
  assert.equal(audit[0].prev, "genesis");
  for (let i = 1; i < audit.length; i++) assert.equal(audit[i].prev, audit[i - 1].chain);
  assert.ok(stateHash(run.world).length === 64);
});
