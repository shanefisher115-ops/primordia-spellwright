// Views. Each view is { mount(root, params), update() }: mount builds the page once,
// update re-renders the parts that depend on game state (so search inputs keep focus).
import { glyph } from "./glyph.js";
import { esc, fmt, money, cap, famStyle, timeAgo, chipGroup, toast, copyText } from "./ui.js";
import { accountPanel } from "./authviews.js";
import { bankPanel } from "./bankview.js";
import { referralPanel, openPartnerPicker } from "./referralview.js";
import { offerLink } from "./offerview.js";
export { auth, recoveryCodes } from "./authviews.js";

const CATS = ["micro", "daily", "weekly", "monthly", "structural", "lifestyle"];
const RARITIES = ["common", "uncommon", "rare", "mythic", "primordial"];
const FAMILIES = ["thrift", "vault", "flow", "harvest", "shadow", "dream", "cosmic", "lineage", "primordial"];
const ACH_TYPES = ["streak", "milestone", "xp", "savings", "behavioral", "sigil", "lineage"];
const SAVINGS_KINDS = { general: "General savings", emergency: "Emergency fund", "side-income": "Side income earned", subscription: "Subscription savings (per year)" };

const flame = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2c1 4 5 5.5 5 11a5 5 0 0 1-10 0c0-2.5 1.2-4 2.5-5 .1 1.8.8 3 2 3.5C11 9 10.5 5.5 12 2z" fill="var(--ember)"/></svg>`;

function act(game, result) {
  if (result instanceof Promise) return result.then(r => act(game, r));
  if (result?.notices?.length) toast(result.notices, game);
  else if (result && result.ok === false && result.reason) toast([{ kind: "info", text: result.reason }], game);
  return result;
}

