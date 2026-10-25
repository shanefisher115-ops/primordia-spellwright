// Sigil glyph drawn from realm metadata: cosmic web topology, heart, contrast, inversion, rarity frame.
const RARITIES = ["common", "uncommon", "rare", "mythic", "primordial"];

const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function glyph(s, { stage = 0, locked = false } = {}) {
  const rm = s.realmMetadata, nodes = rm.cosmicWeb.nodes, edges = rm.cosmicWeb.edges;
  const C = 50, R = 25, n = nodes.length;
  const rot = (parseInt((rm.soul.split("#")[1] || "0").slice(0, 4), 16) % 360) * Math.PI / 180;
  const pos = {};
  nodes.forEach((nd, i) => {
    if (i === 0) { pos[nd.id] = [C, C]; return; }
    const a = rot + (i - 1) * 2 * Math.PI / (n - 1) - Math.PI / 2;
    const r = R * (0.72 + 0.28 * nd.weight);
    pos[nd.id] = [C + r * Math.cos(a), C + r * Math.sin(a)];
  });
  const sw = (1.5 + 2 * rm.shadowforge.contrast) * 0.62;
  const f = n => n.toFixed(2);
  let out = "";
  const ri = RARITIES.indexOf(s.rarity);
  const rings = [1, 1, 2, 2, 3][ri];
  for (let k = 0; k < rings; k++) {
    out += `<circle cx="${C}" cy="${C}" r="${46 - k * 3.4}" fill="none" stroke="var(--fam)" stroke-width="${k === 0 ? 1.4 : 0.8}" opacity="${k === 0 ? 0.9 : 0.55}"${s.rarity === "primordial" && k === 0 ? ' stroke-dasharray="2 2.6"' : ""}/>`;
  }
  const notches = [0, 2, 4, 8, 12][ri];
  for (let k = 0; k < notches; k++) {
    const a = k * 2 * Math.PI / notches - Math.PI / 2, r2 = ri >= 3 ? 41 : 43;
    out += `<line x1="${f(C + 46 * Math.cos(a))}" y1="${f(C + 46 * Math.sin(a))}" x2="${f(C + r2 * Math.cos(a))}" y2="${f(C + r2 * Math.sin(a))}" stroke="var(--fam)" stroke-width="1.3"/>`;
  }
  // Evolution ornaments, drawn by the renderer per stage
  if (stage >= 1) out += `<circle cx="${C}" cy="${C}" r="36" fill="none" stroke="var(--fam)" stroke-width=".7" opacity=".7"/>`;
  if (stage >= 2) for (let k = 0; k < 4; k++) { const a = k * Math.PI / 2 + Math.PI / 4; out += `<line x1="${f(C + 36 * Math.cos(a))}" y1="${f(C + 36 * Math.sin(a))}" x2="${f(C + 40 * Math.cos(a))}" y2="${f(C + 40 * Math.sin(a))}" stroke="var(--fam)" stroke-width="1.1"/>`; }
  if (stage >= 3) out += `<circle cx="${C}" cy="${C}" r="39.5" fill="none" stroke="var(--fam)" stroke-width="2.4" opacity=".18"/>`;
  if (rm.shadowforge.inversion > 0.3) {
    out += `<path d="M ${C - 34} ${C} A 34 34 0 0 0 ${C + 34} ${C} Z" fill="var(--fam)" opacity="${(rm.shadowforge.inversion * 0.16).toFixed(3)}"/>`;
  }
  for (const e of edges) {
    const [x1, y1] = pos[e.from], [x2, y2] = pos[e.to];
    out += `<line x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}" stroke="var(--fam)" stroke-width="${f(sw * (0.5 + 0.6 * e.strength))}" stroke-linecap="round" opacity="${f(0.45 + 0.5 * e.strength)}"/>`;
  }
  const heart = rm.heart + 3 * stage;
  nodes.forEach((nd, i) => {
    const [x, y] = pos[nd.id];
    if (i === 0) {
      out += `<circle cx="${x}" cy="${y}" r="${f(4 + heart / 22)}" fill="var(--fam)"/>`;
      out += `<circle cx="${x}" cy="${y}" r="${f(7.5 + heart / 14)}" fill="none" stroke="var(--fam)" stroke-width="${f(sw * 0.7)}" opacity=".6"/>`;
    } else {
      out += `<circle cx="${f(x)}" cy="${f(y)}" r="${f(1.8 + 2.6 * nd.weight)}" fill="var(--surface)" stroke="var(--fam)" stroke-width="${f(sw)}"/>`;
    }
  });
  const famVar = locked ? "var(--locked)" : `var(--f-${s.category})`;
  return `<svg class="glyph${locked ? " is-locked" : ""}" viewBox="0 0 100 100" role="img" aria-label="${esc(s.name)} glyph" style="--fam:${famVar}">${out}</svg>`;
}
