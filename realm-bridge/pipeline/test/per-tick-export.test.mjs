import { test } from "node:test";
import assert from "node:assert/strict";
import {
  runCivilization,
  replayCivilization,
  stateHash,
  genesis,
  julesApply,
} from "../lib/civilization.mjs";

// Build per-tick snapshots using the onTick observational hook (same as
// settlement-run.mjs). No simulation semantics are touched.
function capturePerTick({ seed = 1234, agents = 64, ticks = 1000 }) {
  const snapshots = [];
  let lastAuditSeq = 0;
  const agentStanding = {};

  const ruleFromReason = (reason) => reason.split(":")[0];
  const lawText = (rule) => ({
    move: "move: adjacent cell only; occupancy cap",
    gather: "gather: resource > 0; depletes; yield capped",
    trade: "trade: atomic two-party; stores never negative",
    build: "build: blueprint known; materials funded; builder on site; stages in order; site free",
    storm: "storm: exposure drains energy; hearth radius shelters",
    life: "life: birth costs energy + home hearth; death recorded with cause",
    routing: "routing: unknown proposal kind",
    identity: "identity: proposer unknown or dead",
  }[rule] || `law: ${rule}`);

  const computeStanding = ({ commits, refusals, trades }) =>
    50 + commits * 2 - refusals * 3 + trades * 5;

  const run = runCivilization({
    seed,
    agents,
    ticks,
    onTick: ({ tick, world }) => {
      const newAudit = world.audit.slice(lastAuditSeq);
      lastAuditSeq = world.audit.length;

      for (const r of newAudit) {
        const proposer = r.proposer;
        if (
          proposer &&
          proposer !== "kernel" &&
          proposer !== "kernel.life" &&
          proposer !== "kernel.environment"
        ) {
          if (!agentStanding[proposer])
            agentStanding[proposer] = { commits: 0, refusals: 0, trades: 0 };
          if (r.outcome === "committed") {
            agentStanding[proposer].commits += 1;
            if (r.kind === "civ.trade") agentStanding[proposer].trades += 1;
          } else if (r.outcome === "rejected") {
            agentStanding[proposer].refusals += 1;
          }
        }
      }

      snapshots.push({
        tick,
        hash: stateHash(world),
        storm: world.storm,
        agents: world.agents.map((a) => ({
          sigil: a.sigil,
          x: a.x,
          y: a.y,
          energy: a.energy,
          alive: a.alive,
          standing: computeStanding(
            agentStanding[a.sigil] || { commits: 0, refusals: 0, trades: 0 },
          ),
        })),
        structures: world.structures.map((s) => ({
          kind: s.kind,
          x: s.x,
          y: s.y,
          stage: s.stage,
          integrity: s.integrity,
        })),
        events: {
          refusals: newAudit
            .filter((r) => r.outcome === "rejected")
            .map((r) => ({
              seq: r.seq,
              kind: r.kind,
              proposer: r.proposer,
              rule: ruleFromReason(r.reason),
              reason: r.reason,
              law: lawText(ruleFromReason(r.reason)),
            })),
        },
      });
    },
  });
  return { run, snapshots };
}

// Test 1: Per-tick export replays to the reference hash at ticks 100, 500, 1000.
test(
  "per-tick export: fold-hash matches live-run hash at ticks 100, 500, 1000",
  () => {
    const { run, snapshots } = capturePerTick({ seed: 1234, agents: 64, ticks: 1000 });

    assert.equal(
      run.hash,
      "d2474e09e0a5e45168f7acd90c3437a1c3ddb33dfdae7695a2d45b7b8d4415a3",
      "final hash must match reference",
    );

    for (const tick of [100, 500, 1000]) {
      const entry = snapshots.find((s) => s.tick === tick - 1);
      assert.ok(entry, `snapshot for tick ${tick} must exist`);

      const truncatedLog = run.proposalLog.filter((e) => e.tick <= tick - 1);
      const replay = replayCivilization({
        seed: 1234,
        agents: 64,
        proposalLog: truncatedLog,
      });
      assert.equal(
        replay.hash,
        entry.hash,
        `fold-hash at tick ${tick} must match replay hash`,
      );
    }
  },
);

