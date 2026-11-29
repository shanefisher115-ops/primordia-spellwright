// The event log as a Chronicle (primordia-spellwright/chronicle, used through server/receipts.mjs).
// Runs the real rules (game.js) the way the server does, without a server, and asks of receipts and
// completions: who made this, why, what caused it, who approved it, what did it become?
import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGame } from "../public/js/game.js";
import { canonicalize } from "../public/js/seal.js";
import { journal, chainEvents, auditEvents, issueReceipt, receiptStory } from "../server/receipts.mjs";
import { story } from "../../../chronicle/chronicle.mjs";
import { check, done } from "./check.mjs";

const content = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../content/data");
const D = n => JSON.parse(readFileSync(path.join(content, n + ".json"), "utf8"));
const c = { tasks: D("tasks"), achievements: D("achievements"), sigils: D("sigils"), xp: D("xp-curve"), progression: D("progression"), forge: D("forge-config") };
c.taskById = Object.fromEntries(c.tasks.map(t => [t.id, t]));
c.achById = Object.fromEntries(c.achievements.map(a => [a.id, a]));
c.sigilById = Object.fromEntries(c.sigils.map(s => [s.id, s]));

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const keys = {
  keyId: "mph-receipts-test",
  sign: m => sign(null, Buffer.from(m, "utf8"), privateKey).toString("base64url"),
  verify: (m, s) => verify(null, Buffer.from(m, "utf8"), publicKey, Buffer.from(s, "base64url")),
};
const REF = "uh_chronicle0000001", PLAYER = "player:" + REF, SERVER = "server:" + keys.keyId;
const mem = s => ({ s: s ?? null, load() { return this.s; }, save(v) { this.s = v; } });
const receipt = (achievement, bindings, state) => issueReceipt({ keys, userRef: REF, achievement, bindings, state, environment: "production" });
// The game as server/authority.mjs opens it.
const server = saved => createGame(c, { mode: "authority", storage: mem(saved), allowTimeTravel: true, chronicle: journal, issuer: SERVER, ownerRef: REF, onUnlock: receipt });
const tell = (g, id) => receiptStory({ state: g.state, userRef: REF, achievementId: id, content: c });
const about = (g, seq) => story(g.state.events, seq, { owner: PLAYER });
const completion = (g, taskId) => g.state.completions.findLast(x => x.taskId === taskId);
const shape = list => list.map(e => `${e.type} by ${e.actor.split(":")[0]}`).join(", ");

// ---------- a self-reported achievement
const g = server();
g.startJourney({ name: "Sim", classId: "guardian" });
g.completeTask("task_micro_005");
chainEvents(g.state);
const FIRST = "ach_milestone_first_task";
let s = tell(g, FIRST);
check("a receipt has a story", s?.recorded === true && s.receiptId === g.state.receipts[FIRST].payload.receiptId);
check("who: issued by the server's receipt key, to the player", s.who.issuedBy === SERVER && s.who.issuedTo === PLAYER);
check("why: the condition and the values it read", s.why.condition === c.achById[FIRST].unlockCondition && s.why.read["stats.tasks.completed"] === 1 && s.why.evidenceLevel === c.achById[FIRST].evidence);
check("what caused it: the player's completed task", shape(s.causedBy) === "task.completed by player" && s.causedBy[0].id === "task_micro_005", shape(s.causedBy));
check("who approved it: the receipt key vouched for the unlock", s.approvedBy.some(e => e.type === "receipt.issued" && e.actor === SERVER));
// Its own sigil reward was already owned, so nothing followed from it. The profile achievement's reward was new.
const PROFILE = "ach_milestone_profile_complete", grown = tell(g, PROFILE);
check("what it became: the sigil the achievement grants", grown.became.some(e => e.type === "sigil.acquired" && e.source === PROFILE && e.id === c.achById[PROFILE].sigilReward), shape(grown.became));
check("and its cause is creating the profile", shape(grown.causedBy) === "profile.created by player", shape(grown.causedBy));
check("the chain is intact", s.chain.intact === true);
const ev = g.state.events;
check("every event is numbered in order", ev.every((e, i) => e.seq === i + 1));
check("causes and approvals only point backwards", ev.every(e => [].concat(e.cause ?? [], e.approves ?? []).every(r => r < e.seq)));
check("the player isn't spelled out on their own events", ev.filter(e => e.actor).every(e => e.actor === SERVER));
const done1 = completion(g, "task_micro_005");
check("a completion knows its event", ev[done1.ev - 1].type === "task.completed");
check("the streak, the sigil and the unlock follow from the completion", ["streak.extended", "achievement.unlocked"].every(t => about(g, done1.ev).effects.some(e => e.type === t)));
check("the starter sigil follows from the profile", ev.find(e => e.type === "sigil.acquired" && e.source === "identity-class").cause === ev.find(e => e.type === "profile.created").seq);
check("the receipt points at its unlock event by hash", ev.some(e => e.type === "achievement.unlocked" && e.id === FIRST && "sha256:" + e.h === g.state.receipts[FIRST].payload.eventLogHead));

