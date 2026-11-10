// Note-proven tasks (progression.json#noteProof): the note the player writes in the app is the proof.
// Runs the real rules (game.js) without a server.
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
const NOTES = c.progression.noteProof;
const FEELING = "task_micro_019", JOURNAL = "task_weekly_027", DEBTS = "task_structural_005";

// ---------- configuration
const ids = Object.keys(NOTES.tasks);
check("every note task exists and has a prompt", ids.length >= 30 && ids.every(id => c.taskById[id] && NOTES.tasks[id].prompt.length > 10), String(ids.length));
check("no task needs both a note and the bank", ids.every(id => !c.progression.bankVerification.tasks[id]));
check("bigger tasks need longer notes", NOTES.minWords.micro < NOTES.minWords.weekly && NOTES.minWords.weekly < NOTES.minWords.structural);

for (const mode of ["authority", "local"]) {
  const g = game(mode);
  const xp0 = g.state.xp.lifetime;
  const tryNote = (id, note) => g.completeTask(id, { note });

  // ---------- what doesn't count
  check(`${mode}: tapping complete without a note doesn't count`, g.completeTask(FEELING).ok === false && g.state.xp.lifetime === xp0);
  check(`${mode}: the prompt is shown when the note is missing`, /how did money make you feel/i.test(g.completeTask(FEELING).reason));
  check(`${mode}: too short doesn't count`, /at least 8 words/.test(tryNote(FEELING, "felt okay about money today").reason));
  check(`${mode}: filler doesn't count`, tryNote(FEELING, "money money money money money money money money money").ok === false);
  check(`${mode}: keyboard mashing doesn't count`, tryNote(FEELING, "asdfgh qwrtpl zxcvbn hjklmn sdfghj wrtypl xcvbnm dfghjk").ok === false);
  check(`${mode}: stretched letters don't count`, tryNote(FEELING, "I feeeeeeel soooooo good about all of my money today").ok === false);
  check(`${mode}: nothing was recorded for the failed attempts`, g.state.notes.length === 0 && g.state.completions.length === 0);

  // ---------- what does
  const text = "Paid rent early today and felt calm instead of anxious, which surprised me.";
  const r = tryNote(FEELING, text);
  check(`${mode}: a real note completes the task`, r.ok && r.awarded > 0 && g.state.xp.lifetime > xp0);
  const note = g.state.notes.at(-1);
  check(`${mode}: the note is saved with the task`, note?.text === text && note.taskId === FEELING);
  check(`${mode}: the completion points to its note`, g.state.completions.at(-1).note === note.id);
  check(`${mode}: amounts like $100000 are fine`, tryNote("task_micro_014", "Save $100000 for a house deposit by June 2031 in my HYSA.").ok);

  // ---------- no copying
  check(`${mode}: the same note can't be used twice`, /written this note before/.test(tryNote("task_micro_031", text).reason));
  check(`${mode}: not even with different case and punctuation`, tryNote("task_micro_031", text.toUpperCase().replace(/[.,]/g, " !")).ok === false);

  // ---------- longer tasks need longer notes
  const shortJournal = "This week I spent less on food and more on gas, and I want to plan better next week.";
  check(`${mode}: a weekly journal needs ${NOTES.minWords.weekly} words`, tryNote(JOURNAL, shortJournal).ok === false);
  const journal = "This week I spent about forty dollars less on groceries because I planned meals on Sunday. "
    + "Gas cost more than expected after two long drives to see family. My win was skipping takeout three nights; "
    + "my regret was an impulse headphone purchase. Next week I will set a fuel budget.";
  check(`${mode}: a full weekly journal counts`, tryNote(JOURNAL, journal).ok);
  const debts = "Visa card: $2,340 balance at 24.9% APR with a $70 minimum. Car loan: $8,900 at 6.4% with a $285 minimum. "
    + "Student loan: $14,200 at 4.5% with a $160 minimum. Store card: $410 at 29.9% with a $35 minimum. "
    + "Personal loan from my sister: $600, no interest, paying $50 a month until it is gone.";
  check(`${mode}: a structural note task counts with a full list`, tryNote(DEBTS, debts).ok);
}

// ---------- non-note tasks are unchanged
{
  const g = game("authority");
  const plain = c.tasks.find(t => !NOTES.tasks[t.id] && !c.progression.bankVerification.tasks[t.id]);
  check("tasks without a note rule still complete with a tap", g.completeTask(plain.id).ok);
}

done("notes");