function taskXpLabel(game, t) {
  const pv = game.xpPreview(t, Math.max(1, game.state.streak.current));
  if (pv.decay === 0) return `<span class="avail">${availText(game, t)}</span>`;
  const note = pv.decay < 1 ? `<small>repeat ×${pv.decay}</small>` : "";
  return `<span class="xp">+${pv.xp} XP${note}</span>`;
}
function availText(game, t) {
  if (t.category === "structural") return "Done for good";
  const at = game.nextAvailableAt(t);
  if (at === "tomorrow") return "Again tomorrow";
  if (!at) return "Done";
  const mins = Math.max(1, Math.round((at - game.now()) / 60000));
  return mins < 90 ? `Again in ${mins} min` : mins < 60 * 36 ? `Again in ${Math.round(mins / 60)} h` : `Again in ${Math.round(mins / 1440)} days`;
}
function rewardHint(game, t) {
  if (game.needsPartner?.(t.id)) return `<span class="tag with-req" title="Counts when someone you invited, or who invited you, confirms you did it together.">with someone</span>`;
  const note = game.noteRule?.(t.id);
  if (note) return `<span class="tag note-req" title="This one counts when you write it in the app: at least ${note.minWords} words of your own.">write it</span>`;
  if (game.bankRequired?.(t.id)) return `<span class="tag bank-req" title="Only your linked bank can confirm this one. Completing it starts a ${game.claimDays}-day wait for the matching account data; the XP is paid when it shows up.">needs your bank</span>`;
  if (game.bank?.enabled && game.bankVerifiable(t.id) && !t.sigilReward) return `<span class="tag bank-ok" title="Complete it, and when your linked bank shows the matching transaction you get a bonus.">bank can verify</span>`;
  if (!t.sigilReward) return "";
  const s = game.sigil(t.sigilReward);
  const have = game.owned(s.id);
  return `<span class="reward-hint" title="${have ? "Adds sigil XP" : "Earns this sigil the first time"}">${glyph(s, { locked: !have })}${have ? "+sigil XP" : esc(s.name)}</span>`;
}
function completeButton(game, t, label = "Complete") {
  if (game.pendingClaim?.(t.id)) return `<button class="btn sm" data-complete="${t.id}" disabled title="Your bank hasn't shown this yet. It's checked on every sync.">Waiting for your bank</button>`;
  const blocked = game.repeatIndex(t) >= 3;
  if (!blocked && game.noteRule?.(t.id) && label === "Complete") label = "Write note";
  if (!blocked && game.needsPartner?.(t.id) && label === "Complete") label = "Do it together";
  return `<button class="btn ${blocked ? "" : "primary"} sm" data-complete="${t.id}" ${blocked ? "disabled" : ""}>${blocked ? "Done" : label}</button>`;
}
// The writing box for a note-proven task: the note is the proof, so it's checked as you type.
function noteEditor(game, t) {
  const rule = game.noteRule(t.id);
  return `<div class="note-editor" data-note-for="${t.id}">
    <label class="field"><span>${esc(rule.prompt)}</span><textarea rows="4" maxlength="${rule.maxChars}" data-note-text placeholder="Write it in your own words."></textarea></label>
    <div class="note-foot"><span class="muted" data-note-count>0 / ${rule.minWords} words</span><span class="note-actions"><button class="btn sm" type="button" data-note-cancel>Cancel</button><button class="btn primary sm" type="button" data-note-save="${t.id}" disabled>Save note</button></span></div>
  </div>`;
}
function bindComplete(root, game) {
  root.addEventListener("input", e => {
    const box = e.target.closest("[data-note-for]");
    if (!box || !e.target.matches("[data-note-text]")) return;
    const rule = game.noteRule(box.dataset.noteFor);
    const n = (e.target.value.toLowerCase().match(/[a-z][a-z'’-]*|\$?\d[\d,.]*%?/g) || []).length;
    box.querySelector("[data-note-count]").textContent = `${n} / ${rule.minWords} words`;
    box.querySelector("[data-note-save]").disabled = n < rule.minWords;
  });
  root.addEventListener("click", async e => {
    const cancel = e.target.closest("[data-note-cancel]");
    if (cancel) { cancel.closest("[data-note-for]")?.remove(); return; }
    const save = e.target.closest("[data-note-save]");
    if (save) {
      const box = save.closest("[data-note-for]");
      save.disabled = true;
      const r = await act(game, game.completeTask(save.dataset.noteSave, { note: box.querySelector("[data-note-text]").value }));
      if (r?.ok) { box.remove(); document.querySelector(`[data-card="${save.dataset.noteSave}"]`)?.classList.add("flash"); }
      else save.disabled = false;
      return;
    }
    const b = e.target.closest("[data-complete]");
    if (!b) return;
    const t = game.content.taskById[b.dataset.complete];
    if (game.needsPartner?.(t.id)) { openPartnerPicker(game, t, b.closest(".task-card, .row, li") || b.parentElement); return; }
    if (game.noteRule?.(t.id)) {
      const host = b.closest(".task-card, .row, li") || b.parentElement;
      if (!host.querySelector(`[data-note-for="${t.id}"]`)) {
        host.insertAdjacentHTML("beforeend", noteEditor(game, t));
        host.querySelector("[data-note-text]")?.focus();
      }
      return;
    }
    if (t.category === "structural" && !b.dataset.confirmed) {
      b.dataset.confirmed = "1";
      const needsBank = game.bankRequired?.(t.id);
      b.textContent = needsBank ? "Confirm: check with my bank" : "Confirm: I did this";
      const note = needsBank
        ? (game.bank?.enabled
          ? `Your linked bank has to show this before it counts. Link your bank in Profile if you haven't, and set your emergency-fund account there. It's checked on every sync for ${game.claimDays} days.`
          : "This one can only be confirmed by a linked bank, and bank connections aren't set up on this server.")
        : "Structural tasks change your financial system and count once. Confirm only when it's really in place.";
      b.closest(".task-card, .row")?.querySelector(".d")?.insertAdjacentHTML("afterend", `<p class="avail" data-structural-note>${note}</p>`);
      return;
    }
    const r = act(game, game.completeTask(t.id));
    if (r?.ok) document.querySelector(`[data-card="${t.id}"]`)?.classList.add("flash");
  });
}

/* ================================================================ onboarding */
export const onboarding = game => {
  let root, pick = null;
  return {
    mount(r) {
      root = r;
      const C = game.content;
      root.innerHTML = `
        <div class="onboard">
          <div class="eyebrow">MoneyPlugHub 2.0</div>
          <h1>Every habit you build leaves a sigil.</h1>
          <p class="lede">Complete real money tasks to earn XP and keep your streak alive. Each milestone seals a sigil, a small symbolic realm that grows as you do. Choose the financial identity that fits you best. You can change it later.</p>
          <div class="onboard-fields">
            <label class="field">What should we call you?<input type="text" id="ob-name" maxlength="32" placeholder="Your name" autocomplete="nickname" value="${esc(game.account?.displayName || "")}"></label>
            <label class="field">Monthly essential expenses (optional)<input type="number" id="ob-exp" min="0" step="50" placeholder="e.g. 2000"></label>
          </div>
          <p class="muted" style="font-size:13px;margin-top:-14px">${game.remote
            ? "Your own estimate, for your profile. Verified achievements use the expense figure from a linked account instead."
            : "Used only to measure your emergency fund in months. It stays in this browser."}</p>
          <div class="classes" id="ob-classes">
            ${game.classes.map(c => {
              const s = game.sigil(c.starterSigil);
              return `<button class="class-card" data-class="${c.id}" aria-pressed="false" style="${famStyle(s)}">
                ${glyph(s)}
                <b>${esc(c.name)}</b>
                <span class="focus">${esc(c.focus)}</span>
                <span class="tags">${c.affinityTags.slice(0, 3).map(t => `<span class="tag">${esc(t)}</span>`).join("")}</span>
              </button>`;
            }).join("")}
          </div>
          <div class="onboard-go">
            <button class="btn primary" id="ob-go" disabled>Begin your journey</button>
            <span class="muted" id="ob-hint">Pick an identity to start. Its starter sigil is yours right away.</span>
          </div>
          <p class="muted" style="font-size:13.5px">${game.remote
            ? `You're playing verified: the server records your progress and signs a receipt for every achievement. <button class="linkish" data-switch-mode="local">Try the offline demo instead</button> (unverified, nothing is signed).`
            : `This is the offline demo: progress stays in this browser and isn't verified.${game.serverAvailable ? ` <button class="linkish" data-switch-mode="server">Play verified instead</button>` : ""}`}</p>
        </div>`;
      const go = root.querySelector("#ob-go"), hint = root.querySelector("#ob-hint"), name = root.querySelector("#ob-name");
      const refresh = () => {
        go.disabled = !(pick && name.value.trim());
        const c = game.classes.find(x => x.id === pick);
        hint.textContent = !pick ? "Pick an identity to start. Its starter sigil is yours right away." : !name.value.trim() ? "Add your name to begin." : `You'll start with ${game.sigil(c.starterSigil).name}.`;
      };
      root.querySelector("#ob-classes").addEventListener("click", e => {
        const b = e.target.closest("[data-class]"); if (!b) return;
        pick = b.dataset.class;
        root.querySelectorAll("[data-class]").forEach(x => x.setAttribute("aria-pressed", x === b ? "true" : "false"));
        refresh();
      });
      name.addEventListener("input", refresh);
      go.addEventListener("click", () => {
        act(game, game.startJourney({ name: name.value, classId: pick, monthlyExpenses: root.querySelector("#ob-exp").value }));
        location.hash = "#/today";
      });
      name.focus();
    },
    update() {},
  };
};

/* ================================================================ today */
export const today = game => {
  let root;
  return {
    mount(r) {
      root = r;
      root.innerHTML = `<div class="page"><section class="hero" id="hero"></section>
        <div class="today-grid">
          <div class="panel"><div class="panel-head"><h2>Today's board</h2><span class="count" id="board-note"></span></div><div class="task-grid" id="board"></div><div id="done-today"></div></div>
          <div class="side">
            <div class="panel ritual" id="ritual"></div>
            <div class="panel"><div class="panel-head"><h2>Equipped sigils</h2><a href="#/sigils" class="back">Collection</a></div><div class="equipped" id="equipped"></div></div>
            <div class="panel"><h2>Recent</h2><ul class="feed" id="feed"></ul></div>
          </div>
        </div></div>`;
      bindComplete(root, game);
      this.update();
    },
    update() {
      const st = game.state, info = game.levelInfo(), C = game.content;
      const pct = info.xpToNext ? info.xpInto / info.xpToNext : 1;
      const r = 50, circ = 2 * Math.PI * r;
      const hour = new Date(game.now()).getHours();
      const greet = hour < 5 ? "Late night" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
      const streakActive = st.streak.lastDay === game.today();
      root.querySelector("#hero").innerHTML = `
        <div class="ring" aria-label="Level ${info.level}, ${Math.round(pct * 100)}% to next">
          <svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="${r}" fill="none" stroke="var(--sunk)" stroke-width="9"/><circle cx="60" cy="60" r="${r}" fill="none" stroke="var(--accent)" stroke-width="9" stroke-linecap="round" stroke-dasharray="${(circ * pct).toFixed(1)} ${circ.toFixed(1)}" ${pct === 0 ? `opacity="0"` : ""}/></svg>
          <div class="lvl"><span>Level</span><b>${info.level}</b></div>
        </div>
        <div class="hero-mid">
          <h1>${greet}, ${esc(st.profile.name)}.</h1>
          <p class="title">${esc(info.title)} · ${esc(game.classInfo()?.name || "")}</p>
          <div class="bar"><i style="width:${(pct * 100).toFixed(1)}%"></i></div>
          <div class="xpline"><span>${info.xpToNext ? `${fmt(info.xpInto)} / ${fmt(info.xpToNext)} XP to level ${info.level + 1}` : "Max level"}</span><span>${fmt(game.todaysXp())} XP today${st.xp.reserve ? ` · <span title="Bonus XP banked from achievements. Each task pays out up to its own XP again from here.">${fmt(st.xp.reserve)} XP in reserve</span>` : ""}</span></div>
        </div>
        <div class="streak ${streakActive ? "" : "cold"}">
          ${flame}<b>${st.streak.current}</b>
          <span>${st.streak.current === 1 ? "day" : "days"} streak${streakActive ? "" : (st.streak.current ? " · do a task to keep it" : "")}<br>best ${st.streak.longest}</span>
          <div class="shields" title="Streak shields cover a missed day">${"<i></i>".repeat(st.streak.shields)}${'<i class="gold"></i>'.repeat(st.streak.golden)}</div>
        </div>`;

      const { tasks, doneToday } = game.board();
      root.querySelector("#board-note").textContent = `${doneToday.length} done today · refreshes at 4am`;
      root.querySelector("#board").innerHTML = tasks.map(t => `
        <article class="task-card cat-${t.category} ${game.repeatIndex(t) >= 3 ? "done" : ""}" data-card="${t.id}">
          <div class="top"><span class="pill cat-${t.category}">${t.category}</span>${taskXpLabel(game, t)}</div>
          <span class="t">${esc(t.title)}</span>
          <p class="d">${esc(t.description)}</p>${offerLink(game, t)}
          <div class="foot">${rewardHint(game, t) || `<span class="tag">${esc(t.tags[0])}</span>`}${completeButton(game, t)}</div>
        </article>`).join("") || `<p class="empty">You've cleared the board. Browse the <a href="#/tasks">task library</a> for more.</p>`;
      const extra = doneToday.filter(t => !tasks.includes(t));
      root.querySelector("#done-today").innerHTML = extra.length ? `<p class="muted" style="font-size:13.5px">Also done today: ${extra.map(t => esc(t.title)).join(", ")}</p>` : "";

      const rt = game.ritualStatus();
      const share = (a, b) => Math.min(100, Math.round(100 * a / b));
      root.querySelector("#ritual").innerHTML = `
        <div class="panel-head"><h2>Weekly ritual</h2><span class="count">${rt.done ? "done" : rt.daysLeft <= 1 ? "ends tonight" : `${rt.daysLeft} days left`}</span></div>
        ${rt.done
          ? `<p class="ritual-done">Complete for this week. A new ritual starts Monday.</p>`
          : `<p class="muted" style="font-size:13.5px">Complete ${rt.tasksNeeded} tasks across ${rt.categoriesNeeded} categories this week.</p>
             <div class="req"><div class="lbl"><span>Tasks</span><b>${Math.min(rt.tasks, rt.tasksNeeded)} / ${rt.tasksNeeded}</b></div><div class="bar"><i style="width:${share(rt.tasks, rt.tasksNeeded)}%"></i></div></div>
             <div class="req"><div class="lbl"><span>Categories</span><b>${Math.min(rt.categories, rt.categoriesNeeded)} / ${rt.categoriesNeeded}</b></div><div class="bar"><i style="width:${share(rt.categories, rt.categoriesNeeded)}%"></i></div></div>`}
        <p class="muted" style="font-size:12.5px">Reward: ${fmt(rt.reward)} XP and sigil XP for your equipped sigils.${rt.chargeIn === 1 && !rt.done ? " This one also earns a forge charge." : ` A forge charge every 4 rituals (${rt.completed % 4}/4).`}</p>`;

      const eq = Object.values(st.equipped);
      root.querySelector("#equipped").innerHTML = eq.length ? eq.map(id => {
        const s = game.sigil(id), o = st.sigils[id], ev = game.evolution(id);
        const next = ev?.def ? `${fmt(o.sigilXp)} / ${fmt(ev.def.sigilXp)} sigil XP` : `stage ${o.stage}`;
        return `<a href="#/sigils/${id}" style="${famStyle(s)}">${glyph(s, { stage: o.stage })}<span><b>${esc(game.displayName(id))}</b><span class="fam">${s.category} · ${next}</span></span>${ev?.eligible ? '<span class="ready">Evolve</span>' : ""}</a>`;
      }).join("") + `<p class="count">${eq.length} of ${game.slots()} slots used</p>` : `<p class="empty">Equip a sigil from your collection to route XP into it.</p>`;

      const feed = [...st.events].reverse().filter(e => ["task.completed", "achievement.unlocked", "sigil.acquired", "sigil.evolved", "level.up", "savings.updated"].includes(e.type)).slice(0, 8);
      root.querySelector("#feed").innerHTML = feed.length ? feed.map(e => {
        let ico = "•", cls = "", text = "";
        if (e.type === "task.completed") { ico = "✓"; text = esc(C.taskById[e.id]?.title) + (st.completions.some(c => c.taskId === e.id && c.at === e.at && c.bankVerified) ? ' <span class="tag bank-ok">bank-verified</span>' : ""); }
        if (e.type === "achievement.unlocked") { ico = "★"; cls = "ach"; text = `Achievement: ${esc(C.achById[e.id]?.title)}`; }
        if (e.type === "sigil.acquired") { ico = "◎"; cls = "sig"; text = `Sigil earned: <a href="#/sigils/${e.id}">${esc(game.sigil(e.id)?.name)}</a>`; }
        if (e.type === "sigil.evolved") { ico = "◎"; cls = "sig"; text = `${esc(game.sigil(e.id)?.name)} evolved`; }
        if (e.type === "level.up") { ico = "↑"; cls = "sig"; text = `Reached level ${e.level}`; }
        if (e.type === "savings.updated") { ico = "$"; text = `Logged ${money(e.amount)} (${esc(SAVINGS_KINDS[e.kind] || e.kind)})`; }
        return `<li><span class="ico ${cls}">${ico}</span><span>${text}<br><span class="when">${timeAgo(e.at, game.now())}</span></span></li>`;
      }).join("") : `<li class="muted">Your activity will show up here.</li>`;
    },
  };
};

/* ================================================================ tasks */
export const tasks = game => {
  let root; const f = { q: "", cat: "all", tag: "all", sigil: false, limit: 60 };
  return {
    mount(r) {
      root = r;
      const tags = [...new Set(game.content.tasks.flatMap(t => t.tags))].sort();
      root.innerHTML = `<div class="page">
        <div class="page-head"><div><h1>Task library</h1><p>All ${game.content.tasks.length} tasks. XP shown includes your current bonuses; repeating a task inside its period pays less.</p></div></div>
        <div class="toolbar">
          <input type="search" id="tq" placeholder="Search tasks" aria-label="Search tasks">
          <div class="chips" id="tcat"></div>
          <select id="ttag" aria-label="Tag"><option value="all">All tags</option>${tags.map(t => `<option>${esc(t)}</option>`).join("")}</select>
          <label class="chip"><input type="checkbox" id="tsig" style="margin:0"> Earns a sigil</label>
          <span class="count" id="tcount"></span>
        </div>
        <div class="rows" id="trows"></div></div>`;
      root.querySelector("#tq").addEventListener("input", e => { f.q = e.target.value.toLowerCase(); f.limit = 60; this.update(); });
      root.querySelector("#ttag").addEventListener("change", e => { f.tag = e.target.value; f.limit = 60; this.update(); });
      root.querySelector("#tsig").addEventListener("change", e => { f.sigil = e.target.checked; f.limit = 60; this.update(); });
      root.querySelector("#tcat").addEventListener("click", e => { const b = e.target.closest("[data-chip]"); if (b) { f.cat = b.dataset.chip; f.limit = 60; this.update(); } });
      root.addEventListener("click", e => { if (e.target.id === "tmore") { f.limit += 60; this.update(); } });
      bindComplete(root, game);
      this.update();
    },
    update() {
      root.querySelector("#tcat").innerHTML = chipGroup(CATS, f.cat, cap, v => "cat-" + v);
      const list = game.content.tasks.filter(t => (f.cat === "all" || t.category === f.cat) && (f.tag === "all" || t.tags.includes(f.tag)) && (!f.sigil || t.sigilReward) &&
        (!f.q || (t.title + " " + t.description + " " + t.tags.join(" ")).toLowerCase().includes(f.q)));
      root.querySelector("#tcount").textContent = `${list.length} of ${game.content.tasks.length}`;
      root.querySelector("#trows").innerHTML = (list.slice(0, f.limit).map(t => `
        <div class="row cat-${t.category}" data-card="${t.id}">
          <span class="t">${esc(t.title)}</span>
          <div class="act">${taskXpLabel(game, t)}${completeButton(game, t)}</div>
          <span class="d">${esc(t.description)}${offerLink(game, t)}</span>
          <div class="meta"><span class="pill cat-${t.category}">${t.category}</span>${t.tags.map(x => `<span class="tag">${esc(x)}</span>`).join("")}${rewardHint(game, t)}</div>
        </div>`).join("") || `<p class="empty">No tasks match these filters.</p>`) +
        (list.length > f.limit ? `<button class="btn more" id="tmore">Show more</button>` : "");
    },
  };
};

/* ================================================================ sigils */
export const sigils = game => {
  let root; const f = { show: "all", fam: "all" };
  return {
    mount(r) {
      root = r;
      root.innerHTML = `<div class="page">
        <div class="page-head"><div><h1>Sigil collection</h1><p>Each sigil is a sealed realm earned through a real habit. Owned sigils gain XP from matching tasks and can evolve.</p></div><a class="btn primary" href="#/forge">Open the Forge</a></div>
        <div class="panel collection-bar" id="cbar"></div>
        <div class="toolbar"><div class="chips" id="sshow"></div>
          <select id="sfam" aria-label="Family"><option value="all">All families</option>${FAMILIES.map(x => `<option value="${x}">${cap(x)}</option>`).join("")}</select></div>
        <div class="sig-grid" id="sgrid"></div></div>`;
      root.querySelector("#sshow").addEventListener("click", e => { const b = e.target.closest("[data-chip]"); if (b) { f.show = b.dataset.chip; this.update(); } });
      root.querySelector("#sfam").addEventListener("change", e => { f.fam = e.target.value; this.update(); });
      this.update();
    },
    update() {
      const C = game.content, ownedCount = Object.keys(game.state.sigils).length;
      root.querySelector("#cbar").innerHTML = `<div style="display:grid;gap:8px"><b class="num">${ownedCount} of ${C.sigils.length} sigils</b><div class="bar"><i style="width:${(100 * ownedCount / C.sigils.length).toFixed(1)}%"></i></div></div><span class="count">${RARITIES.map(r => `${C.sigils.filter(s => s.rarity === r && game.owned(s.id)).length}/${C.sigils.filter(s => s.rarity === r).length} ${r}`).join(" · ")}</span>`;
      root.querySelector("#sshow").innerHTML = ["all", "owned", "locked", "forged"].map(v => `<button class="chip" aria-pressed="${v === f.show}" data-chip="${v}">${cap(v)}</button>`).join("");
      const forged = Object.values(game.state.forged || {});
      const pool = f.show === "forged" ? forged : [...forged, ...C.sigils];
      const list = pool.filter(s => (f.fam === "all" || s.category === f.fam) && (f.show === "all" || f.show === "forged" || (f.show === "owned") === game.owned(s.id)));
      root.querySelector("#sgrid").innerHTML = list.map(s => {
        const o = game.state.sigils[s.id];
        const eq = game.state.equipped[s.category] === s.id;
        const ev = o && game.evolution(s.id);
        return `<a class="sig-card ${o ? "" : "locked"}" href="#/sigils/${s.id}" style="${o ? famStyle(s) : ""}">
          ${eq ? '<span class="badge">EQUIPPED</span>' : ev?.eligible ? '<span class="badge">EVOLVE</span>' : s.forged ? '<span class="badge">FORGED</span>' : ""}
          ${glyph(s, { stage: o?.stage || 0, locked: !o })}
          <span class="nm">${esc(o ? game.displayName(s.id) : s.name)}</span>
          <span class="pill r-${s.rarity}">${s.rarity}</span>
        </a>`;
      }).join("") || (f.show === "forged" ? `<p class="empty">You haven't forged a sigil yet. <a href="#/forge">Open the Forge</a> to make one around your own goal.</p>` : `<p class="empty">No sigils here yet.</p>`);
    },
  };
};

function curveSvg(c) {
  const W = 320, H = 90, px = 6, py = 8;
  const pts = c.map((v, i) => [px + i * (W - 2 * px) / 7, py + (1 - v) * (H - 2 * py)]);
  const line = pts.map(p => p.map(n => n.toFixed(1)).join(",")).join(" ");
  const area = `M ${pts[0][0]} ${H - py} L ${pts.map(p => p.map(n => n.toFixed(1)).join(" ")).join(" L ")} L ${pts[7][0]} ${H - py} Z`;
  const grid = [0, 0.5, 1].map(g => { const y = py + (1 - g) * (H - 2 * py); return `<line x1="${px}" x2="${W - px}" y1="${y}" y2="${y}" stroke="var(--line)"/>`; }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="Tension curve">${grid}<path d="${area}" fill="var(--fam)" opacity=".14"/><polyline points="${line}" fill="none" stroke="var(--fam)" stroke-width="2" vector-effect="non-scaling-stroke"/><circle cx="${pts[7][0]}" cy="${pts[7][1]}" r="3" fill="var(--fam)"/></svg>`;
}

export const sigilDetail = game => {
  let root, id, lastInvoke = null, lastVerify = null;
  return {
    mount(r, params) {
      root = r; id = params[0];
      if (!game.sigil(id)) { root.innerHTML = `<div class="page"><p class="empty">That sigil doesn't exist. <a href="#/sigils">Back to the collection</a></p></div>`; this.update = () => {}; return; }
      root.innerHTML = `<div class="page" id="sd"></div>`;
      bindComplete(root, game);
      root.addEventListener("click", async e => {
        const b = e.target.closest("[data-do]"); if (!b) return;
        const what = b.dataset.do;
        if (what === "equip") act(game, game.equip(id));
        if (what === "unequip") act(game, game.unequip(id));
        if (what === "evolve") act(game, game.evolve(id));
        if (what === "invoke") { const r = await act(game, game.invoke(id)); if (r?.ok) { lastInvoke = r; this.update(); } }
        if (what === "verify") { b.disabled = true; b.textContent = "Verifying…"; const r = await act(game, game.verify(id)); lastVerify = r?.result; this.update(); }
        if (what === "copy") copyText(b.dataset.text, b);
      });
      this.update();
    },
    update() {
      const C = game.content, s = game.sigil(id), o = game.state.sigils[id], rm = s.realmMetadata, seal = s.cryptographicSeal;
      const ev = o ? game.evolution(id) : null;
      const stage = o?.stage || 0;
      const eq = game.state.equipped[s.category] === id;
      const awards = [
        ...C.tasks.filter(t => t.sigilReward === id).map(t => ({ kind: "Task", text: t.title, href: "#/tasks" })),
        ...C.achievements.filter(a => a.sigilReward === id).map(a => ({ kind: "Achievement", text: a.title, done: game.state.achievements[a.id] })),
      ];
      const tier = game.tierOf[id];
      const verified = lastVerify || game.state.verified[id];
      const cooldownLeft = o?.lastInvokedAt ? Math.ceil((o.lastInvokedAt + 3600e3 - game.now()) / 60000) : 0;
      const mark = v => v === true ? '<span class="y">✓</span>' : v === false ? '<span class="n">✕</span>' : '<span class="q">–</span>';
      root.querySelector("#sd").style.cssText = famStyle(s);
      root.querySelector("#sd").innerHTML = `
        <a class="back" href="#/sigils">← Collection</a>
        <section class="sig-hero">
          ${glyph(s, { stage, locked: !o })}
          <div>
            <div class="eyebrow">${s.category} family${o ? ` · stage ${stage} · ${C.forge.evolution.stages[stage].phase}` : " · not yet earned"}</div>
            <h1>${esc(o ? game.displayName(id) : s.name)}</h1>
            <div class="meta"><span class="pill r-${s.rarity}">${s.rarity}</span>${eq ? '<span class="tag">Equipped</span>' : ""}${o ? `<span class="tag num">${fmt(o.sigilXp)} sigil XP</span><span class="tag num">${o.invocations} invocations</span>` : ""}</div>
          </div>
        </section>
        <div class="sig-detail">
          <div style="display:grid;gap:24px;min-width:0">
            <p style="font-size:16px">${esc(s.description)}</p>
            <p class="lore">${esc(s.lore)}</p>
            ${s.forged ? `<div class="panel forged-intent"><span class="eyebrow">Forged ${new Date(s.forgedAt).toLocaleDateString()} around your intention</span><p class="intent">“${esc(s.intent.statement)}”</p>${s.intent.linkedGoal.targetAmount || s.intent.linkedGoal.targetDate ? `<p class="muted">Goal: ${esc(s.intent.linkedGoal.kind)}${s.intent.linkedGoal.targetAmount ? ` · ${money(s.intent.linkedGoal.targetAmount)}` : ""}${s.intent.linkedGoal.targetDate ? ` · by ${esc(s.intent.linkedGoal.targetDate)}` : ""}</p>` : ""}</div>` : ""}
            ${o ? `
            <div class="panel">
              <div class="panel-head"><h2>Use this sigil</h2></div>
              <div class="actions">
                ${eq ? `<button class="btn" data-do="unequip">Unequip</button>` : `<button class="btn primary" data-do="equip">Equip</button>`}
                <button class="btn" data-do="invoke" ${cooldownLeft > 0 ? "disabled" : ""}>${cooldownLeft > 0 ? `Resting · ${cooldownLeft} min` : "Invoke"}</button>
                <button class="btn" data-do="verify">Verify seal</button>
              </div>
              <p class="muted" style="font-size:13px">Equipped sigils take 50% of the XP from tasks in their family. Invoking is symbolic: it reads the realm and suggests tasks, and never touches your money.</p>
              ${lastInvoke ? `<div class="result"><p class="omen">“${esc(lastInvoke.omen)}”</p><p>${esc(lastInvoke.effect)}</p>
                <div><span class="eyebrow">Suggested</span><ul class="plain" style="margin-top:6px">${lastInvoke.suggestions.map(tid => { const t = C.taskById[tid]; return `<li><span>${esc(t.title)}</span><button class="btn sm" data-complete="${t.id}" style="margin-left:auto">Complete</button></li>`; }).join("")}</ul></div></div>` : ""}
              ${verified ? `<div class="result"><b>${verified.intact ? "Seal intact" : "Seal broken"}</b>
                <div class="checks">${mark(verified.checks.digest)}<span>Payload digest recomputed and matches</span>${mark(verified.checks.lineageIntact)}<span>Lineage hash chain matches</span>${mark(verified.checks.sealChain)}<span>Evolution seal chain consistent</span>${typeof verified.checks.signature === "boolean" ? `${mark(verified.checks.signature)}<span>Ed25519 signature from this server's forge key</span>` : `${mark(null)}<span>Signature: ${esc(verified.checks.signature)} (${s.forged ? "forged in the offline demo, so nothing signed it" : "library content is signed at deploy time"})</span>`}</div>
                <span class="mono muted" style="overflow-wrap:anywhere">${esc(verified.computedDigest)}</span></div>` : ""}
            </div>
            <div class="panel">
              <div class="panel-head"><h2>Evolution</h2><span class="count">stage ${stage} of ${ev.maxStage}</span></div>
              ${ev.next ? `<p>Next: <b>${esc(ev.prefix)} ${esc(s.name)}</b>, the ${esc(ev.phase)} phase. ${esc(C.forge.evolution.stages[ev.next].ornament)} appears on the glyph.</p>
                <div class="reqs">${ev.requirements.map(q => `<div class="req ${q.met ? "met" : ""}"><div class="lbl"><span>${esc(q.label)}</span><b>${fmt(q.current)} / ${fmt(q.required)}</b></div><div class="bar"><i style="width:${Math.min(100, 100 * q.current / q.required).toFixed(1)}%;--fill:var(--fam)"></i></div></div>`).join("")}</div>
                <div class="actions"><button class="btn primary" data-do="evolve" ${ev.eligible ? "" : "disabled"}>Evolve</button></div>` : `<p class="muted">${esc(ev.reason)}</p>`}
            </div>` : `
            <div class="panel"><h2>How to earn it</h2>
              <ul class="plain">${s.unlockExamples.map(u => `<li><span class="src">Example</span><span>${esc(u)}</span></li>`).join("")}${awards.map(a => `<li><span class="src">${a.kind}</span><span>${esc(a.text)}</span></li>`).join("")}</ul>
              ${tier ? `<p class="muted" style="font-size:13px">Opens in the ${esc(tier.tier)} tier (level ${tier.levels[0]}+). You can earn it earlier, but it stays dormant until then.</p>` : ""}
            </div>`}
          </div>
          <aside style="display:grid;gap:24px;min-width:0">
            <div class="panel"><h2>Realm</h2>
              <div class="curve">${curveSvg(rm.fateWeave.tensionCurve)}</div>
              <div class="meters">
                <span>Heart</span><span class="bar"><i style="width:${Math.min(100, rm.heart + 3 * stage)}%"></i></span><span class="v">${Math.min(100, rm.heart + 3 * stage)}</span>
                ${[["Volatility", rm.fateWeave.volatility], ["Noise", rm.dreamforge.noise], ["Surrealism", rm.dreamforge.surrealism], ["Inversion", rm.shadowforge.inversion], ["Contrast", rm.shadowforge.contrast]]
                  .map(([l, v]) => `<span>${l}</span><span class="bar"><i style="width:${(v * 100).toFixed(0)}%"></i></span><span class="v">${v.toFixed(2)}</span>`).join("")}
              </div>
              <div><span class="eyebrow">Regions</span><div class="chainlist" style="margin-top:6px">${rm.cosmicWeb.nodes.map(n => `<span>${esc(n.label)}${n.weight === 1 ? " · hub" : ""}</span>`).join("")}</div></div>
              <div><span class="eyebrow">Phases</span><ul class="plain" style="margin-top:6px">${rm.continuum.transitions.map((t, i) => `<li style="font-size:13px"><span class="src">${i < stage ? "Reached" : "Ahead"}</span><span>${t.from} → ${t.to} <span class="muted">on ${esc(t.trigger)}</span></span></li>`).join("")}</ul></div>
            </div>
            <div class="panel"><h2>Identity &amp; seal</h2>
              <dl class="kv">
                <dt>Soul</dt><dd class="mono">${esc(rm.soul)}</dd>
                <dt>Referral</dt><dd><span class="mono">${esc(s.referralCode)}</span> <button class="btn sm" data-do="copy" data-text="${esc(s.referralCode)}">Copy</button></dd>
                <dt>Lineage</dt><dd><div class="chainlist">${s.lineage.map(l => `<span>${esc(l.replace("{{bearerUserId}}", game.state.profile?.name || "you"))}</span>`).join("")}</div></dd>
                <dt>Digest</dt><dd class="mono">${esc(seal.payloadDigest.slice(0, 23))}…</dd>
                <dt>Version</dt><dd>v${o?.version || 1}${o && o.version > 1 ? " (re-sealed on evolution)" : ""}</dd>
              </dl>
            </div>
          </aside>
        </div>`;
    },
  };
};

/* ================================================================ achievements */
function receiptLine(game, a, check) {
  if (!game.state.achievements[a.id]) return "";
  const rc = game.state.receipts?.[a.id];
  if (!game.remote || !rc) return `<span class="tag" title="Earned in the offline demo">unverified</span>`;
  const trace = `<button class="btn sm" data-story="${a.id}" aria-expanded="${Boolean(stories[a.id])}">${stories[a.id] ? "Hide" : "Where it came from"}</button>`;
  if (!check) return `<button class="btn sm" data-receipt="${a.id}" title="Receipt ${esc(rc.payload.receiptId)}">Check receipt</button>${trace}`;
  const bind = Object.entries(rc.payload.bindings).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ");
  return `<span class="receipt ${check.valid ? "ok" : "bad"}">${check.valid ? `✓ Signed receipt valid${check.productionValid ? "" : " (development)"}` : `✕ ${esc((check.failures || []).join(" "))}`}</span>${trace}
    ${check.valid ? `<span class="muted mono" style="font-size:11.5px;overflow-wrap:anywhere">${esc(rc.payload.receiptId)} · ${esc(bind)}</span>` : ""}`;
}

// ---------- a receipt's story: who issued it, why, what caused it, who approved it, what it became
const EVIDENCE_KINDS = { "savings-deposit": "a savings deposit", income: "income", "debt-cleared": "a debt paid off", "debt-balance": "a debt balance", "subscription-cancelled": "a cancelled subscription", automation: "an automatic transfer", "monthly-expenses": "monthly expenses", "emergency-balance": "an emergency fund balance" };
function storyActor(actor, s) {
  const [kind, id = ""] = String(actor || "").split(/:(.*)/s);
  if (kind === "player") return actor === s.who.issuedTo ? "You" : "A player";
  if (kind === "bank") return id === "plaid" ? "Your bank (Plaid)" : id === "dev-simulated" ? "The simulated bank" : "Your bank";
  if (kind === "server") return "This server";
  if (kind === "partner") return "Your partner";
  return actor || "Unknown";
}
function storyEvent(game, e) {
  const C = game.content, task = `“${esc(C.taskById[e.id]?.title || e.id)}”`;
  switch (e.type) {
    case "task.completed": return `completed ${task}`;
    case "task.claimed": return `said ${task} was done`;
    case "task.bank-verified": case "task.partner-confirmed": return `confirmed ${task}`;
    case "evidence.recorded": return `reported ${esc(EVIDENCE_KINDS[e.kind] || e.kind)}`;
    case "profile.created": return "created the profile";
    case "savings.updated": return `logged ${money(e.amount)} (${esc(SAVINGS_KINDS[e.kind] || e.kind)})`;
    case "achievement.unlocked": return `unlocked “${esc(C.achById[e.id]?.title || e.id)}”`;
    case "receipt.issued": return "signed the receipt";
    case "sigil.acquired": return `earned the sigil <a href="#/sigils/${esc(e.id)}">${esc(game.sigil(e.id)?.name || e.id)}</a>`;
    case "sigil.forged": return `forged the sigil ${esc(game.sigil(e.id)?.name || e.id)}`;
    case "sigil.evolved": return `evolved the sigil ${esc(game.sigil(e.id)?.name || e.id)}`;
    case "sigil.invoked": return `invoked the sigil ${esc(game.sigil(e.id)?.name || e.id)}`;
    case "sigil.verified": return `verified the sigil ${esc(game.sigil(e.id)?.name || e.id)}`;
    case "level.up": return `reached level ${e.level}`;
    case "streak.extended": return `reached a ${e.length}-day streak`;
    case "ritual.completed": return "completed the weekly ritual";
    default: return esc(e.type);
  }
}
function storyPanel(game, s) {
  if (!s) return "";
  if (s.loading) return `<div class="story"><p class="muted">Reading your event log…</p></div>`;
  if (s.error) return `<div class="story"><p class="receipt bad">${esc(s.error)}</p></div>`;
  const lines = (list, empty) => list.length
    ? `<ul>${list.map(e => `<li><b>${storyActor(e.actor, s)}</b> ${storyEvent(game, e)} <span class="when">${timeAgo(e.at, game.now())}</span></li>`).join("")}</ul>`
    : `<span class="muted">${empty}</span>`;
  const read = Object.entries(s.why.read || {}).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ");
  const old = "This was earned before the log kept causes, so only who and why are known.";
  return `<div class="story">
    <dl>
      <dt>Issued by</dt><dd><span><b>${storyActor(s.who.issuedBy, s)}</b> signed it for you on ${new Date(s.who.at).toLocaleDateString()}</span><span class="muted mono">${esc(s.who.issuedBy.split(":")[1] || "")}</span></dd>
      <dt>Why</dt><dd><code class="cond">${esc(s.why.condition)}</code>${read ? `<span class="muted mono">${esc(read)}</span>` : ""}</dd>
      <dt>Caused by</dt><dd>${lines(s.causedBy, s.recorded ? "Nothing earlier led to it." : old)}</dd>
      <dt>Approved by</dt><dd>${lines(s.approvedBy, s.recorded ? "Nobody yet." : old)}</dd>
      <dt>It became</dt><dd>${lines(s.became, s.recorded ? "Nothing has followed from it yet." : old)}</dd>
    </dl>
    <p class="receipt ${s.chain.intact ? "ok" : "bad"}">${s.chain.intact ? `✓ Read from an intact event log (${fmt(s.chain.length)} events)` : "✕ Your event log has been changed since these events were recorded."}</p>
  </div>`;
}

const checks = {}, stories = {};
export const achievements = game => {
  let root; const f = { show: "all", type: "all", limit: 60 };
  return {
    mount(r) {
      root = r;
      root.innerHTML = `<div class="page">
        <div class="page-head"><div><h1>Achievements</h1><p id="asum"></p></div></div>
        <div class="toolbar"><div class="chips" id="ashow"></div><div class="chips" id="atype"></div><span class="count" id="acount"></span></div>
        <div class="rows" id="arows"></div></div>`;
      root.querySelector("#ashow").addEventListener("click", e => { const b = e.target.closest("[data-chip]"); if (b) { f.show = b.dataset.chip; f.limit = 60; this.update(); } });
      root.querySelector("#atype").addEventListener("click", e => { const b = e.target.closest("[data-chip]"); if (b) { f.type = b.dataset.chip; f.limit = 60; this.update(); } });
      root.addEventListener("click", async e => {
        if (e.target.id === "amore") { f.limit += 60; this.update(); return; }
        const t = e.target.closest("[data-story]");
        if (t) {
          const id = t.dataset.story;
          if (stories[id]) { delete stories[id]; this.update(); return; }
          stories[id] = { loading: true }; this.update();
          const told = await game.receiptStory(id);
          if (stories[id]) { stories[id] = told; this.update(); }
          return;
        }
        const b = e.target.closest("[data-receipt]"); if (!b) return;
        b.disabled = true; b.textContent = "Checking…";
        checks[b.dataset.receipt] = await game.verifyReceipt(b.dataset.receipt);
        this.update();
      });
      this.update();
    },
    update() {
      const C = game.content, un = game.state.achievements;
      const total = C.achievements.length, got = Object.keys(un).length;
      root.querySelector("#asum").textContent = game.remote
        ? `${got} of ${total} unlocked. The server grants every achievement and signs a receipt for it. "Verified data" achievements need a linked account; amounts you type in don't count.`
        : `${got} of ${total} unlocked in the offline demo. These aren't verified and come with no receipts.`;
      root.querySelector("#ashow").innerHTML = ["all", "unlocked", "locked"].map(v => `<button class="chip" aria-pressed="${v === f.show}" data-chip="${v}">${cap(v)}</button>`).join("");
      root.querySelector("#atype").innerHTML = chipGroup(ACH_TYPES, f.type, v => v === "xp" ? "XP" : cap(v));
      const list = C.achievements.filter(a => (f.type === "all" || a.type === f.type) && (f.show === "all" || (f.show === "unlocked") === Boolean(un[a.id])))
        .sort((a, b) => (un[b.id] || 0) - (un[a.id] || 0));
      root.querySelector("#acount").textContent = `${list.length} shown`;
      root.querySelector("#arows").innerHTML = (list.slice(0, f.limit).map(a => {
        const done = un[a.id], s = a.sigilReward && game.sigil(a.sigilReward);
        return `<div class="row r-${a.rarity} ${done ? "" : "locked"}">
          <span class="t">${done ? "★ " : ""}${esc(a.title)}</span>
          <div class="act"><span class="xp">${a.xpReward ? `+${fmt(a.xpReward)} XP` : ""}</span>${done ? `<span class="avail">${new Date(done).toLocaleDateString()}</span>` : ""}</div>
          <span class="d">${esc(a.description)}</span>
          <div class="meta"><span class="pill r-${a.rarity}">${a.rarity}</span><span class="tag">${a.type}</span>${a.evidence === "verified" ? `<span class="tag evidence" title="Needs data from a linked account. Self-reported amounts don't count.">verified data</span>` : ""}${s ? `<a class="reward-hint" href="#/sigils/${s.id}" style="${famStyle(s)}">${glyph(s, { locked: !game.owned(s.id) })}${esc(s.name)}</a>` : ""}${receiptLine(game, a, checks[a.id])}</div>
          ${done ? "" : `<code class="cond" style="grid-column:1/-1">${esc(a.unlockCondition)}</code>`}
          ${storyPanel(game, stories[a.id])}
        </div>`;
      }).join("") || `<p class="empty">Nothing here yet.</p>`) + (list.length > f.limit ? `<button class="btn more" id="amore">Show more</button>` : "");
    },
  };
};

