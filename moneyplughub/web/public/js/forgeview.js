// Sigil Forge screen: design a sigil around your own goal, see it live, forge it with a charge.
// The preview runs the same rules as the server (forge.js); only the server's result counts.
import { glyph } from "./glyph.js";
import { esc, cap, money, toast } from "./ui.js";
import { USER_FAMILIES, BASE_SHAPES, SYMMETRIES, TENSION_SHAPES, GOAL_KINDS, tensionCurve } from "./forge.js";

const SHAPE_ICONS = { circle: "◯", triangle: "△", square: "◇", hexagon: "⬡", star: "☆", crescent: "☾", spiral: "◎", shield: "⛉", keyhole: "⚿" };
const SLIDERS = [
  ["volatility", "Volatility", "How strongly the realm reacts to good and bad days"],
  ["noise", "Noise", "Texture and grain"],
  ["surrealism", "Surrealism", "How far the realm departs from the real world"],
  ["inversion", "Inversion", "How much of the realm is a mirrored shadow-world"],
  ["contrast", "Contrast", "Light against dark; also the glyph's line weight"],
];
const GOAL_LABELS = { savings: "Save money", debt: "Pay down debt", habit: "Build a habit", income: "Grow income", "spending-cap": "Spend less on something", learning: "Learn about money" };

function defaults(game, family) {
  const fam = game.content.forge.families[family];
  return {
    name: "", family,
    intent: { statement: "", linkedGoal: { kind: "savings", targetAmount: "", targetDate: "" } },
    glyph: { baseShape: "circle", primaryMotif: fam.motifs[0], secondaryMotifs: [], strokes: 9, symmetry: "mirror", palette: fam.palette.slice(0, 2) },
    realmTuning: { heart: Math.round((fam.heartBand[0] + fam.heartBand[1]) / 2), tensionShape: "rising", volatility: 0.2, noise: 0.2, surrealism: 0.3, inversion: 0.1, contrast: 0.55 },
    lore: "", visibility: "private",
  };
}

