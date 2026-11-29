// Game rules and actions for MoneyPlugHub. Rules follow content/data/progression.json, xp-curve.json
// and forge-config.json. The same code runs in three modes:
//   local     - browser-only demo. Progress in localStorage, unverified, no receipts.
//   authority - runs on the server (web/server). Server clock, verified stats only from provider
//               evidence, and every unlock goes through opts.onUnlock to get a signed receipt.
//   mirror    - the client's read-only copy of server state; actions are sent to the server instead.
// Lineage, crafting and trading are not simulated.
import { evaluate } from "./dsl.js";
import { verifySigil } from "./seal.js";
import * as Forge from "./forge.js";

const SAVE_KEY = "mph.save.v1";
const HOUR = 3600e3, DAY = 24 * HOUR;
const RARITIES = ["common", "uncommon", "rare", "mythic", "primordial"];
const DECAY = [1, 0.5, 0.25, 0];
const PERIOD = { micro: HOUR, weekly: 7 * DAY, monthly: 30 * DAY, lifestyle: 30 * DAY };
const MASTERY = { default: [0, 5, 15, 25, 60, 100], structural: [0, 1, 3, 5, 12, 20] };
const MASTERY_NAMES = ["Untried", "Novice", "Apprentice", "Adept", "Expert", "Master"];
const STAGE_LEVEL_OFFSET = [0, 0, 5, 12, 20, 30];
const SOFT_CAP = 1500, SOFT_CAP_RATE = 0.25;
const INVOKE_COOLDOWN = HOUR;

// Which task tags feed sigil XP to which family. Cosmic and primordial sigils draw from every task.
export const FAMILY_TAGS = {
  thrift: ["behavior", "shopping", "lifestyle", "food", "home", "utilities", "transport"],
  vault: ["saving", "emergency-fund", "insurance", "security"],
  flow: ["budgeting", "automation", "planning", "tracking", "bills"],
  harvest: ["income", "learning", "food"],
  shadow: ["debt", "subscriptions"],
  dream: ["reflection", "goals", "learning"],
  lineage: ["social"],
};
const ALL_TASK_SHARE = { cosmic: 0.25, primordial: 0.1 };

const OMENS = {
  thrift: ["A coin unspent is a coin that stays.", "Small fires, tended daily, warm the whole house."],
  vault: ["Stone that is spent is no longer a wall.", "The deepest vaults are built one stone at a time."],
  flow: ["Water finds its channel when you dig one.", "Direct the river before it directs you."],
  harvest: ["Plant in spare hours; reap in hard ones.", "Every field began as a single seed."],
  shadow: ["What you do not use still uses you.", "A chain is only as strong as your forgetting."],
  dream: ["Ask why before you ask how much.", "The margin holds what the page forgets."],
  cosmic: ["Stars are only visible to those who keep looking up.", "Consistency is a constellation drawn one night at a time."],
  lineage: ["Fire is the only thing that grows when shared.", "Roots hold what branches cannot."],
  primordial: ["Before the realm, the heart. Before the heart, the choice.", "The serpent grows by returning."],
};