/* ================================================================ profile */
export const profile = game => {
  let root, confirmReset = false, saveText = "", importError = "";
  return {
    mount(r) {
      root = r;
      root.innerHTML = `<div class="page" id="pf"></div>${game.remote && game.bank?.enabled ? `<div class="page" id="bank-host" style="margin-top:24px"></div>` : ""}${game.remote ? `<div class="page" id="ref-host" style="margin-top:24px"></div><div class="page" id="acct-host" style="margin-top:24px"></div>` : ""}`;
      if (game.remote && game.bank?.enabled) bankPanel(game).mount(root.querySelector("#bank-host"));
      if (game.remote) referralPanel(game).mount(root.querySelector("#ref-host"));
      if (game.remote) accountPanel(game).mount(root.querySelector("#acct-host"));
      root.addEventListener("submit", async e => {
        e.preventDefault();
        const form = e.target;
        if (form.id === "savings-form") {
          const fd = new FormData(form);
          const res = await act(game, game.logSavings({ amount: fd.get("amount"), kind: fd.get("kind"), note: fd.get("note") }));
          if (res?.ok) form.reset();
        }
        if (form.id === "settings-form") {
          const fd = new FormData(form);
          const res = await game.updateProfile({ name: String(fd.get("name") || "").trim() || game.state.profile.name, classId: fd.get("classId"), monthlyExpenses: Number(fd.get("monthlyExpenses")) || 0 });
          toast([{ kind: "info", text: res?.ok === false ? res.reason : "Profile saved." }], game);
        }
        if (form.id === "sync-form") {
          const fd = new FormData(form);
          const kind = fd.get("kind"), amount = Number(fd.get("amount")) || 0;
          const record = kind === "emergency" ? { kind: "savings-deposit", account: "emergency", amount }
            : kind === "general" ? { kind: "savings-deposit", amount }
            : kind.startsWith("automation:") ? { kind: "automation", what: kind.split(":")[1] }
            : { kind, amount };
          const res = await act(game, game.simulateBankSync([record]));
          if (res?.ok) form.reset();
        }
      });
      root.addEventListener("click", async e => {
        const b = e.target.closest("[data-do]"); if (!b) return;
        const what = b.dataset.do;
        if (what === "advance") { const r = await game.advanceDay(); toast([{ kind: "info", text: r?.ok === false ? r.reason : "Skipped ahead one day." }], game); }
        if (what === "export") { saveText = game.exportSave(); this.update(); copyText(saveText); }
        if (what === "import") {
          try { game.importSave(root.querySelector("#save-text").value); importError = ""; toast([{ kind: "info", text: "Save loaded." }], game); }
          catch (err) { importError = err.message || "That save couldn't be read."; this.update(); }
        }
        if (what === "reset") { confirmReset = true; this.update(); }
        if (what === "reset-no") { confirmReset = false; this.update(); }
        if (what === "reset-yes") { confirmReset = false; await game.reset(); location.hash = "#/today"; }
      });
      this.update();
    },
    update() {
      const st = game.state, C = game.content, info = game.levelInfo(), path = game.identityPath();
      const remote = Boolean(game.remote);
      const sum = k => st.savings.filter(x => !k || x.kind === k).reduce((a, x) => a + x.amount, 0);
      const evSum = (kind, f = () => true) => (st.evidence || []).filter(e => e.kind === kind && f(e)).reduce((a, e) => a + (e.amount || 0), 0);
      const expenses = [...(st.evidence || [])].filter(e => e.kind === "monthly-expenses").sort((a, b) => b.at - a.at)[0]?.amount;
      const months = remote
        ? (expenses ? evSum("savings-deposit", e => e.account === "emergency") / expenses : null)
        : (st.profile.monthlyExpenses ? sum("emergency") / st.profile.monthlyExpenses : null);
      const savedTotal = remote ? evSum("savings-deposit") : sum();
      const pathSigil = path && game.sigil(path.capstone);
      root.querySelector("#pf").innerHTML = `
        <div class="page-head"><div><h1>${esc(st.profile.name)}</h1><p>${esc(info.title)} · ${esc(game.classInfo()?.name)} · journey started ${new Date(st.createdAt).toLocaleDateString()}</p></div></div>
        <div class="panel"><div class="stats">
          <div class="stat"><b>${info.level}</b><span>level</span></div>
          <div class="stat"><b>${fmt(st.xp.lifetime)}</b><span>lifetime XP</span></div>
          <div class="stat"><b>${fmt(st.xp.reserve || 0)}</b><span>XP in reserve</span></div>
          <div class="stat"><b>${st.completions.length}</b><span>tasks completed</span></div>
          <div class="stat"><b>${st.streak.longest}</b><span>longest streak</span></div>
          <div class="stat"><b>${money(savedTotal)}</b><span>${remote ? "verified savings" : "savings logged"}</span></div>
          <div class="stat"><b>${months === null ? "–" : months.toFixed(1)}</b><span>months of emergency fund${remote ? " (verified)" : ""}</span></div>
        </div></div>
        <div class="profile-grid">
          <div class="panel"><h2>Identity path</h2>
            ${path ? `<div class="path-card" style="${famStyle(pathSigil)}">${glyph(pathSigil, { locked: !game.owned(pathSigil.id) })}<div><span class="eyebrow">${esc(path.family)} · ${esc(path.crest)} crest</span><b>${esc(path.rankName)}</b><span class="muted" style="font-size:13px">${path.nextAt ? `${fmt(path.xp)} / ${fmt(path.nextAt)} family sigil XP to ${esc(path.ranks[path.rank + 1])}` : "Highest rank reached"}</span></div></div>
            <p class="muted" style="font-size:13px">Your path is the sigil family you've poured the most XP into. Its capstone is ${esc(pathSigil.name)}.</p>` : `<p class="muted">Earn and equip sigils to set your path.</p>`}
          </div>
          <div class="panel"><h2>Mastery</h2><div class="mastery">${CATS.map(c => {
            const m = game.mastery(c), base = m.next ? m.count / m.next : 1;
            return `<div class="m cat-${c}"><div class="lbl"><span>${c} · ${m.name}</span><span class="num muted">${m.count}${m.next ? ` / ${m.next}` : ""}</span></div><div class="bar"><i style="width:${(Math.min(1, base) * 100).toFixed(1)}%"></i></div></div>`;
          }).join("")}</div></div>
          <div class="panel"><h2>Your notes</h2>
            <p class="muted" style="font-size:13.5px">What you wrote for note tasks. Only you can see these.</p>
            <ul class="ledger notes">${[...(st.notes || [])].reverse().slice(0, 20).map(n => `<li><details><summary><span>${esc(C.taskById[n.taskId]?.title || "Note")}</span><span class="muted" style="font-size:12px">${new Date(n.at).toLocaleDateString()}</span></summary><p class="note-text">${esc(n.text)}</p></details></li>`).join("") || `<li class="muted">No notes yet. Tasks tagged "write it" count when you write them here.</li>`}</ul>
          </div>
          <div class="panel"><h2>${remote ? "Savings notes" : "Log savings"}</h2>
            <p class="muted" style="font-size:13.5px">${remote
              ? "Keep your own record of what you set aside. These entries are self-reported, so they don't unlock savings achievements. Those need verified data from a linked account."
              : "Savings milestones unlock achievements and sigils in the demo. Nothing here is verified."}</p>
            <form class="savings-form" id="savings-form">
              <label class="field">Amount ($)<input type="number" name="amount" min="0.01" step="0.01" required id="sv-amount"></label>
              <label class="field">Type<select name="kind" id="sv-kind">${Object.entries(SAVINGS_KINDS).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select></label>
              <label class="field">Note<input type="text" name="note" maxlength="120" placeholder="Optional" id="sv-note"></label>
              <button class="btn primary" type="submit">Log it</button>
            </form>
            <ul class="ledger">${[...st.savings].reverse().map(x => `<li><span>${esc(SAVINGS_KINDS[x.kind] || x.kind)}${x.note ? ` · <span class="muted">${esc(x.note)}</span>` : ""}<br><span class="muted" style="font-size:12px">${new Date(x.at).toLocaleDateString()}</span></span><span class="amt">${money(x.amount)}</span></li>`).join("") || `<li class="muted">Nothing logged yet.</li>`}</ul>
          </div>
          <div class="panel"><h2>Settings</h2>
            <form id="settings-form" style="display:grid;gap:12px">
              <label class="field">Name<input type="text" name="name" maxlength="32" value="${esc(st.profile.name)}" id="set-name"></label>
              <label class="field">Identity class<select name="classId" id="set-class">${game.classes.map(c => `<option value="${c.id}" ${c.id === st.profile.classId ? "selected" : ""}>${esc(c.name)} · ${esc(c.focus)}</option>`).join("")}</select></label>
              <label class="field">Monthly essential expenses ($)<input type="number" name="monthlyExpenses" min="0" step="50" value="${st.profile.monthlyExpenses || ""}" id="set-exp"></label>
              <div><button class="btn primary" type="submit">Save profile</button></div>
            </form>
          </div>
          ${remote ? `
          <div class="panel"><h2>Your data</h2>
            <p class="muted" style="font-size:13.5px">Your progress is stored on the server, which is the only place achievements are granted. This browser holds a sign-in token for account <span class="mono">${esc(game.userRef)}</span>.</p>
            <div class="actions"><button class="btn" data-do="export">Copy a read-only export</button><button class="btn" data-switch-mode="local">Open the offline demo</button></div>
            ${saveText ? `<textarea class="save" id="save-text" readonly aria-label="Export">${esc(saveText)}</textarea>` : ""}
            ${confirmReset ? `<div class="confirm"><span>Erase your progress on the server? Every receipt you've earned will be revoked.</span><button class="btn danger sm" data-do="reset-yes">Erase and revoke</button><button class="btn sm" data-do="reset-no">Keep it</button></div>` : `<div><button class="btn danger" data-do="reset">Start over</button></div>`}
          </div>` : `
          <div class="panel"><h2>Your data</h2>
            <p class="muted" style="font-size:13.5px">Offline demo: progress is saved in this browser only. Copy your save to back it up or move it to another browser.</p>
            <div class="actions"><button class="btn" data-do="export">Copy save</button><button class="btn" data-do="import">Load save from box</button>${game.serverAvailable ? `<button class="btn" data-switch-mode="server">Switch to verified play</button>` : ""}</div>
            <textarea class="save" id="save-text" placeholder="Paste a save here to load it" aria-label="Save data">${esc(saveText)}</textarea>
            ${importError ? `<p class="err">${esc(importError)}</p>` : ""}
            ${confirmReset ? `<div class="confirm"><span>Erase all progress in this browser? This can't be undone.</span><button class="btn danger sm" data-do="reset-yes">Erase everything</button><button class="btn sm" data-do="reset-no">Keep it</button></div>` : `<div><button class="btn danger" data-do="reset">Start over</button></div>`}
          </div>`}
          ${remote && game.devTools ? `
          <div class="panel"><h2>Simulate a bank sync</h2>
            <p class="muted" style="font-size:13.5px">Development server only. Stands in for a linked-account provider sending verified data. In production this data arrives only from the provider, through <span class="mono">/api/provider/evidence</span>.</p>
            <form class="savings-form" id="sync-form">
              <label class="field">Data<select name="kind" id="sync-kind">
                <option value="monthly-expenses">Monthly essential expenses</option>
                <option value="emergency">Emergency fund deposit</option>
                <option value="general">Savings deposit</option>
                <option value="income">Side income received</option>
                <option value="subscription-cancelled">Subscription cancelled (yearly $)</option>
                <option value="debt-cleared">Debt account paid off</option>
                <option value="debt-balance">Consumer debt balance</option>
                <option value="automation:savings">Automatic savings transfer found</option>
                <option value="automation:bills">Bills on autopay found</option>
                <option value="automation:debt">Automatic debt payment found</option>
              </select></label>
              <label class="field">Amount ($)<input type="number" name="amount" min="0" step="0.01" id="sync-amount"></label>
              <button class="btn primary" type="submit">Send verified data</button>
            </form>
          </div>` : ""}
          ${!remote || game.devTools ? `
          <div class="panel"><h2>Demo tools</h2>
            <p class="muted" style="font-size:13.5px">Skip the clock forward a day to try streaks, shields and the daily board refresh without waiting.${remote ? " Development server only." : ""}</p>
            <div><button class="btn" data-do="advance">Skip to tomorrow</button></div>
            ${st.clockOffsetMs ? `<p class="muted" style="font-size:13px">The game clock is ${Math.round(st.clockOffsetMs / 86400e3)} day(s) ahead of real time.</p>` : ""}
          </div>` : ""}
        </div>`;
    },
  };
};
