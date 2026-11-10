// Bank-required tasks (progression.json#bankVerification, required: true): on a server, completing
// one records a claim that pays nothing until matching evidence arrives. Runs the real rules
// (game.js) without a server, with time travel for claim expiry.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGame } from "../public/js/game.js";
import { check, done } from "./check.mjs";

const content = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../content/data");
const D = n => JSON.parse(readFileSync(path.join(content, n + ".json"), "utf8"));
const c = { tasks: D("tasks"), achievements: D("achievements"), sigils: D("sigils"), xp: D("xp-curve"), progression: D("progression"), forge: D("forge-config") };
c.taskById = Object.fromEntries(c.tasks.map(t => [t.id, t]));
c.achById = Object.fromEntries(c.achievements.map(a => [a.id, a]));
c.sigilById = Object.fromEntries(c.sigils.map(s => [s.id, s]));
const mem = () => ({ s: null, load() { return this.s; }, save(s) { this.s = s; } });
const game = mode => { const g = createGame(c, { mode, storage: mem(), allowTimeTravel: true }); g.startJourney({ name: "Sim", classId: "guardian" }); return g; };
const done$ = (g, id) => g.state.completions.filter(x => x.taskId === id);
const AUTO_SAVINGS = "task_structural_003", WHOLE_SYSTEM = "task_structural_025", EMERGENCY = "task_structural_001", DEBT_FREE = "task_structural_024";
const BANK = c.progression.bankVerification;

// ---------- configuration
const required = Object.entries(BANK.tasks).filter(([, r]) => r.required).map(([id]) => id);
check("the big money tasks require the bank", [AUTO_SAVINGS, WHOLE_SYSTEM, EMERGENCY, DEBT_FREE, "task_structural_004", "task_structural_007"].every(id => required.includes(id)), required.join(","));
check("small money tasks stay self-reported (bonus only)", !BANK.tasks.task_micro_005.required && !BANK.tasks.task_daily_015.required);
check("every required task exists", required.every(id => c.taskById[id]));

// ---------- offline demo: no bank, so required tasks complete normally (and are unverified anyway)
{
  const g = game("local");
  const r = g.completeTask(AUTO_SAVINGS);
  check("in the demo a required task completes like any other", r.ok && !r.pending && done$(g, AUTO_SAVINGS).length === 1);
}

// ---------- server: a claim pays nothing until the bank confirms it
{
  const g = game("authority");
  const xp0 = g.state.xp.lifetime;
  const r = g.completeTask(AUTO_SAVINGS);
  check("completing a required task records a claim", r.ok && r.pending === true && g.pendingClaim(AUTO_SAVINGS));
  check("a claim pays no XP and isn't a completion", g.state.xp.lifetime === xp0 && done$(g, AUTO_SAVINGS).length === 0);
  check("the player is told it's waiting for the bank", r.notices.some(n => /Waiting for your bank/.test(n.text)));
  check("the same task can't be claimed twice", g.completeTask(AUTO_SAVINGS).ok === false);

  const e = g.addEvidence([{ kind: "automation", what: "savings", ref: "auto:savings" }], "bank:plaid");
  const comp = done$(g, AUTO_SAVINGS);
  check("matching evidence turns the claim into a completion", comp.length === 1 && comp[0].bankVerified === "auto:savings" && !g.pendingClaim(AUTO_SAVINGS));
  check("the confirmed task pays its XP plus the bank bonus", g.state.xp.lifetime + (g.state.xp.reserve || 0) >= xp0 + comp[0].xp + Math.round(comp[0].xp * BANK.bonusShare));
  check("the player hears the bank confirmed it", e.notices.some(n => /Your bank confirmed: Automate your savings/.test(n.text)));
  check("structural tasks still count once", g.completeTask(AUTO_SAVINGS).ok === false);

  // Standing facts match whenever they were recorded, and can confirm more than one task.
  for (let i = 0; i < 30; i++) g.advanceDay();
  const w = g.completeTask(WHOLE_SYSTEM);
  check("'whole money system' needs savings, bills and debt automation", w.ok && w.pending === true);
  g.addEvidence([{ kind: "automation", what: "bills", ref: "auto:bills" }], "bank:plaid");
  check("two of three isn't enough", Boolean(g.pendingClaim(WHOLE_SYSTEM)));
  g.addEvidence([{ kind: "automation", what: "debt", ref: "auto:debt" }], "bank:plaid");
  check("all three confirm it, reusing the savings automation from a month ago", done$(g, WHOLE_SYSTEM).length === 1 && !g.pendingClaim(WHOLE_SYSTEM));
}

// ---------- $1,000 emergency fund needs the fund's balance, not just any deposit
{
  const g = game("authority");
  g.completeTask(EMERGENCY);
  g.addEvidence([{ kind: "savings-deposit", amount: 5, account: "emergency", ref: "txn:a" }, { kind: "emergency-balance", amount: 400, ref: "eb:400" }], "bank:plaid");
  check("a $5 deposit and a $400 balance don't confirm a $1,000 fund", done$(g, EMERGENCY).length === 0 && Boolean(g.pendingClaim(EMERGENCY)));
  g.addEvidence([{ kind: "emergency-balance", amount: 1200, ref: "eb:1200" }], "bank:plaid");
  check("a $1,200 emergency balance confirms it", done$(g, EMERGENCY).length === 1);
}

// ---------- evidence that's already there confirms the claim at once
{
  const g = game("authority");
  g.addEvidence([{ kind: "debt-balance", amount: 0, ref: "debt:0" }], "bank:plaid");
  for (let i = 0; i < 20; i++) g.advanceDay();
  const r = g.completeTask(DEBT_FREE);
  check("debt-free with a $0 balance on record completes straight away", r.ok && r.pending === false && done$(g, DEBT_FREE).length === 1);
}

// ---------- claims lapse
{
  const g = game("authority");
  g.completeTask(AUTO_SAVINGS);
  for (let i = 0; i <= BANK.claimDays; i++) g.advanceDay();
  check("after claimDays the claim no longer shows as waiting", !g.pendingClaim(AUTO_SAVINGS));
  const t = g.board().tasks.find(x => !g.bankRequired(x.id) && g.repeatIndex(x) < 3);
  const r = g.completeTask(t.id);
  check("the next action drops it and says so", g.state.claims.length === 0 && r.notices.some(n => /didn't show "Automate your savings"/.test(n.text)));
  check("evidence after it lapsed doesn't pay it", (g.addEvidence([{ kind: "automation", what: "savings" }], "bank:plaid"), done$(g, AUTO_SAVINGS).length === 0));
  const again = g.completeTask(AUTO_SAVINGS);
  check("it can be claimed again, and existing evidence confirms it", again.ok && done$(g, AUTO_SAVINGS).length === 1);
}

done("bank rules");
