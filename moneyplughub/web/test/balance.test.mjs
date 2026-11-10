// XP balance tests: run the real rules (game.js in authority mode) through scripted play.
// Guards the pacing rules in content/data/progression.json#bonusXp.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGame } from "../public/js/game.js";
import { compile } from "../public/js/dsl.js";
import { check, done } from "./check.mjs";
import { withNotes } from "./simnotes.mjs";

const content = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../content/data");
const D = n => JSON.parse(readFileSync(path.join(content, n + ".json"), "utf8"));
const c = { tasks: D("tasks"), achievements: D("achievements"), sigils: D("sigils"), xp: D("xp-curve"), progression: D("progression"), forge: D("forge-config") };
c.taskById = Object.fromEntries(c.tasks.map(t => [t.id, t]));
c.achById = Object.fromEntries(c.achievements.map(a => [a.id, a]));
c.sigilById = Object.fromEntries(c.sigils.map(s => [s.id, s]));
const mem = () => ({ s: null, load() { return this.s; }, save(s) { this.s = s; } });
const fresh = () => { const g = withNotes(createGame(c, { mode: "authority", storage: mem(), allowTimeTravel: true })); g.startJourney({ name: "Sim", classId: "guardian" }); return g; };
const deposit = (g, amount) => g.addEvidence([{ kind: "monthly-expenses", amount: 2000 }, { kind: "savings-deposit", amount, account: "emergency" }], "test");

// Content sanity
let parsed = 0;
for (const a of c.achievements) { try { compile(a.unlockCondition); parsed++; } catch { /* counted below */ } }
check("every unlock condition parses", parsed === c.achievements.length, `${parsed}/${c.achievements.length}`);
const ids = new Set(c.achievements.map(a => a.id));
check("achievement ids are unique", ids.size === c.achievements.length);
check("every sigil reward exists", c.achievements.every(a => a.sigilReward === null || c.sigilById[a.sigilReward]));
const SCALE = { common: 40, uncommon: 120, rare: 350, mythic: 1000, primordial: 2500 };
check("achievement XP follows the rarity scale", c.achievements.every(a => a.xpReward === (a.type === "xp" ? 0 : SCALE[a.rarity])));
check("every level-gated ladder is reachable (structural tasks count once)", c.achievements.filter(a => /byCategory\.structural >= (\d+)/.test(a.unlockCondition)).every(a => Number(/>= (\d+)/.exec(a.unlockCondition)[1]) <= c.tasks.filter(t => t.category === "structural").length));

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

// Weekly ritual (progression.json#weeklyRitual)
{
  const R = c.progression.weeklyRitual;
  const g = fresh();
  while (g.ritualStatus().daysLeft !== 7) g.advanceDay(); // start on a Monday
  const pick = cat => c.tasks.filter(t => t.category === cat);
  const plan = [...pick("micro").slice(0, 2), ...pick("daily").slice(0, 2), pick("weekly")[0]];
  const xpNeed = g.levelInfo().xpToNext;
  let notes = [];
  for (const t of plan.slice(0, R.tasks - 1)) notes.push(...g.completeTask(t.id).notices);
  check("the ritual isn't done one task short", !g.ritualStatus().done && !notes.some(n => /ritual complete/i.test(n.text)));
  const before = g.state.ritual.completed;
  notes = g.completeTask(plan[R.tasks - 1].id).notices;
  check(`the ritual completes at ${R.tasks} tasks across ${R.categories} categories`, g.ritualStatus().done && g.state.ritual.completed === before + 1);
  check("the ritual reward scales with the level", g.ritualStatus().reward === Math.max(R.minRewardXp, Math.round(g.levelInfo().xpToNext * R.rewardShareOfLevel / 10) * 10) && xpNeed > 0);
  check("the ritual pays once per week", (() => { const n = g.state.ritual.completed; g.completeTask(pick("micro")[5].id); return g.state.ritual.completed === n; })());
  for (let i = 0; i < 7; i++) g.advanceDay();
  check("a new week starts a new ritual", !g.ritualStatus().done && g.ritualStatus().tasks === 0);
  const charges = g.forgeStatus().earned;
  for (let w = 0; w < 3; w++) { for (const t of [...pick("micro").slice(10 + w * 2, 12 + w * 2), ...pick("daily").slice(5 + w * 2, 7 + w * 2), pick("weekly")[1 + w]]) g.completeTask(t.id); for (let i = 0; i < 7; i++) g.advanceDay(); }
  check("every 4th ritual earns a forge charge", g.state.ritual.completed === 4 && g.forgeStatus().earned >= charges + 1, `rituals ${g.state.ritual.completed}`);
}

