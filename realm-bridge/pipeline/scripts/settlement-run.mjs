// The Settlement Run: one command -> a governed settlement + report.
// Usage: node scripts/settlement-run.mjs [seed] [agents] [ticks]
import { runCivilization, replayCivilization, settlementReport, stateHash } from "../lib/civilization.mjs";
import { writeFileSync, mkdirSync } from "node:fs";

const seed = Number(process.argv[2] ?? 1234);
const agents = Number(process.argv[3] ?? 64);
const ticks = Number(process.argv[4] ?? 1000);

// Per-tick snapshot capture via observational hook (no simulation change).
// Incremental: per-agent standing counters update from new audit records only
// — no full-audit rescan per tick.
const tickSnapshots = [];
let lastAuditSeq = 0;
// Running per-agent standing inputs (commits, refusals, trades honored).
const agentStanding = {}; // sigil -> { commits, refusals, trades }
// Running per-agent derived refusal history.
const agentRefusals = {}; // sigil -> [{ tick, rule, reason, law, seq }]
// Running per-agent audit refs.
const agentAuditRefs = {}; // sigil -> [seq]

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

const computeStanding = ({ commits, refusals, trades }) => 50 + commits * 2 - refusals * 3 + trades * 5;

const run = runCivilization({ seed, agents, ticks, onTick: ({ tick, world }) => {
  const newAudit = world.audit.slice(lastAuditSeq);
  lastAuditSeq = world.audit.length;
  const chronicleEvents = world.chronicle.filter((c) => c.tick === tick);

  // Update running counters from new audit records (incremental, O(new records)).
  for (const r of newAudit) {
    const proposer = r.proposer;
    if (proposer && proposer !== "kernel" && proposer !== "kernel.life" && proposer !== "kernel.environment") {
      if (!agentStanding[proposer]) agentStanding[proposer] = { commits: 0, refusals: 0, trades: 0 };
      if (!agentRefusals[proposer]) agentRefusals[proposer] = [];
      if (!agentAuditRefs[proposer]) agentAuditRefs[proposer] = [];
      agentAuditRefs[proposer].push(r.seq);
      if (r.outcome === "committed") {
        agentStanding[proposer].commits += 1;
        if (r.kind === "civ.trade") agentStanding[proposer].trades += 1;
      } else if (r.outcome === "rejected") {
        agentStanding[proposer].refusals += 1;
        agentRefusals[proposer].push({
          tick: r.tick,
          rule: ruleFromReason(r.reason),
          reason: r.reason,
          law: lawText(ruleFromReason(r.reason)),
          seq: r.seq,
        });
      }
    }
    // Kernel records referencing an agent (deaths, births) also count in that agent's slice.
    if (r.detail && r.detail.sigil && r.outcome === "committed") {
      const sigil = r.detail.sigil;
      if (!agentStanding[sigil]) agentStanding[sigil] = { commits: 0, refusals: 0, trades: 0 };
      if (!agentAuditRefs[sigil]) agentAuditRefs[sigil] = [];
      agentAuditRefs[sigil].push(r.seq);
    }
    if (r.detail && r.detail.parent) {
      const sigil = r.detail.parent;
      if (!agentStanding[sigil]) agentStanding[sigil] = { commits: 0, refusals: 0, trades: 0 };
      if (!agentAuditRefs[sigil]) agentAuditRefs[sigil] = [];
      agentAuditRefs[sigil].push(r.seq);
    }
  }

  const agentsData = world.agents.map((a) => {
    const st = agentStanding[a.sigil] || { commits: 0, refusals: 0, trades: 0 };
    return {
      sigil: a.sigil, x: a.x, y: a.y, energy: a.energy, stores: { ...a.stores }, alive: a.alive,
      standing: computeStanding(st),
    };
  });
  const structuresData = world.structures.map((s) => ({
    kind: s.kind, x: s.x, y: s.y, stage: s.stage, integrity: s.integrity,
    builders: [...s.builders],
    materialsSpent: s.kind === "hearth" ? { wood: 3 } : s.kind === "granary" ? { wood: 4, stone: 2 } : { stone: 2 },
    damage: Math.max(0, 100 - s.integrity),
    isComplete: s.kind === "hearth" ? s.stage >= 2 : s.kind === "granary" ? s.stage >= 3 : s.stage >= 1,
  }));
  const cellsData = Object.entries(world.cells)
    .filter(([, c]) => c.resource && c.amount > 0)
    .map(([k, c]) => { const [x, y] = k.split(",").map(Number); return { x, y, resource: c.resource, amount: c.amount }; });
  tickSnapshots.push({
    tick, hash: stateHash(world), storm: world.storm,
    agents: agentsData, structures: structuresData, cells: cellsData,
    events: {
      commits: newAudit.filter((r) => r.outcome === "committed").map((r) => ({ seq: r.seq, kind: r.kind, proposer: r.proposer, detail: r.detail })),
      refusals: newAudit.filter((r) => r.outcome === "rejected").map((r) => ({ seq: r.seq, kind: r.kind, proposer: r.proposer, rule: ruleFromReason(r.reason), reason: r.reason, law: lawText(ruleFromReason(r.reason)), detail: r.detail })),
      chronicle: chronicleEvents.map((c) => ({ tick: c.tick, text: c.text })),
    },
  });
}});
const replay = replayCivilization({ seed, agents, proposalLog: run.proposalLog });
const report = settlementReport(run);

