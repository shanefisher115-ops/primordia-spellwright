// Bolt worker for the civilization layer: the Settlement Run workflow.
// civ.run    {seed, agents, ticks} -> settlement report + replay proof
// civ.state  last run's report
// Committed structure/death/birth mutations broadcast as civ.mutation
// events for the Unreal civilization view (CIV-3).
import { runCivilization, replayCivilization, settlementReport } from "../lib/civilization.mjs";

export function civWorker({ broadcast } = {}) {
  let last = null;
  return {
    name: "civ",
    kinds: ["civ.run", "civ.state"],
    concurrency: 1,
    async run(job) {
      const p = job.payload || {};
      if (job.kind === "civ.state") {
        return { ok: true, hasRun: !!last, report: last?.report ?? null, replayMatch: last?.replayMatch ?? null };
      }
      const seed = Number(p.seed ?? 1234);
      const agents = Math.min(256, Math.max(4, Number(p.agents ?? 64)));
      const ticks = Math.min(5000, Math.max(10, Number(p.ticks ?? 1000)));
      const run = runCivilization({ seed, agents, ticks });
      const replay = replayCivilization({ seed, agents, proposalLog: run.proposalLog });
      const report = settlementReport(run);
      last = { report, replayMatch: replay.hash === run.hash };
      if (broadcast) {
        for (const rec of run.world.audit) {
          if (rec.outcome === "committed" && ["civ.build", "civ.death", "civ.birth", "civ.ruin"].includes(rec.kind)) {
            broadcast({ type: "civ.mutation", mutation: { kind: rec.kind, tick: rec.tick, proposer: rec.proposer, detail: rec.detail, chain: rec.chain } });
          }
        }
      }
      return {
        ok: true, hash: run.hash, replayHash: replay.hash, replayMatch: replay.hash === run.hash,
        population: report.population.alive, structures: report.structures.complete,
        trades: report.economy.trades, rejections: report.law.rejections, report,
      };
    },
  };
}