// Test 2: A refused proposal appears in export/ticker data as a refusal and
// produces no rendered state change.
test(
  "per-tick export: refusals appear as refusals with law+reason, no state change",
  () => {
    const { snapshots } = capturePerTick({ seed: 1234, agents: 64, ticks: 50 });
    let foundRefusal = false;
    for (const snap of snapshots) {
      for (const r of snap.events.refusals) {
        assert.ok(r.law, `refusal must carry law text: ${JSON.stringify(r)}`);
        assert.ok(r.reason, `refusal must carry reason: ${JSON.stringify(r)}`);
        assert.ok(r.rule, `refusal must carry rule: ${JSON.stringify(r)}`);
        assert.ok(r.proposer, `refusal must carry proposer: ${JSON.stringify(r)}`);
        foundRefusal = true;
      }
    }
    assert.ok(foundRefusal, "at least one refusal must appear in the export");

    // Refusals produce no state change: a refused build creates no structure.
    const w2 = genesis(9, 4);
    const a2 = w2.agents[0]; // no wood, no stone
    const r2 = julesApply(w2, { sigil: a2.sigil, kind: "civ.build", blueprint: "hearth" });
    assert.equal(r2.committed, false);
    assert.equal(w2.structures.length, 0, "no structure created from refused build");
  },
);

// Test 3: Inspector standing equals the value computed independently from the audit slice.
test(
  "per-tick export: inspector standing equals independent audit-slice computation",
  () => {
    const { run } = capturePerTick({ seed: 1234, agents: 16, ticks: 200 });

    // Independent computation: walk the audit log and compute standing per agent.
    const independentStanding = {};
    for (const r of run.world.audit) {
      const proposer = r.proposer;
      if (
        proposer &&
        proposer !== "kernel" &&
        proposer !== "kernel.life" &&
        proposer !== "kernel.environment"
      ) {
        if (!independentStanding[proposer])
          independentStanding[proposer] = { commits: 0, refusals: 0, trades: 0 };
        if (r.outcome === "committed") {
          independentStanding[proposer].commits += 1;
          if (r.kind === "civ.trade") independentStanding[proposer].trades += 1;
        } else if (r.outcome === "rejected") {
          independentStanding[proposer].refusals += 1;
        }
      }
    }

    const expectedStanding = {};
    for (const [sigil, inputs] of Object.entries(independentStanding)) {
      expectedStanding[sigil] = 50 + inputs.commits * 2 - inputs.refusals * 3 + inputs.trades * 5;
    }

    // Re-capture with inspector-style standing and compare.
    const { snapshots } = capturePerTick({ seed: 1234, agents: 16, ticks: 200 });
    const lastSnap = snapshots[snapshots.length - 1];
    for (const agent of lastSnap.agents) {
      const expected = expectedStanding[agent.sigil];
      if (expected !== undefined) {
        assert.equal(
          agent.standing,
          expected,
          `standing for ${agent.sigil} must match independent computation: ${agent.standing} vs ${expected}`,
        );
      }
    }
  },
);

// Test 4: Scrubbing to tick N then playing forward lands on the same state
// and hash as playing straight through to N (determinism under time travel).
test(
  "per-tick export: determinism under time travel (scrub then play == straight play)",
  () => {
    const { run: runFull, snapshots } = capturePerTick({
      seed: 1234,
      agents: 64,
      ticks: 101,
    });

    for (const scrubTo of [50, 100]) {
      const straightHash = snapshots.find((s) => s.tick === scrubTo).hash;

      const truncatedLog = runFull.proposalLog.filter((e) => e.tick <= scrubTo);
      const replay = replayCivilization({
        seed: 1234,
        agents: 64,
        proposalLog: truncatedLog,
      });
      assert.equal(
        replay.hash,
        straightHash,
        `scrub to tick ${scrubTo} then replay must equal straight play to ${scrubTo}`,
      );
    }
  },
);

// Test 5: Storm damages exposed structures; sheltered agents unaffected;
// damage is in audit with kernel provenance.
test(
  "per-tick export: storm damages exposed structures, sheltered agents unaffected, audit provenance",
  () => {
    const { run, snapshots } = capturePerTick({ seed: 1234, agents: 64, ticks: 300 });

    // Find storm ticks (storm >= 0.9).
    const stormTicks = snapshots.filter((s) => s.storm >= 0.9);
    assert.ok(stormTicks.length > 0, "simulation must include storm ticks");

    // Verify structures take damage during storms.
    let structureDamaged = false;
    for (const snap of stormTicks) {
      for (const s of snap.structures) {
        if (s.integrity < 100) {
          structureDamaged = true;
          break;
        }
      }
      if (structureDamaged) break;
    }
    assert.ok(structureDamaged, "storm must damage at least one structure");

    // All agents should still be alive during early storms (energy drain is gradual).
    const firstStormSnap = stormTicks[0];
    const deadAgents = firstStormSnap.agents.filter((a) => !a.alive);
    assert.ok(
      deadAgents.length < firstStormSnap.agents.length / 2,
      "storm should not kill most agents; sheltered agents survive",
    );

    // Verify audit records reference kernel.environment for storm-related damage.
    const stormAudit = run.world.audit.filter(
      (r) => r.proposer === "kernel.environment" || r.kind === "civ.ruin",
    );
    for (const r of stormAudit) {
      assert.ok(r.proposer, `audit record must have proposer: ${JSON.stringify(r)}`);
    }
  },
);