export const dayKey = ts => {
  const d = new Date(ts - 4 * HOUR); // the streak day rolls over at 04:00 local time
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const dayNum = key => { const [y, m, d] = key.split("-").map(Number); return Math.round(Date.UTC(y, m - 1, d) / DAY); };

function hashStr(s) { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function seeded(list, seed, n) {
  const arr = [...list]; let h = hashStr(seed);
  for (let i = arr.length - 1; i > 0; i--) { h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0; const j = h % (i + 1); [arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr.slice(0, n);
}

function freshState() {
  return {
    version: 1,
    createdAt: Date.now(),
    clockOffsetMs: 0,
    profile: null, // { name, classId, monthlyExpenses }
    xp: { lifetime: 0 },
    streak: { current: 0, longest: 0, lastDay: null, shields: 0, golden: 0 },
    completions: [], // { taskId, at, day, xp }
    events: [],      // { type, at, ...fields }
    savings: [],     // { at, amount, kind, note } - self-reported; never counts toward verified achievements on a server
    evidence: [],    // { at, kind, amount?, account?, what?, source, ref } - written only by the server from a linked-account provider
    receipts: {},    // achievement id -> signed receipt (server mode only)
    forged: {},      // usig id -> sigil forged by this player (sealed by the server in verified play)
    forge: { spent: 0, bonusCharges: 0 },
    ritual: { week: null, done: false, completed: 0 }, // weekly ritual (progression.json#weeklyRitual)
    claims: [],      // { taskId, at } - bank-required tasks waiting for matching evidence (server mode)
    notes: [],       // { id, taskId, at, text } - notes written for note-proven tasks (progression.json#noteProof)
    sigils: {},      // id -> { acquiredAt, sigilXp, stage, version, invocations, lastInvokedAt, source }
    equipped: {},    // family -> sigil id
    achievements: {},// id -> unlockedAt
    verified: {},    // sigil id -> verification result
    verifications: 0,
  };
}

const browserStorage = {
  load() { try { return JSON.parse(localStorage.getItem(SAVE_KEY)); } catch { return null; } },
  save(s) { try { localStorage.setItem(SAVE_KEY, JSON.stringify(s)); } catch { /* storage unavailable: progress lasts for this session */ } },
};

export function createGame(content, opts = {}) {
  const C = content;
  const mode = opts.mode || "local";
  const storage = opts.storage || browserStorage;
  const timeTravel = mode === "local" || Boolean(opts.allowTimeTravel);
  const tierOf = {};
  for (const t of C.xp.tiers) for (const id of t.sigilsUnlockable) tierOf[id] = t;
  const classes = C.progression.financialIdentityClasses.classes;
  const stageDefs = C.forge.evolution.stages;
  const rarityMult = C.forge.evolution.rarityMultiplier;
  const listeners = new Set();

  let state = storage.load() || freshState();
  if (state.version !== 1) state = freshState();
  state.evidence ||= [];
  state.receipts ||= {};
  state.forged ||= {};
  state.forge ||= { spent: 0 };
  state.forge.bonusCharges ||= 0;
  state.ritual ||= { week: null, done: false, completed: 0 };
  state.claims ||= [];
  state.notes ||= [];

  const save = () => storage.save(state);
  const emit = () => { save(); listeners.forEach(fn => fn(state)); };
  const now = () => Date.now() + (timeTravel ? state.clockOffsetMs : 0);
  const today = () => dayKey(now());
  // On a server every event is recorded through the chronicle (opts.chronicle), which numbers it and
  // keeps who did it (when it wasn't the player), which earlier events caused it, what it approves and
  // why. logEvent returns the event's number there. The offline demo keeps a plain list.
  // `because` is the event that the ones logged next follow from; lead() logs an event and makes it that.
  const journal = opts.chronicle || null;
  let because;
  const logEvent = (type, fields = {}, link = {}) => {
    const entry = { type, at: now(), ...fields };
    if (!journal) { state.events.push(entry); return undefined; }
    return journal.append(state.events, { ...entry, ...link, cause: link.cause ?? because }).seq;
  };
  const lead = (type, fields, link) => (because = logEvent(type, fields, link));
  const following = (seq, fn) => { const prev = because; because = seq ?? prev; try { return fn(); } finally { because = prev; } };
  const refs = (...seqs) => { const l = seqs.flat().filter(Boolean); return l.length ? l : undefined; };
  const bankActor = source => (String(source).startsWith("bank:") ? source : "bank:" + source);

  // ---------- derived values
  function levelInfo(lifetime = state.xp.lifetime) {
    const levels = C.xp.levels;
    let lv = levels[0];
    for (const l of levels) { if (l.cumulativeXp <= lifetime) lv = l; else break; }
    return { level: lv.level, title: lv.title, tier: lv.tier, xpInto: lifetime - lv.cumulativeXp, xpToNext: lv.xpToNext, row: lv };
  }
  const level = () => levelInfo().level;
  const classInfo = () => classes.find(c => c.id === state.profile?.classId) || null;
  const countsByCategory = () => {
    const out = { micro: 0, daily: 0, weekly: 0, monthly: 0, structural: 0, lifestyle: 0 };
    for (const c of state.completions) { const t = C.taskById[c.taskId]; if (t) out[t.category]++; }
    return out;
  };
  function mastery(category) {
    const count = countsByCategory()[category];
    const th = MASTERY[category] || MASTERY.default;
    let rank = 0; th.forEach((v, i) => { if (count >= v) rank = i; });
    return { rank, name: MASTERY_NAMES[rank], count, next: th[rank + 1] ?? null };
  }
  const completionsOf = id => state.completions.filter(c => c.taskId === id);

  function repeatIndex(task) {
    const done = completionsOf(task.id);
    if (task.category === "structural") return done.length ? 3 : 0;
    if (task.category === "daily") return done.filter(c => c.day === today()).length;
    const since = now() - PERIOD[task.category];
    return done.filter(c => c.at > since).length;
  }
  function nextAvailableAt(task) {
    if (task.category === "structural") return null;
    const done = completionsOf(task.id);
    if (!done.length) return null;
    if (task.category === "daily") return "tomorrow";
    const oldestInWindow = done.filter(c => c.at > now() - PERIOD[task.category]).sort((a, b) => a.at - b.at)[0];
    return oldestInWindow ? oldestInWindow.at + PERIOD[task.category] : null;
  }

  function xpPreview(task, streakAfter = state.streak.current) {
    const idx = repeatIndex(task);
    const decay = DECAY[Math.min(idx, 3)];
    const lv = level();
    const cls = classInfo();
    const parts = {
      streak: Math.min(0.5, 0.01 * streakAfter),
      mastery: Math.min(0.1, 0.02 * mastery(task.category).rank),
      affinity: cls && task.tags.some(t => cls.affinityTags.includes(t)) ? 0.1 : 0,
      milestones: 0.05 * [25, 50, 75].filter(m => lv >= m).length,
    };
    const additive = Math.min(1, Object.values(parts).reduce((a, b) => a + b, 0));
    const multiplier = 1;
    return { base: task.xp, decay, repeatIndex: idx, parts, additive, multiplier, xp: Math.floor(task.xp * decay * (1 + additive) * multiplier) };
  }

  function todaysXp() {
    const d = today();
    return state.completions.filter(c => c.day === d).reduce((a, c) => a + c.xp, 0);
  }

  // ---------- streak
  function touchStreak(notices) {
    const d = today(), s = state.streak;
    if (s.lastDay === d) return;
    if (!s.lastDay) s.current = 1;
    else {
      const gap = dayNum(d) - dayNum(s.lastDay) - 1; // missed days
      if (gap <= 0) s.current += 1;
      else if (gap === 1 && s.shields > 0) { s.shields--; s.current += 1; notices.push({ kind: "info", text: "A streak shield covered yesterday. Your streak lives on." }); }
      else if (gap <= 3 && s.golden > 0) { s.golden--; s.current += 1; notices.push({ kind: "info", text: "Your golden shield covered the missed days." }); }
      else {
        if (s.current >= 14 && gap <= 2) logEvent("streak.restarted", { previousLength: s.current, gapDays: gap });
        logEvent("streak.broken", { previousLength: s.current });
        notices.push({ kind: "info", text: `Your ${s.current}-day ember is resting. A new streak starts today.` });
        s.current = 1;
      }
    }
    s.lastDay = d;
    s.longest = Math.max(s.longest, s.current);
    logEvent("streak.extended", { length: s.current });
    for (const r of C.progression.streakSystem.rewards) {
      if (r.days === s.current) {
        const xp = payBonus(r.bonusXp);
        if (r.grant === "streakShield") s.shields = Math.min(2, s.shields + 1);
        if (r.grant === "goldenShield") s.golden = Math.min(1, s.golden + 1);
        notices.push({ kind: "streak", text: `${r.days}-day streak!${bonusText(xp)}${r.grant ? ` You earned a ${r.grant === "goldenShield" ? "golden shield" : "streak shield"}.` : ""}` });
      }
    }
  }

  // ---------- sigils
  // Library sigils are shared content; forged sigils belong to this player only.
  function sigil(id) { return C.sigilById[id] || state.forged[id] || null; }
  const owned = id => Boolean(state.sigils[id]);
  const slots = () => 3 + Math.floor(level() / 10);
  function grantSigil(id, source, notices) {
    const s = sigil(id);
    if (!s || owned(id)) return false;
    state.sigils[id] = { acquiredAt: now(), sigilXp: 0, stage: 0, version: 1, invocations: 0, lastInvokedAt: null, source };
    if (!state.equipped[s.category] && Object.keys(state.equipped).length < slots()) state.equipped[s.category] = id;
    logEvent("sigil.acquired", { id, rarity: s.rarity, family: s.category, source });
    notices.push({ kind: "sigil", sigilId: id, text: `Sigil earned: ${s.name}` });
    return true;
  }
  function addSigilXp(id, amount) {
    if (!owned(id) || amount <= 0) return;
    state.sigils[id].sigilXp += Math.round(amount * (rarityMult[sigil(id).rarity] || 1));
  }
  function routeSigilXp(task, awarded) {
    for (const [family, tags] of Object.entries(FAMILY_TAGS)) {
      if (!task.tags.some(t => tags.includes(t))) continue;
      feedFamily(family, awarded, 0.5);
    }
    for (const [family, share] of Object.entries(ALL_TASK_SHARE)) feedFamily(family, awarded, share);
  }
  function feedFamily(family, awarded, equippedShare) {
    const eq = state.equipped[family];
    for (const id of Object.keys(state.sigils)) {
      if (sigil(id)?.category !== family) continue;
      addSigilXp(id, awarded * (id === eq ? equippedShare : 0.1));
    }
  }
  const unlockLevel = s => tierOf[s.id]?.levels[0] ?? (s.rarity === "primordial" ? 90 : 1);

  function evolution(id) {
    const s = sigil(id), o = state.sigils[id];
    const maxStage = s.realmMetadata.continuum.transitions.length;
    if (!o) return null;
    if (o.stage >= maxStage) return { current: o.stage, next: null, maxStage, eligible: false, requirements: [], reason: o.stage >= 5 ? "Fully transcendent." : `This sigil's realm has ${maxStage} phase transitions, so it caps at stage ${maxStage}. Crafting adds transitions (coming with lineage features).` };
    const next = o.stage + 1, def = stageDefs[next];
    const reqLevel = unlockLevel(s) + STAGE_LEVEL_OFFSET[next];
    const requirements = [
      { label: "Sigil XP", current: o.sigilXp, required: def.sigilXp, met: o.sigilXp >= def.sigilXp },
      { label: "Your level", current: level(), required: reqLevel, met: level() >= reqLevel },
    ];
    if (next === 4) requirements.push({ label: "A craft or a descendant (needs lineage features)", current: 0, required: 1, met: false });
    return { current: o.stage, next, maxStage, def, eligible: requirements.every(r => r.met), requirements, phase: def.phase, prefix: def.prefix };
  }
  const displayName = id => { const o = state.sigils[id], s = sigil(id); const p = o ? stageDefs[o.stage].prefix : ""; return p ? `${p} ${s.name}` : s.name; };

  // ---------- achievements
  function familyComplete(f) { const all = C.sigils.filter(s => s.category === f); return all.length > 0 && all.every(s => owned(s.id)); }
  function longestDayRun(filterFn) {
    const days = [...new Set(state.completions.filter(c => filterFn(C.taskById[c.taskId])).map(c => dayNum(c.day)))].sort((a, b) => a - b);
    let best = 0, run = 0, prev = null;
    for (const d of days) { run = prev !== null && d === prev + 1 ? run + 1 : 1; best = Math.max(best, run); prev = d; }
    return best;
  }
  // Inputs for "verified" achievements. In local mode they come from the user's own log and task
  // check-offs (unverified demo). On a server they come only from provider evidence records, so
  // typing in an amount or ticking "Automate your savings" can never unlock a verified achievement.
  function verifiedStats() {
    if (mode === "local") {
      const n = id => completionsOf(id).length;
      const sum = kind => state.savings.filter(x => !kind || x.kind === kind).reduce((a, x) => a + x.amount, 0);
      const monthly = state.profile?.monthlyExpenses || 0;
      return {
        savings: { total: sum(), emergencyFund: sum("emergency"), emergencyMonths: monthly ? sum("emergency") / monthly : 0, rateMonthsAtOrAbove: () => 0 },
        debt: { accountsCleared: n("task_structural_007"), consumerBalance: n("task_structural_024") ? 0 : null },
        income: { sideTotal: sum("side-income") },
        subscriptions: {
          cancelled: state.completions.filter(c => { const t = C.taskById[c.taskId]; return t?.tags.includes("subscriptions") && /cancel/i.test(t.title); }).length,
          annualSavings: sum("subscription"),
        },
        automation: { savings: n("task_structural_003") > 0, bills: n("task_structural_004") > 0, debt: n("task_structural_025") > 0 },
      };
    }
    const ev = kind => state.evidence.filter(e => e.kind === kind);
    const total = (kind, filter = () => true) => ev(kind).filter(filter).reduce((a, e) => a + (e.amount || 0), 0);
    const latest = kind => ev(kind).sort((a, b) => b.at - a.at)[0] ?? null;
    const emergency = total("savings-deposit", e => e.account === "emergency");
    const expenses = latest("monthly-expenses")?.amount || 0;
    const balance = latest("debt-balance");
    const automated = what => ev("automation").some(e => e.what === what);
    return {
      savings: { total: total("savings-deposit"), emergencyFund: emergency, emergencyMonths: expenses ? emergency / expenses : 0, rateMonthsAtOrAbove: () => 0 },
      debt: { accountsCleared: ev("debt-cleared").length, consumerBalance: balance ? balance.amount : null },
      income: { sideTotal: total("income") },
      subscriptions: { cancelled: ev("subscription-cancelled").length, annualSavings: total("subscription-cancelled") },
      automation: { savings: automated("savings"), bills: automated("bills"), debt: automated("debt") },
    };
  }

  function buildContext() {
    const n = id => completionsOf(id).length;
    const ownedList = Object.keys(state.sigils).map(id => sigil(id)).filter(Boolean);
    const byRarity = Object.fromEntries(RARITIES.map(r => [r, ownedList.filter(s => s.rarity === r).length]));
    const matches = (e, filter) => !filter || Object.entries(filter).every(([k, v]) => e[k] === v);
    const verified = verifiedStats();
    return {
      stats: {
        streak: { current: state.streak.current, longest: state.streak.longest },
        xp: { lifetime: state.xp.lifetime },
        level: level(),
        prestige: 0,
        tasks: { completed: state.completions.length, byCategory: countsByCategory() },
        savings: verified.savings,
        debt: verified.debt,
        income: verified.income,
        subscriptions: verified.subscriptions,
        behavior: {
          noSpendDays: n("task_daily_002") + 2 * n("task_weekly_004") + 7 * n("task_monthly_007"),
          impulsesCooledOff: n("task_micro_015") + n("task_daily_009") + n("task_weekly_021") + n("task_lifestyle_015"),
          consecutiveLoggingDays: longestDayRun(t => t?.tags.includes("tracking")),
          consecutiveMealPrepWeeks: n("task_weekly_003"),
          billsNegotiated: n("task_monthly_003"),
          consecutiveBudgetMonths: n("task_monthly_001"),
          journalEntries: n("task_weekly_027") + n("task_monthly_029") + n("task_lifestyle_017") + n("task_micro_019"),
        },
        sigils: {
          distinctOwned: ownedList.length, byRarity, crafted: 0, forged: Object.keys(state.forged).length,
          maxStage: Math.max(0, ...Object.values(state.sigils).map(o => o.stage)),
          verifications: state.verifications,
          invocations: Object.values(state.sigils).reduce((a, o) => a + o.invocations, 0),
          familyComplete,
        },
        rituals: { completed: state.ritual.completed },
        activeDays: new Set(state.completions.map(c => c.day)).size,
        lineage: { activeReferrals: 0, depth: 0, descendantsAtLevel: () => 0, descendantsWithRarity: () => 0, clanGoalsCompleted: 0 },
      },
      profile: {
        complete: Boolean(state.profile?.name && state.profile?.classId),
        identityClass: state.profile?.classId ?? null,
        automation: verified.automation,
      },
      events: {
        count: (type, filter) => state.events.filter(e => e.type === type && matches(e, filter)).length,
        any: (type, pred) => state.events.some(e => e.type === type && pred(e)),
      },
      sigils: { any: pred => ownedList.some(s => pred(s)), all: pred => ownedList.every(s => pred(s)) },
      verify: s => (s && state.verified[s.id]) ? { lineageIntact: state.verified[s.id].checks.lineageIntact } : { lineageIntact: false },
    };
  }
  // ---------- bonus XP pacing (progression.json#bonusXp)
  // Bonus XP (achievements, streak milestones) earned in one action can take you up to the next
  // level, not past it. The rest goes into a reserve that pays out alongside later task XP, so a
  // big verified deposit or a pile of sign-up unlocks never skips a dozen levels at once.
  let bonusCeiling = null;
  function payBonus(amount) {
    const room = bonusCeiling === null ? amount : Math.max(0, bonusCeiling - state.xp.lifetime);
    const paid = Math.min(amount, room);
    state.xp.lifetime += paid;
    state.xp.reserve = (state.xp.reserve || 0) + (amount - paid);
    return { paid, banked: amount - paid };
  }
  const bonusText = ({ paid, banked }) => banked && paid ? ` (+${paid.toLocaleString()} XP now, +${banked.toLocaleString()} to your reserve)`
    : banked ? ` (+${banked.toLocaleString()} XP to your reserve)` : paid ? ` (+${paid.toLocaleString()} XP)` : "";

  // Achievements written as "<path> >= <number>" with the same path form a ladder ($50, $100, …).
  // When several rungs unlock together, only the highest pays XP; all of them still unlock.
  const LADDER = /^\s*([A-Za-z_][\w.]*(?:\([^)]*\))?)\s*>=\s*(-?\d+(?:\.\d+)?)\s*$/;
  const ladderOf = a => { const m = LADDER.exec(a.unlockCondition); return m ? { key: m[1], n: Number(m[2]) } : null; };

  function runAchievements(notices) {
    for (let pass = 0; pass < 5; pass++) {
      const ctx = buildContext();
      const fresh = [];
      for (const a of C.achievements) {
        if (state.achievements[a.id]) continue;
        const bindings = {};
        if (evaluate(a.unlockCondition, ctx, bindings)) fresh.push({ a, bindings });
      }
      if (!fresh.length) return;
      const top = {};
      for (const { a } of fresh) { const l = ladderOf(a); if (l && (!top[l.key] || l.n > ladderOf(top[l.key]).n)) top[l.key] = a; }
      for (const { a, bindings } of fresh) {
        state.achievements[a.id] = now();
        const l = ladderOf(a), coveredBy = l && top[l.key] !== a ? top[l.key] : null;
        const xp = coveredBy ? { paid: 0, banked: 0 } : payBonus(a.xpReward);
        const unlocked = logEvent("achievement.unlocked", { id: a.id, rarity: a.rarity }, { why: { condition: a.unlockCondition, read: bindings } });
        // On a server this signs a receipt over the achievement, the values the condition read and the event log head
        // (which is the unlock event just logged), then records that the receipt key vouched for the unlock.
        if (opts.onUnlock) {
          const receipt = state.receipts[a.id] = opts.onUnlock(a, bindings, state);
          logEvent("receipt.issued", { id: a.id, receiptId: receipt?.payload?.receiptId }, { actor: opts.issuer, cause: unlocked, approves: unlocked });
        }
        notices.push({ kind: "achievement", achId: a.id, text: `Achievement: ${a.title}${coveredBy ? ` (XP counted in ${coveredBy.title})` : bonusText(xp)}` });
        following(unlocked, () => {
          if (a.sigilReward && !grantSigil(a.sigilReward, a.id, notices)) {
            const bonus = 250 * (RARITIES.indexOf(a.rarity) + 1);
            addSigilXp(a.sigilReward, bonus);
          }
        });
      }
    }
  }

  function withLevelCheck(fn) {
    const start = levelInfo();
    const before = start.level;
    const notices = [];
    bonusCeiling = start.xpToNext ? start.row.cumulativeXp + start.xpToNext : null;
    because = undefined;
    let result;
    try {
      result = fn(notices) || {};
      runAchievements(notices);
      const after = level();
      if (after > before) {
        for (let l = before + 1; l <= after; l++) logEvent("level.up", { level: l });
        const info = levelInfo();
        notices.unshift({ kind: "level", text: `Level ${after}: ${info.title}`, level: after });
        runAchievements(notices);
      }
    } finally {
      bonusCeiling = null;
      because = undefined;
    }
    emit();
    return { ...result, notices };
  }

  // ---------- completing a task (pays XP, streak, ritual, sigils). Callers wrap it in withLevelCheck.
  // `cause`: the events this completion follows from, when it wasn't simply the player's own action.
  function recordCompletion(task, notices, extra = {}, cause) {
    // Logged first so the streak, ritual, sigil and achievement events that follow are recorded as its effects.
    const seq = lead("task.completed", { id: task.id, category: task.category }, { cause });
    touchStreak(notices);
    const pv = xpPreview(task, state.streak.current);
    const prior = todaysXp();
    let awarded = pv.xp;
    if (prior + awarded > SOFT_CAP) {
      const over = prior + awarded - Math.max(prior, SOFT_CAP);
      awarded = awarded - over + Math.floor(over * SOFT_CAP_RATE);
    }
    const firstTime = completionsOf(task.id).length === 0;
    state.completions.push({ taskId: task.id, at: now(), day: today(), xp: awarded, ...extra, ...(seq && { ev: seq }) });
    state.xp.lifetime += awarded;
    // Banked bonus XP pays out alongside task XP: up to the same amount again per task.
    const fromReserve = Math.min(state.xp.reserve || 0, awarded);
    if (fromReserve) { state.xp.reserve -= fromReserve; state.xp.lifetime += fromReserve; }
    routeSigilXp(task, awarded);
    checkRitual(notices);
    if (task.sigilReward) {
      if (firstTime) grantSigil(task.sigilReward, task.id, notices);
      else addSigilXp(task.sigilReward, 50);
    }
    notices.unshift({ kind: "xp", text: `+${awarded} XP${fromReserve ? ` (+${fromReserve} from reserve)` : ""} · ${task.title}`, xp: awarded + fromReserve });
    return { awarded, fromReserve, preview: pv, seq };
  }

  // ---------- bank verification (progression.json#bankVerification)
  // A money task completed within windowDays of matching bank evidence (either order) is marked
  // bank-verified and pays a bonus. Event evidence (a deposit, a cancelled subscription) confirms at
  // most one completion; standing evidence (a fact about the accounts, like automated savings)
  // matches whenever it was recorded and can confirm several tasks.
  // Tasks with required: true can't be self-reported on a server: completing one records a claim
  // that pays nothing until matching evidence arrives, and lapses after claimDays.
  const BANK = C.progression.bankVerification || { tasks: {} };
  const STANDING = new Set(BANK.standingKinds || []);
  const WINDOW_MS = (BANK.windowDays || 7) * DAY;
  const CLAIM_DAYS = BANK.claimDays || 14;
  const ruleParts = rule => rule.allOf || [rule];
  const evidenceMatches = (part, e, at) => e.kind === part.kind
    && (STANDING.has(e.kind) || (!e.verifies && Math.abs((e.occurredAt ?? e.at) - at) <= WINDOW_MS))
    && (!part.what || e.what === part.what) && (!part.account || e.account === part.account)
    && (part.minAmount === undefined || (e.amount ?? 0) >= part.minAmount) && (part.maxAmount === undefined || (e.amount ?? Infinity) <= part.maxAmount);
  // The evidence records that satisfy every part of a rule for something done at `at`, or null.
  function findEvidence(rule, at) {
    const found = [];
    for (const part of ruleParts(rule)) {
      const e = state.evidence.find(ev => !found.includes(ev) && evidenceMatches(part, ev, at));
      if (!e) return null;
      found.push(e);
    }
    return found;
  }
  const consume = (records, taskId) => { for (const e of records) if (!STANDING.has(e.kind)) e.verifies = taskId; };
  const refOf = records => records[0].ref || records[0].kind;
  const bankBonus = awarded => payBonus(Math.round(awarded * (BANK.bonusShare ?? 0.5)));
  // How a bank confirmation is recorded: the bank is the actor, the evidence is the cause, and it approves the completion.
  const bankProof = (records, completion) => ({ actor: bankActor(records[0].source), cause: refs(records.map(e => e.ev)), approves: completion });

  function verifyCompletions(notices) {
    for (const c of state.completions) {
      const rule = BANK.tasks[c.taskId];
      if (!rule || c.bankVerified) continue;
      const found = findEvidence(rule, c.at);
      if (!found) continue;
      consume(found, c.taskId);
      c.bankVerified = refOf(found);
      const xp = bankBonus(c.xp);
      logEvent("task.bank-verified", { id: c.taskId }, bankProof(found, c.ev));
      notices.push({ kind: "achievement", text: `Your bank confirmed: ${C.taskById[c.taskId]?.title}${bonusText(xp)}` });
    }
  }
  // Turns claims with matching evidence into completions; drops claims older than claimDays.
  function verifyClaims(notices) {
    for (const claim of [...state.claims]) {
      const task = C.taskById[claim.taskId], rule = BANK.tasks[claim.taskId];
      const found = task && rule ? findEvidence(rule, claim.at) : null;
      if (found) {
        state.claims.splice(state.claims.indexOf(claim), 1);
        consume(found, claim.taskId);
        const r = recordCompletion(task, notices, { bankVerified: refOf(found) }, refs(claim.ev, found.map(e => e.ev)));
        const xp = bankBonus(r.awarded);
        logEvent("task.bank-verified", { id: claim.taskId }, bankProof(found, r.seq));
        notices.push({ kind: "achievement", text: `Your bank confirmed: ${task.title}${bonusText(xp)}` });
      } else if (!task || !rule || now() - claim.at > CLAIM_DAYS * DAY) {
        state.claims.splice(state.claims.indexOf(claim), 1);
        logEvent("task.claim-expired", { id: claim.taskId }, { cause: claim.ev });
        if (task) notices.push({ kind: "info", text: `Your bank didn't show "${task.title}" within ${CLAIM_DAYS} days, so it wasn't counted. Try again once it's in place.` });
      }
    }
  }
  const bankVerifiable = taskId => Boolean(BANK.tasks[taskId]);
  // In the offline demo there's no bank, so required tasks complete like any other (unverified).
  const bankRequired = taskId => mode !== "local" && Boolean(BANK.tasks[taskId]?.required);
  // A claim older than claimDays no longer counts as pending (the next action drops it).
  const pendingClaim = taskId => state.claims.find(c => c.taskId === taskId && now() - c.at <= CLAIM_DAYS * DAY) || null;

  // ---------- note-proven tasks (progression.json#noteProof)
  // The note is the proof, so it has to be a real one: enough words for the task's category, varied
  // real words rather than filler or keyboard mashing, and never a copy of an earlier note.
  const NOTES = C.progression.noteProof || { tasks: {}, minWords: {} };
  const NOTE_MAX = NOTES.maxChars || 4000;
  function noteRule(taskId) {
    const rule = NOTES.tasks[taskId];
    if (!rule) return null;
    return { prompt: rule.prompt, minWords: rule.minWords ?? NOTES.minWords[C.taskById[taskId]?.category] ?? 10, maxChars: NOTE_MAX };
  }
  const noteWords = text => String(text || "").toLowerCase().match(/[a-z][a-z'’-]*|\$?\d[\d,.]*%?/g) || [];
  const normalizeNote = text => noteWords(text).join(" ");
  // Returns why a note doesn't count, or null when it does.
  function noteProblem(taskId, text) {
    const rule = noteRule(taskId);
    const raw = String(text ?? "").trim();
    if (!raw) return `Write your note first: ${rule.prompt}`;
    if (raw.length > rule.maxChars) return `Keep the note under ${rule.maxChars.toLocaleString()} characters.`;
    const words = noteWords(raw);
    if (words.length < rule.minWords) return `Write at least ${rule.minWords} words. You have ${words.length}.`;
    const letters = words.filter(w => /[a-z]/.test(w));
    const varied = new Set(letters).size;
    // Lists repeat words like "minimum" and "at", so variety is measured against the note itself.
    if (varied < Math.max(4, Math.ceil(letters.length * 0.4))) return "The note repeats itself. Write it in your own words.";
    // Keyboard mashing: words without vowels, very long words, or long runs of one character.
    const odd = letters.filter(w => w.length > 3 && !/[aeiouy]/.test(w)).length + letters.filter(w => w.length > 20).length;
    if (/([a-z])\1{4,}/i.test(raw.replace(/\s/g, "")) || odd > letters.length * 0.25) return "That doesn't read like a note. Write a few real sentences.";
    const norm = normalizeNote(raw);
    if (state.notes.some(n => normalizeNote(n.text) === norm)) return "You've written this note before. Write a new one.";
    return null;
  }

  // ---------- "with someone" tasks (progression.json#jointProof)
  // On a server these count only when a partner confirms (server/referrals.mjs calls completeWith).
  // The offline demo has no partners, so they complete like any other task there.
  const JOINT = C.progression.jointProof || { tasks: [] };
  const jointTask = taskId => JOINT.tasks.includes(taskId);
  const needsPartner = taskId => mode !== "local" && jointTask(taskId);

  // ---------- weekly ritual (progression.json#weeklyRitual)
  // Weeks run Monday to Sunday on streak days (which roll over at 04:00).
  const RITUAL = C.progression.weeklyRitual;
  const weekOf = key => Math.floor((dayNum(key) + 3) / 7); // day 0 (1970-01-01) was a Thursday
  function ritualStatus() {
    const week = weekOf(today());
    const done = state.completions.filter(c => weekOf(c.day) === week);
    const categories = new Set(done.map(c => C.taskById[c.taskId]?.category).filter(Boolean));
    const nextMonday = (week + 1) * 7 - 3;
    return {
      week, tasks: done.length, tasksNeeded: RITUAL.tasks, categories: categories.size, categoriesNeeded: RITUAL.categories,
      done: state.ritual.week === week && state.ritual.done, completed: state.ritual.completed,
      daysLeft: nextMonday - dayNum(today()), reward: ritualReward(), chargeIn: RITUAL.forgeChargeEvery - (state.ritual.completed % RITUAL.forgeChargeEvery),
    };
  }
  function ritualReward() {
    const need = levelInfo().xpToNext || C.xp.levels[C.xp.levels.length - 2].xpToNext;
    return Math.max(RITUAL.minRewardXp, Math.round((need * RITUAL.rewardShareOfLevel) / 10) * 10);
  }
  function checkRitual(notices) {
    const r = ritualStatus();
    if (r.done || r.tasks < r.tasksNeeded || r.categories < r.categoriesNeeded) return;
    state.ritual = { week: r.week, done: true, completed: state.ritual.completed + 1 };
    const xp = payBonus(r.reward);
    for (const id of Object.values(state.equipped)) addSigilXp(id, RITUAL.sigilXpToEquipped);
    const charge = state.ritual.completed % RITUAL.forgeChargeEvery === 0;
    if (charge) state.forge.bonusCharges += 1;
    logEvent("ritual.completed", { week: r.week, count: state.ritual.completed });
    notices.push({ kind: "streak", text: `Weekly ritual complete!${bonusText(xp)} Equipped sigils gained ${RITUAL.sigilXpToEquipped} sigil XP.${charge ? " You earned a forge charge." : ""}` });
  }

  // ---------- recommendations
  function board() {
    const d = today();
    const cls = classInfo();
    const avail = t => repeatIndex(t) < 3;
    const pick = (list, n, salt) => seeded(list.filter(avail), d + salt, n);
    const byCat = cat => C.tasks.filter(t => t.category === cat);
    const chosen = [];
    const add = list => { for (const t of list) if (!chosen.includes(t)) chosen.push(t); };
    if (cls) add(pick(C.tasks.filter(t => t.category !== "structural" && t.tags.some(x => cls.affinityTags.includes(x))), 1, "aff"));
    add(pick(byCat("micro"), 2, "m"));
    add(pick(byCat("daily"), 2, "d"));
    add(pick(byCat("weekly"), 1, "w"));
    add(pick([...byCat("monthly"), ...byCat("lifestyle")], 1, "ml"));
    add(pick(byCat("structural"), 1, "s"));
    const doneToday = state.completions.filter(c => c.day === d).map(c => C.taskById[c.taskId]).filter(Boolean);
    return { tasks: chosen, doneToday };
  }

  // ---------- public actions
  const api = {
    content: C,
    get state() { return state; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    ritualStatus, bankVerifiable, bankRequired, pendingClaim, claimDays: CLAIM_DAYS, noteRule, noteProblem, jointTask, needsPartner, now, today, levelInfo, level, classInfo, classes, mastery, xpPreview, repeatIndex, nextAvailableAt, todaysXp,
    owned, slots, evolution, displayName, sigil, allSigils: () => [...C.sigils, ...Object.values(state.forged)], unlockLevel, tierOf, board, countsByCategory, FAMILY_TAGS,
    identityPath() {
      const totals = {};
      for (const [id, o] of Object.entries(state.sigils)) { const f = sigil(id)?.category; if (f) totals[f] = (totals[f] || 0) + o.sigilXp; }
      const [family, xp] = Object.entries(totals).sort((a, b) => b[1] - a[1])[0] || [classInfo()?.path, 0];
      const path = C.progression.sigilIdentityPaths.paths.find(p => p.family === family);
      if (!path) return null;
      const th = C.progression.sigilIdentityPaths.rankThresholds.sigilXpInFamily;
      let rank = 0; th.forEach((v, i) => { if (xp >= v) rank = i; });
      return { ...path, xp, rank, rankName: path.ranks[rank], nextAt: th[rank + 1] ?? null };
    },

    startJourney({ name, classId, monthlyExpenses }) {
      return withLevelCheck(notices => {
        state.profile = { name: name.trim(), classId, monthlyExpenses: Number(monthlyExpenses) || 0 };
        lead("profile.created", { classId });
        const cls = classInfo();
        if (cls) grantSigil(cls.starterSigil, "identity-class", notices);
      });
    },
    updateProfile(patch) {
      return withLevelCheck(() => { state.profile = { ...state.profile, ...patch }; });
    },

    completeTask(taskId, input = {}) {
      const task = C.taskById[taskId];
      if (!task) return { ok: false, reason: "Unknown task." };
      if (repeatIndex(task) >= 3) return { ok: false, reason: task.category === "structural" ? "Structural tasks count once." : "You've done this as often as it pays for now. It refreshes later." };
      if (needsPartner(taskId)) return { ok: false, reason: "Do this one together with someone you invited, or who invited you. Choose \u201cDo it together\u201d, and it counts when they confirm." };
      if (noteRule(taskId)) {
        const problem = noteProblem(taskId, input.note);
        if (problem) return { ok: false, reason: problem };
        return withLevelCheck(notices => {
          const note = { id: `note_${state.notes.length + 1}`, taskId, at: now(), text: String(input.note).trim() };
          state.notes.push(note);
          const r = recordCompletion(task, notices, { note: note.id });
          verifyClaims(notices);
          return { ok: true, ...r, noteId: note.id };
        });
      }
      if (bankRequired(taskId)) {
        if (pendingClaim(taskId)) return { ok: false, reason: "This one is already waiting for your bank to confirm it." };
        return withLevelCheck(notices => {
          const seq = lead("task.claimed", { id: taskId });
          state.claims.push({ taskId, at: now(), ...(seq && { ev: seq }) });
          verifyClaims(notices);
          const pending = Boolean(pendingClaim(taskId));
          if (pending) notices.push({ kind: "info", text: `Waiting for your bank: ${task.title}. The XP is paid when your linked bank shows it, within ${CLAIM_DAYS} days.` });
          return { ok: true, pending };
        });
      }
      return withLevelCheck(notices => {
        const r = recordCompletion(task, notices);
        verifyClaims(notices);
        verifyCompletions(notices);
        return { ok: true, ...r };
      });
    },

    // Server only: a partner confirmed a "with someone" task. partner: { userRef, displayName }.
    completeWith(taskId, partner) {
      const task = C.taskById[taskId];
      if (!task || !jointTask(taskId)) return { ok: false, reason: "That task isn't one you do with a partner." };
      if (repeatIndex(task) >= 3) return { ok: false, reason: "You've done this as often as it pays for now. It refreshes later." };
      return withLevelCheck(notices => {
        const r = recordCompletion(task, notices, { with: partner.userRef });
        logEvent("task.partner-confirmed", { id: taskId }, { actor: "partner:" + partner.userRef, approves: r.seq });
        verifyClaims(notices);
        notices.push({ kind: "info", text: `Done together with ${partner.displayName}.` });
        return { ok: true, ...r };
      });
    },

    logSavings({ amount, kind, note }) {
      const value = Math.round(Number(amount) * 100) / 100;
      if (!(value > 0)) return { ok: false, reason: "Enter an amount above zero." };
      return withLevelCheck(notices => {
        state.savings.push({ at: now(), amount: value, kind, note: (note || "").slice(0, 120) });
        lead("savings.updated", { kind, amount: value });
        const where = { general: "to savings", emergency: "to your emergency fund", "side-income": "of side income", subscription: "a year in subscription savings" }[kind] || "";
        notices.push({ kind: "info", text: `Logged $${value.toLocaleString()} ${where}.${mode === "local" ? "" : " Self-reported, so it doesn't count toward verified achievements."}` });
        return { ok: true };
      });
    },

    equip(id) {
      const s = sigil(id);
      if (!owned(id)) return { ok: false, reason: "You don't own this sigil yet." };
      if (!state.equipped[s.category] && Object.keys(state.equipped).length >= slots()) return { ok: false, reason: `All ${slots()} sigil slots are in use. Unequip one, or reach level ${(Math.floor(level() / 10) + 1) * 10} for another slot.` };
      state.equipped[s.category] = id; emit(); return { ok: true };
    },
    unequip(id) {
      const s = sigil(id);
      if (state.equipped[s.category] === id) { delete state.equipped[s.category]; emit(); }
      return { ok: true };
    },

    evolve(id) {
      const ev = evolution(id);
      if (!ev?.eligible) return { ok: false, reason: "Requirements not met yet." };
      return withLevelCheck(notices => {
        const o = state.sigils[id];
        o.stage = ev.next; o.version += 1;
        lead("sigil.evolved", { id, stage: o.stage });
        notices.push({ kind: "sigil", sigilId: id, text: `${sigil(id).name} evolved to ${ev.phase}.` });
        return { ok: true };
      });
    },

    invoke(id) {
      const o = state.sigils[id], s = sigil(id);
      if (!o) return { ok: false, reason: "You don't own this sigil yet." };
      const readyAt = (o.lastInvokedAt || 0) + INVOKE_COOLDOWN;
      if (now() < readyAt) return { ok: false, reason: `This sigil is resting. Invoke it again in ${Math.ceil((readyAt - now()) / 60000)} minutes.` };
      return withLevelCheck(() => {
        o.invocations += 1; o.lastInvokedAt = now();
        lead("sigil.invoked", { id });
        const tags = FAMILY_TAGS[s.category];
        const pool = C.tasks.filter(t => t.category !== "structural" && repeatIndex(t) < 3 && (!tags || t.tags.some(x => tags.includes(x))));
        const omens = OMENS[s.category];
        return {
          ok: true,
          effect: s.mcpMethods.invokeEffect,
          omen: omens[o.invocations % omens.length],
          suggestions: seeded(pool, today() + id + o.invocations, 3).map(t => t.id),
        };
      });
    },

    async verify(id) {
      const result = await verifySigil(sigil(id), { checkSignature: opts.checkSealSignature });
      return withLevelCheck(() => {
        state.verified[id] = result;
        state.verifications += 1;
        lead("sigil.verified", { id, intact: result.intact });
        return { ok: true, result };
      });
    },

    // Server only: records evidence from a linked-account provider (or a dev simulation), then re-evaluates.
    addEvidence(records, source) {
      const KINDS = ["savings-deposit", "income", "debt-cleared", "debt-balance", "subscription-cancelled", "automation", "monthly-expenses", "emergency-balance"];
      const clean = [];
      for (const r of [].concat(records || [])) {
        if (!KINDS.includes(r?.kind)) return { ok: false, reason: `Unknown evidence kind: ${r?.kind}` };
        const amount = r.amount === undefined ? undefined : Number(r.amount);
        if (amount !== undefined && !(amount >= 0 && Number.isFinite(amount))) return { ok: false, reason: "Evidence amounts must be zero or more." };
        if (r.kind === "automation" && !["savings", "bills", "debt"].includes(r.what)) return { ok: false, reason: "Automation evidence needs what: savings, bills or debt." };
        // occurredAt: when the money actually moved (e.g. a transaction date). Never in the future.
        const occurredAt = Number.isFinite(Number(r.occurredAt)) ? Math.min(Number(r.occurredAt), now()) : undefined;
        clean.push({ at: now(), occurredAt, kind: r.kind, amount, account: r.account === "emergency" ? "emergency" : r.kind === "savings-deposit" ? "general" : undefined, what: r.what, source, ref: String(r.ref || "").slice(0, 64) || undefined });
      }
      return withLevelCheck(notices => {
        state.evidence.push(...clean);
        // Each record remembers its event, so whatever it later confirms can name it as the cause.
        for (const e of clean) { const seq = logEvent("evidence.recorded", { kind: e.kind, source }, { actor: bankActor(source) }); if (seq) e.ev = seq; }
        because = refs(clean.map(e => e.ev));
        notices.push({ kind: "info", text: `Linked-account data received (${clean.length} record${clean.length === 1 ? "" : "s"}).` });
        verifyClaims(notices);
        verifyCompletions(notices);
        return { ok: true, recorded: clean.length };
      });
    },
    hydrate(next) { state = next; listeners.forEach(fn => fn(state)); },
    get mode() { return mode; },

    // ---------- Sigil Forge (forge.js, docs/sigil-forge.md)
    forgeStatus() {
      const earned = Forge.chargesEarned(level(), C.xp) + state.forge.bonusCharges;
      const count = Object.keys(state.forged).length;
      return { unlocked: level() >= Forge.FORGE_MIN_LEVEL, minLevel: Forge.FORGE_MIN_LEVEL, earned, spent: state.forge.spent, available: Math.max(0, earned - state.forge.spent), count, max: Forge.MAX_FORGED };
    },
    previewForge(draft) {
      const v = Forge.validateDraft(draft, { forge: C.forge, librarySigils: C.sigils, ownNames: Object.values(state.forged).map(s => s.name) });
      if (v.errors.length) return { ...v, rarity: null, sigil: null };
      const rarity = Forge.assignRarity(v.score, level(), v.draft);
      const preview = Forge.buildForgedSigil({ id: "usig_preview_000000", draft: v.draft, rarity, forge: C.forge, ownerRef: "uh_0000000000000000", level: level(), at: now() });
      return { ...v, rarity, sigil: preview };
    },
    forgeSigil(draft) {
      const st = api.forgeStatus();
      if (!st.unlocked) return { ok: false, reason: `The Forge opens at level ${st.minLevel}.` };
      if (!st.available) return { ok: false, reason: "You have no forge charges. You earn one every 5 levels." };
      if (st.count >= st.max) return { ok: false, reason: `You can keep up to ${st.max} forged sigils.` };
      const v = Forge.validateDraft(draft, { forge: C.forge, librarySigils: C.sigils, ownNames: Object.values(state.forged).map(s => s.name) });
      if (v.errors.length) return { ok: false, reason: v.errors.join(" "), validation: { errors: v.errors, warnings: v.warnings, score: v.score } };
      return withLevelCheck(notices => {
        const rarity = Forge.assignRarity(v.score, level(), v.draft);
        const id = Forge.newForgedId(v.draft.name);
        const s = Forge.buildForgedSigil({ id, draft: v.draft, rarity, forge: C.forge, ownerRef: opts.ownerRef || "uh_0000000000000000", level: level(), at: now() });
        const { payloadDigest, lineageRoot } = Forge.sealMessage(s);
        // On a server the authority signs it with its Ed25519 key; the offline demo can't sign.
        s.cryptographicSeal = opts.sealSigil ? opts.sealSigil(s) : {
          alg: "Ed25519", canonicalization: "JCS-RFC8785", keyId: "offline-demo", sealedFields: Forge.SEALED_FIELDS,
          payloadDigest, signature: "PLACEHOLDER_UNSIGNED_OFFLINE_DEMO", sealedAt: new Date(now()).toISOString(), lineageRoot, prevSealDigest: null,
        };
        state.forged[id] = s;
        state.forge.spent += 1;
        lead("sigil.forged", { id, rarity, validation: { warnings: v.warnings.length, score: v.score } });
        grantSigil(id, "forge", []);
        notices.unshift({ kind: "sigil", sigilId: id, text: `Forged ${s.name}, a ${rarity} ${s.category} sigil.` });
        return { ok: true, id, rarity, validation: { warnings: v.warnings, score: v.score } };
      });
    },

    advanceDay() {
      if (!timeTravel) return { ok: false, reason: "Time travel is only available in the offline demo and on development servers." };
      state.clockOffsetMs += DAY; emit(); return { ok: true };
    },
    exportSave() { return JSON.stringify(state, null, 2); },
    importSave(text) {
      if (mode !== "local") throw new Error("Saves can only be loaded in the offline demo. Verified progress lives on the server.");
      const next = JSON.parse(text);
      if (next?.version !== 1 || !next.xp) throw new Error("That isn't a MoneyPlugHub save file.");
      state = next; emit();
    },
    reset() { state = freshState(); emit(); },
  };
  return api;
}
