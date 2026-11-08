// XP balance tests: run the real rules (game.js in authority mode) through scripted play.
// Guards the pacing rules in content/data/progression.json#bonusXp.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGame } from "../public/js/game.js";
import { compile } from "../public/js/dsl.js";
import { check, done } from "./check.mjs";

const content = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../content/data");
const D = n => JSON.parse(readFileSync(path.join(content, n + ".json"), "utf8"));
const c = { tasks: D("tasks"), achievements: D("achievements"), sigils: D("sigils"), xp: D("xp-curve"), progression: D("progression"), forge: D("forge-config") };
c.taskById = Object.fromEntries(c.tasks.map(t => [t.id, t]));
c.achById = Object.fromEntries(c.achievements.map(a => [a.id, a]));
c.sigilById = Object.fromEntries(c.sigils.map(s => [s.id, s]));
const mem = () => ({ s: null, load() { return this.s; }, save(s) { this.s = s; } });
const fresh = () => { const g = createGame(c, { mode: "authority", storage: mem(), allowTimeTravel: true }); g.startJourney({ name: "Sim", classId: "guardian" }); return g; };
const deposit = (g, amount) => g.addEvidence([{ kind: "monthly-expenses", amount: 2000 }, { kind: "savings-deposit", amount, account: "emergency" }], "test");

// Content sanity
let parsed = 0;
for (const a of c.achievements) { try { compile(a.unlockCondition); parsed++; } catch { /* counted below */ } }
check("every unlock condition parses", parsed === c.achievements.length, `${parsed}/${c.achievements.length}`);
const achTotal = c.achievements.reduce((s, a) => s + a.xpReward, 0);
check("achievement XP is under a quarter of the level curve", achTotal < c.xp.formula.totalXpToMax / 4, `${achTotal} vs ${c.xp.formula.totalXpToMax}`);

// A big verified deposit unlocks every rung, pays only the top one, and banks the rest.
{
  const g = fresh();
  for (const t of g.board().tasks.slice(0, 3)) g.completeTask(t.id);
  const before = g.levelInfo().level;
  const r = deposit(g, 6500);
  const after = g.levelInfo().level;
  check("one $6,500 deposit raises at most one level", after - before <= 1, `${before} -> ${after}`);
  check("all savings rungs up to $5,000 unlock", ["ach_savings_50", "ach_savings_1000", "ach_savings_5000"].every(id => g.state.achievements[id]));
  check("lower rungs say their XP is counted in the top rung", r.notices.some(n => /XP counted in/.test(n.text)));
  check("excess bonus XP goes to the reserve", g.state.xp.reserve > 0, `reserve ${g.state.xp.reserve}`);
  const reserve = g.state.xp.reserve;
  const t = g.board().tasks.find(x => g.repeatIndex(x) < 3);
  const tr = g.completeTask(t.id);
  check("a task pays out reserve alongside its own XP", tr.fromReserve === Math.min(reserve, tr.awarded) && g.state.xp.reserve === reserve - tr.fromReserve);
}

// Steady play pacing
function play(days) {
  const g = fresh();
  let taskXp = 0, maxActionJump = 0;
  for (let d = 0; d < days; d++) {
    for (const t of g.board().tasks.slice(0, 4)) {
      const lv = g.levelInfo().level;
      const r = g.completeTask(t.id);
      if (r.ok) taskXp += r.awarded;
      if (d > 0) maxActionJump = Math.max(maxActionJump, g.levelInfo().level - lv);
    }
    if (d % 30 === 0) deposit(g, 400);
    g.advanceDay();
  }
  return { level: g.levelInfo().level, xp: g.state.xp.lifetime, bonusShare: 1 - taskXp / g.state.xp.lifetime, maxActionJump };
}
const year = play(365);
check("a year of steady play lands near level 50", year.level >= 45 && year.level <= 60, `level ${year.level}`);
check("tasks are most of the XP over a year", year.bonusShare <= 0.35, `bonus share ${Math.round(year.bonusShare * 100)}%`);
check("after day one no single task raises more than two levels", year.maxActionJump <= 2, `max ${year.maxActionJump}`);

done("balance");