function miniCurve(shape) {
  const pts = tensionCurve(shape).map((v, i) => `${(2 + i * 36 / 7).toFixed(1)},${(2 + (1 - v) * 16).toFixed(1)}`).join(" ");
  return `<svg viewBox="0 0 40 20" class="mini-curve" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
}

export const forge = game => {
  let root, draft, busy = false;
  const C = game.content;
  const famOf = () => C.forge.families[draft.family];
  const motifsFor = () => [...famOf().motifs, ...C.forge.globalMotifs];

  // Validation uses the real draft; the glyph preview fills placeholders so there's always something to see.
  function previewNow() {
    const real = game.previewForge(draft);
    const visual = game.previewForge({ ...draft, name: draft.name.trim().length >= 3 && /^[A-Za-z]/.test(draft.name.trim()) ? draft.name : "Unnamed Sigil",
      intent: { ...draft.intent, statement: draft.intent.statement.trim().length >= 10 ? draft.intent.statement : "A goal you will write here." } });
    return { real, sigil: visual.sigil };
  }

  function formHtml() {
    const fam = famOf(), t = draft.realmTuning, g = draft.glyph, goal = draft.intent.linkedGoal;
    return `
      <section class="panel"><h2>1 · Name and purpose</h2>
        <label class="field">Sigil name<input type="text" id="f-name" maxlength="32" value="${esc(draft.name)}" placeholder="e.g. Tide of Quiet Coins" autocomplete="off"></label>
        <label class="field">Family<select id="f-family">${USER_FAMILIES.map(x => `<option value="${x}" ${x === draft.family ? "selected" : ""}>${cap(x)} · ${esc(C.forge.families[x].element)}</option>`).join("")}</select></label>
        <label class="field">Your intention (what this sigil stands for)<textarea id="f-intent" maxlength="140" rows="2" placeholder="e.g. Move $50 to savings every payday.">${esc(draft.intent.statement)}</textarea></label>
        <div class="forge-row">
          <label class="field">Goal<select id="f-goal">${GOAL_KINDS.map(k => `<option value="${k}" ${k === goal.kind ? "selected" : ""}>${GOAL_LABELS[k]}</option>`).join("")}</select></label>
          <label class="field">Target amount ($)<input type="number" id="f-amount" min="0" step="1" value="${esc(goal.targetAmount)}" placeholder="optional"></label>
          <label class="field">Target date<input type="date" id="f-date" value="${esc(goal.targetDate)}"></label>
        </div>
      </section>
      <section class="panel"><h2>2 · Glyph</h2>
        <span class="eyebrow">Base shape</span>
        <div class="chips" id="f-shape">${BASE_SHAPES.map(sh => `<button type="button" class="chip" aria-pressed="${sh === g.baseShape}" data-shape="${sh}"><span aria-hidden="true">${SHAPE_ICONS[sh]}</span> ${cap(sh)}</button>`).join("")}</div>
        <label class="field">Primary motif<select id="f-motif">${motifsFor().map(m => `<option value="${m}" ${m === g.primaryMotif ? "selected" : ""}>${m}${fam.motifs.includes(m) ? "" : " (shared)"}</option>`).join("")}</select></label>
        <span class="eyebrow">Secondary motifs (up to 3)</span>
        <div class="chips" id="f-secondary">${motifsFor().filter(m => m !== g.primaryMotif).map(m => `<button type="button" class="chip" aria-pressed="${g.secondaryMotifs.includes(m)}" data-motif="${m}">${m}</button>`).join("")}</div>
        <div class="forge-row">
          <label class="field">Strokes: <b id="f-strokes-v">${g.strokes}</b><input type="range" id="f-strokes" min="3" max="24" value="${g.strokes}"></label>
          <label class="field">Symmetry<select id="f-sym">${SYMMETRIES.map(x => `<option value="${x}" ${x === g.symmetry ? "selected" : ""}>${x}</option>`).join("")}</select></label>
        </div>
        <span class="eyebrow">Colors</span>
        <div class="forge-colors">${[0, 1, 2].map(i => `<label class="color"><input type="color" id="f-color-${i}" value="${g.palette[i] || fam.palette[i] || "#888888"}"><input type="checkbox" id="f-color-on-${i}" ${g.palette[i] ? "checked" : ""} ${i === 0 ? "disabled checked" : ""} aria-label="Use color ${i + 1}"></label>`).join("")}
          <button type="button" class="btn sm" id="f-family-colors">Use ${cap(draft.family)} colors</button></div>
      </section>
      <section class="panel"><h2>3 · Realm</h2>
        <label class="field">Heart: <b id="f-heart-v">${t.heart}</b> <span class="muted">(${draft.family} range ${fam.heartBand[0]}–${fam.heartBand[1]})</span><input type="range" id="f-heart" min="0" max="100" value="${t.heart}"></label>
        <span class="eyebrow">Arc of tension</span>
        <div class="chips" id="f-tension">${TENSION_SHAPES.map(x => `<button type="button" class="chip" aria-pressed="${x === t.tensionShape}" data-tension="${x}">${miniCurve(x)} ${cap(x)}</button>`).join("")}</div>
        <div class="forge-sliders">${SLIDERS.map(([k, label, hint]) => `<label class="field" title="${esc(hint)}">${label}: <b id="f-${k}-v">${t[k].toFixed(2)}</b><input type="range" id="f-${k}" min="0" max="1" step="0.01" value="${t[k]}"></label>`).join("")}</div>
      </section>
      <section class="panel"><h2>4 · Lore</h2>
        <label class="field">The story of this sigil (optional, 120+ characters adds to its score)<textarea id="f-lore" maxlength="600" rows="4" placeholder="Every due date is a tide...">${esc(draft.lore)}</textarea><span class="count" id="f-lore-n">${draft.lore.length}/600</span></label>
        <label class="field">Who can see it<select id="f-vis">${[["private", "Only me"], ["lineage", "Me and people I invite"], ["public", "Anyone"]].map(([v, l]) => `<option value="${v}" ${v === draft.visibility ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      </section>`;
  }

  function previewHtml() {
    const st = game.forgeStatus();
    const { real, sigil } = previewNow();
    const canForge = st.unlocked && st.available > 0 && st.count < st.max && !real.errors.length && !busy;
    const why = !st.unlocked ? `The Forge opens at level ${st.minLevel}. You're level ${game.level()}.`
      : !st.available ? "No forge charges left. You earn one every 5 levels."
      : st.count >= st.max ? `You can keep up to ${st.max} forged sigils.`
      : real.errors.length ? "Fix the items above to forge." : "";
    return `
      <div class="forge-glyph" style="--fam:${esc(draft.glyph.palette[0] || "var(--accent)")}">${sigil ? glyph(sigil) : ""}</div>
      <h2>${esc(draft.name.trim() || "Unnamed Sigil")}</h2>
      <div class="meta-row">${real.rarity ? `<span class="pill r-${real.rarity}">${real.rarity}</span>` : ""}<span class="tag">${draft.family}</span><span class="tag">score ${real.score}</span></div>
      ${sigil ? `<p class="mono muted soul">${esc(sigil.realmMetadata.soul.replace("unnamed-sigil", "…"))}</p>` : ""}
      ${real.errors.length ? `<ul class="issues err">${real.errors.map(e => `<li>${esc(e)}</li>`).join("")}</ul>` : ""}
      ${real.warnings.length ? `<ul class="issues warn">${real.warnings.map(w => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}
      <p class="muted small">Rarity comes from the score and your level: score 60+ at level 10+ makes it uncommon, and score 75+ at level 30+ with a target amount makes it rare.</p>
      <div class="charges"><b>${st.available}</b> forge charge${st.available === 1 ? "" : "s"} · ${st.count}/${st.max} forged</div>
      <button class="btn primary forge-go" id="f-go" ${canForge ? "" : "disabled"}>${busy ? "Forging…" : "Forge this sigil"}</button>
      ${why ? `<p class="muted small">${esc(why)}</p>` : `<p class="muted small">${game.remote ? "The server checks it again, seals it with its signing key, and spends one charge." : "Offline demo: the sigil is saved in this browser and isn't signed."}</p>`}`;
  }

  function refreshPreview() { root.querySelector("#f-preview").innerHTML = previewHtml(); }
  function rebuildForm() { root.querySelector("#f-form").innerHTML = formHtml(); refreshPreview(); }

  return {
    mount(r) {
      root = r;
      draft = defaults(game, game.classInfo()?.path && USER_FAMILIES.includes(game.classInfo().path) ? game.classInfo().path : "flow");
      const mine = Object.values(game.state.forged || {});
      root.innerHTML = `<div class="page">
        <div class="page-head"><div><h1>Sigil Forge</h1><p>Make a sigil around a goal of your own. Its realm, soul and rarity come from what you choose here, and in verified play the server seals it so anyone can check it's real.</p></div></div>
        <div class="forge-layout">
          <form id="f-form" class="forge-form" novalidate></form>
          <aside class="panel forge-preview" id="f-preview" aria-live="polite"></aside>
        </div>
        ${mine.length ? `<div class="panel"><h2>Your forged sigils</h2><div class="sig-grid">${mine.map(s => `<a class="sig-card" href="#/sigils/${s.id}">${glyph(s, { stage: game.state.sigils[s.id]?.stage || 0 })}<span class="nm">${esc(game.displayName(s.id))}</span><span class="pill r-${s.rarity}">${s.rarity}</span></a>`).join("")}</div></div>` : ""}
      </div>`;
      rebuildForm();
      const form = root.querySelector("#f-form");
      const val = id => root.querySelector(id).value;
      form.addEventListener("input", e => {
        const id = e.target.id;
        if (id === "f-name") draft.name = val("#f-name");
        else if (id === "f-intent") draft.intent.statement = val("#f-intent");
        else if (id === "f-amount") draft.intent.linkedGoal.targetAmount = val("#f-amount");
        else if (id === "f-date") draft.intent.linkedGoal.targetDate = val("#f-date");
        else if (id === "f-strokes") { draft.glyph.strokes = Number(val("#f-strokes")); root.querySelector("#f-strokes-v").textContent = draft.glyph.strokes; }
        else if (id === "f-heart") { draft.realmTuning.heart = Number(val("#f-heart")); root.querySelector("#f-heart-v").textContent = draft.realmTuning.heart; }
        else if (id === "f-lore") { draft.lore = val("#f-lore"); root.querySelector("#f-lore-n").textContent = `${draft.lore.length}/600`; }
        else if (id.startsWith("f-color")) {
          draft.glyph.palette = [0, 1, 2].filter(i => i === 0 || root.querySelector(`#f-color-on-${i}`).checked).map(i => val(`#f-color-${i}`).toUpperCase());
        } else {
          const k = SLIDERS.find(([key]) => id === `f-${key}`)?.[0];
          if (k) { draft.realmTuning[k] = Number(val(`#f-${k}`)); root.querySelector(`#f-${k}-v`).textContent = draft.realmTuning[k].toFixed(2); }
        }
        refreshPreview();
      });
      form.addEventListener("change", e => {
        const id = e.target.id;
        if (id === "f-family") {
          const keep = { name: draft.name, intent: draft.intent, lore: draft.lore, visibility: draft.visibility };
          draft = { ...defaults(game, val("#f-family")), ...keep };
          rebuildForm(); return;
        }
        if (id === "f-motif") { draft.glyph.primaryMotif = val("#f-motif"); draft.glyph.secondaryMotifs = draft.glyph.secondaryMotifs.filter(m => m !== draft.glyph.primaryMotif); rebuildForm(); return; }
        if (id === "f-goal") draft.intent.linkedGoal.kind = val("#f-goal");
        if (id === "f-sym") draft.glyph.symmetry = val("#f-sym");
        if (id === "f-vis") draft.visibility = val("#f-vis");
        refreshPreview();
      });
      form.addEventListener("click", e => {
        const b = e.target.closest("button"); if (!b) return;
        if (b.dataset.shape) draft.glyph.baseShape = b.dataset.shape;
        else if (b.dataset.tension) draft.realmTuning.tensionShape = b.dataset.tension;
        else if (b.dataset.motif) {
          const m = b.dataset.motif, sec = draft.glyph.secondaryMotifs;
          if (sec.includes(m)) draft.glyph.secondaryMotifs = sec.filter(x => x !== m);
          else if (sec.length < 3) draft.glyph.secondaryMotifs = [...sec, m];
          else { toast([{ kind: "info", text: "Up to 3 secondary motifs. Remove one first." }], game); return; }
        } else if (b.id === "f-family-colors") draft.glyph.palette = famOf().palette.slice(0, 2);
        else return;
        const y = window.scrollY; rebuildForm(); window.scrollTo(0, y);
      });
      root.querySelector("#f-preview").addEventListener("click", async e => {
        if (e.target.id !== "f-go" || busy) return;
        busy = true; refreshPreview();
        const payload = { ...draft, intent: { ...draft.intent, linkedGoal: { ...draft.intent.linkedGoal, targetAmount: Number(draft.intent.linkedGoal.targetAmount) || undefined, targetDate: draft.intent.linkedGoal.targetDate || undefined } } };
        const r = await game.forgeSigil(payload);
        busy = false;
        if (r?.notices?.length) toast(r.notices, game);
        if (r?.ok) { location.hash = `#/sigils/${r.id}`; return; }
        toast([{ kind: "info", text: r?.reason || "The forge couldn't make that sigil." }], game);
        refreshPreview();
      });
    },
    update() { if (root && !busy) refreshPreview(); },
  };
};