// Pacing over two years, two kinds of player. Targets: docs/progression.md#pacing-targets
let seed = 7; const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
function play(days, { tasksPerDay, activeShare, deposit: dep }) {
  seed = 7;
  const g = fresh();
  let taskXp = 0, maxActionJump = 0, lastMoment = 0, longestGap = 0, prev = { lv: 1, ach: 0, sig: 0, rit: 0, ch: 0 };
  const levelDay = {}, moments = [];
  for (let d = 0; d < days; d++) {
    if (rand() < activeShare) {
      for (const t of g.board().tasks.filter(t => t.category !== "structural" || rand() < 0.15).slice(0, tasksPerDay)) {
        const lv = g.levelInfo().level;
        const r = g.completeTask(t.id);
        if (r.ok) taskXp += r.awarded;
        if (d > 0) maxActionJump = Math.max(maxActionJump, g.levelInfo().level - lv);
      }
      if (d % 30 === 0) deposit(g, dep);
    }
    const now = { lv: g.level(), ach: Object.keys(g.state.achievements).length, sig: Object.keys(g.state.sigils).length, rit: g.state.ritual.completed, ch: g.forgeStatus().earned };
    if (Object.keys(now).some(k => now[k] > prev[k])) { longestGap = Math.max(longestGap, d - lastMoment); lastMoment = d; moments.push(d); }
    for (let l = prev.lv + 1; l <= now.lv; l++) levelDay[l] = d;
    prev = now;
    g.advanceDay();
  }
  const perWeek = (a, b) => moments.filter(d => d >= a && d < b).length / ((b - a) / 7);
  return { g, level: g.level(), taskShare: taskXp / g.state.xp.lifetime, maxActionJump, longestGap, levelDay, perWeek };
}
const dedicated = play(730, { tasksPerDay: 4, activeShare: 0.95, deposit: 400 });
const casual = play(730, { tasksPerDay: 2, activeShare: 0.6, deposit: 150 });
const atDay = (r, day) => Math.max(1, ...Object.entries(r.levelDay).filter(([, d]) => d <= day).map(([l]) => Number(l)));
check("dedicated: about level 75 after a year", atDay(dedicated, 364) >= 65 && atDay(dedicated, 364) <= 85, `level ${atDay(dedicated, 364)}`);
check("casual: about level 43 after a year", atDay(casual, 364) >= 35 && atDay(casual, 364) <= 50, `level ${atDay(casual, 364)}`);
const slowest = r => { let worst = 0; for (let l = 11; l + 10 <= 91 && r.levelDay[l + 10] !== undefined; l += 10) worst = Math.max(worst, (r.levelDay[l + 10] - r.levelDay[l]) / 10); return worst; };
check("dedicated: never more than two weeks per level before level 91", slowest(dedicated) <= 14, `${slowest(dedicated)} days/level`);
check("dedicated: at least one new moment a week, months 4-24", dedicated.perWeek(90, 730) >= 1, dedicated.perWeek(90, 730).toFixed(2));
check("dedicated: never more than two weeks without something new", dedicated.longestGap <= 14, `${dedicated.longestGap} days`);
check("casual: about one new moment a week, months 4-24", casual.perWeek(90, 730) >= 0.9, casual.perWeek(90, 730).toFixed(2));
check("casual: never a month without something new", casual.longestGap <= 30, `${casual.longestGap} days`);
check("tasks stay the main XP source", dedicated.taskShare >= 0.6 && casual.taskShare >= 0.5, `dedicated ${Math.round(dedicated.taskShare * 100)}%, casual ${Math.round(casual.taskShare * 100)}%`);
check("after day one no single task raises more than two levels", dedicated.maxActionJump <= 2 && casual.maxActionJump <= 2, `max ${Math.max(dedicated.maxActionJump, casual.maxActionJump)}`);

done("balance");