// ---------- a task the bank has to confirm: claimed by the player, completed when the evidence arrives
const AUTO = "task_structural_003";
check("a bank-required task waits as a claim", g.completeTask(AUTO).pending === true && !completion(g, AUTO));
g.addEvidence([{ kind: "automation", what: "savings", ref: "auto-1" }], "bank:plaid");
chainEvents(g.state);
let st = about(g, completion(g, AUTO).ev);
check("the bank completed the claim", completion(g, AUTO)?.bankVerified === "auto-1");
check("what caused it: the bank's evidence and the player's claim", shape(st.causes) === "evidence.recorded by bank, task.claimed by player", shape(st.causes));
check("who approved it: the bank", shape(st.approvals) === "task.bank-verified by bank" && st.approvals[0].actor === "bank:plaid", shape(st.approvals));
check("who did it: the player", st.who === PLAYER);

// ---------- a verified achievement: unlocked by evidence from a provider
g.addEvidence([{ kind: "monthly-expenses", amount: 2000 }, { kind: "savings-deposit", amount: 6500, account: "emergency" }], "provider");
chainEvents(g.state);
const EF = "ach_savings_ef_3mo";
s = tell(g, EF);
check("a verified receipt", s?.recorded && s.why.evidenceLevel === "verified" && s.why.read["stats.savings.emergencyMonths"] === 3.25);
check("what caused it: both evidence records, from the bank", shape(s.causedBy) === "evidence.recorded by bank, evidence.recorded by bank" && s.causedBy.every(e => e.actor === "bank:provider"), shape(s.causedBy));
check("that deposit also confirmed the earlier task", about(g, done1.ev).approvals.some(e => e.type === "task.bank-verified" && e.actor === "bank:provider"));
check("so the first receipt now has a bank approval behind it", tell(g, FIRST).approvedBy.some(e => e.type === "task.bank-verified"));

// ---------- a task done with a partner
const JOINT = c.progression.jointProof.tasks[0];
check("a partner task completes when the partner confirms", g.completeWith(JOINT, { userRef: "uh_partner00000001", displayName: "Pat" }).ok === true);
st = about(g, completion(g, JOINT).ev);
check("who approved it: the partner", shape(st.approvals) === "task.partner-confirmed by partner" && st.approvals[0].actor === "partner:uh_partner00000001", shape(st.approvals));

// ---------- tampering
chainEvents(g.state);
check("the whole log audits", auditEvents(g.state).intact === true && auditEvents(g.state).length === g.state.events.length);
const forged = structuredClone(g.state);
const i = forged.events.findIndex(e => e.type === "task.bank-verified");
forged.events[i].actor = "bank:someone-else";
check("changing who approved something breaks the chain there", auditEvents(forged).intact === false && auditEvents(forged).brokenAt === i);
check("an unknown achievement has no story", tell(g, "ach_milestone_debt_free") === null);

// ---------- an account from before the chronicle: events without numbers or causes, chained by the old code
const sha = t => createHash("sha256").update(t, "utf8").digest("hex");
const oldChain = events => {
  let prev = sha("mph-events-v1");
  for (const e of events) { const { h, ...body } = e; e.h = sha(`${prev}:${canonicalize(JSON.parse(JSON.stringify(body)))}`); prev = e.h; }
  return "sha256:" + prev;
};
const old = createGame(c, { mode: "authority", storage: mem(), allowTimeTravel: true });
old.startJourney({ name: "Old Timer", classId: "guardian" });
old.completeTask("task_micro_005");
const legacy = structuredClone(old.state);
check("the offline rules keep a plain list", legacy.events.length > 3 && legacy.events.every(e => e.seq === undefined && e.cause === undefined && e.actor === undefined));
const at = legacy.events.findIndex(e => e.type === "achievement.unlocked" && e.id === FIRST);
const upTo = { events: legacy.events.slice(0, at + 1) };
oldChain(upTo.events);
legacy.receipts[FIRST] = issueReceipt({ keys, userRef: REF, achievement: c.achById[FIRST], bindings: { "stats.tasks.completed": 1 }, state: upTo, environment: "production" });
const oldHead = oldChain(legacy.events);
check("old chains verify unchanged", auditEvents(legacy).intact === true && auditEvents(legacy).head === oldHead && chainEvents(legacy) === oldHead);
const before = legacy.events.length;
const cont = server(legacy);
s = tell(cont, FIRST);
check("an old receipt still says who and why", s.recorded === false && s.who.issuedBy === SERVER && s.why.read["stats.tasks.completed"] === 1 && s.why.condition === c.achById[FIRST].unlockCondition);
check("and is honest that its causes weren't recorded", s.causedBy.length === 0 && s.approvedBy.length === 0 && s.chain.intact === true);
check("an old account keeps playing", cont.completeTask("task_micro_002").ok === true);
chainEvents(cont.state);
const added = cont.state.events.slice(before);
check("play continues the old log with numbered events", added.length > 0 && added.every((e, k) => e.seq === before + k + 1) && auditEvents(cont.state).intact === true);
check("new events link to each other", added.some(e => e.cause === added.find(x => x.type === "task.completed").seq));

done("chronicle");