console.log(`SETTLEMENT RUN seed=${seed} agents=${agents} ticks=${ticks}`);
console.log(`population: ${report.population.alive} alive (${report.population.births} births, ${report.population.deaths} deaths)`);
console.log(`structures: ${report.structures.complete} complete ${JSON.stringify(report.structures.byKind)}`);
console.log(`economy: ${report.economy.trades} atomic trades`);
console.log(`law: ${report.law.commits} commits, ${report.law.rejections} refusals ${JSON.stringify(report.law.refusalsByRule)}`);
console.log(`learning curve (refusal share % per 100 ticks): ${report.law.refusalsPer100Ticks.join(" -> ")}`);
console.log(`final hash ${report.finalHash}`);
console.log(`replay ${replay.hash === run.hash ? "MATCH" : "MISMATCH"} (${replay.hash.slice(0, 16)}…)`);
console.log("chronicle:");
for (const c of report.chronicle.slice(0, 12)) console.log(`  tick ${c.tick}: ${c.text}`);

mkdirSync(new URL("../data", import.meta.url), { recursive: true });
const out = new URL(`../data/settlement-${seed}.json`, import.meta.url);
writeFileSync(out, JSON.stringify({ report, replayMatch: replay.hash === run.hash }, null, 2));
console.log(`report written: data/settlement-${seed}.json`);

// World export for the Unreal settlement viewer: final canonical state.
const w = run.world;
const worldOut = new URL(`../data/settlement-world-${seed}.json`, import.meta.url);
writeFileSync(worldOut, JSON.stringify({
  seed, tick: w.tick, hash: run.hash, grid: 32,
  agents: w.agents.filter((a) => a.alive).map((a) => ({ sigil: a.sigil, x: a.x, y: a.y, energy: a.energy, stores: a.stores })),
  structures: w.structures.map((s) => ({ kind: s.kind, x: s.x, y: s.y, stage: s.stage, integrity: s.integrity, builders: s.builders })),
  cells: Object.entries(w.cells).filter(([, c]) => c.resource && c.amount > 0).map(([k, c]) => {
    const [x, y] = k.split(",").map(Number);
    return { x, y, resource: c.resource, amount: c.amount };
  }),
  chronicle: w.chronicle.slice(0, 60),
}, null, 2));
console.log(`world export written: data/settlement-world-${seed}.json (for the Unreal viewer)`);

// Per-tick export for playback history — derivable from seed + proposal log alone.
const lastSnapshot = tickSnapshots[tickSnapshots.length - 1];
console.log(`per-tick: ${tickSnapshots.length} snapshots captured`);
console.log(`last snapshot hash: ${lastSnapshot.hash}`);
console.log(`live-run hash:      ${run.hash}`);
console.log(`fold-hash match at tick ${ticks - 1}: ${lastSnapshot.hash === run.hash}`);

const perTickOut = new URL(`../data/settlement-world-${seed}-per-tick.json`, import.meta.url);

// Inspector section: full per-agent and per-structure data computed at the
// end from the accumulated audit slice. Standing is derived from commits,
// refusals, and trades — never asserted or hand-set.
const inspectorAgents = {};
for (const a of run.world.agents) {
  const st = agentStanding[a.sigil] || { commits: 0, refusals: 0, trades: 0 };
  inspectorAgents[a.sigil] = {
    sigil: a.sigil,
    standing: computeStanding(st),
    standingInputs: { ...st },
    memories: { law_refused: agentRefusals[a.sigil] || [] },
    auditRefs: agentAuditRefs[a.sigil] || [],
    finalX: a.x, finalY: a.y, finalEnergy: a.energy, finalStores: { ...a.stores }, finalAlive: a.alive,
  };
}

const inspectorStructures = {};
for (const s of run.world.structures) {
  const id = `${s.kind}@${s.x},${s.y}`;
  inspectorStructures[id] = {
    kind: s.kind, x: s.x, y: s.y, blueprint: s.kind,
    stage: s.stage, integrity: s.integrity,
    builders: [...s.builders],
    materialsSpent: s.kind === "hearth" ? { wood: 3 } : s.kind === "granary" ? { wood: 4, stone: 2 } : { stone: 2 },
    damage: Math.max(0, 100 - s.integrity),
    isComplete: s.kind === "hearth" ? s.stage >= 2 : s.kind === "granary" ? s.stage >= 3 : s.stage >= 1,
  };
}

const perTickExport = {
  seed,
  agents,
  ticks,
  finalHash: run.hash,
  grid: 32,
  ticks: tickSnapshots,
  inspector: { agents: inspectorAgents, structures: inspectorStructures },
};
writeFileSync(perTickOut, JSON.stringify(perTickExport, null, 2));
console.log(`per-tick export written: data/settlement-world-${seed}-per-tick.json (${tickSnapshots.length} ticks)`);
