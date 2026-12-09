// The Settlement Run: one command -> a governed settlement + report.
// Usage: node scripts/settlement-run.mjs [seed] [agents] [ticks]
import { runCivilization, replayCivilization, settlementReport } from "../lib/civilization.mjs";
import { writeFileSync, mkdirSync } from "node:fs";

const seed = Number(process.argv[2] ?? 1234);
const agents = Number(process.argv[3] ?? 64);
const ticks = Number(process.argv[4] ?? 1000);

const run = runCivilization({ seed, agents, ticks });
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
