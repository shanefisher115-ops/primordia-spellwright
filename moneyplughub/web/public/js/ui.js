// Small DOM helpers shared by the views.
import { glyph } from "./glyph.js";

export const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const fmt = n => Math.round(n).toLocaleString("en-US");
export const money = n => "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
export const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
export const famStyle = s => `--fam:var(--f-${s.category})`;

export function timeAgo(ts, now) {
  const m = Math.round((now - ts) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

export function chipGroup(values, current, labelFn = cap, classFn = () => "") {
  return ["all", ...values].map(v => `<button class="chip ${v === "all" ? "" : classFn(v)}" aria-pressed="${v === current}" data-chip="${v}">${esc(v === "all" ? "All" : labelFn(v))}</button>`).join("");
}

const TOAST_MS = 4200;
export function toast(notices, game) {
  const host = document.getElementById("toasts");
  // Collapse long bursts (e.g. a big savings log unlocking many achievements) into a summary toast.
  const list = notices.length > 6 ? [...notices.slice(0, 5), { kind: "info", text: `+${notices.length - 5} more. See Achievements and Sigils.` }] : notices;
  list.forEach((n, i) => {
    setTimeout(() => {
      const el = document.createElement("div");
      el.className = `toast k-${n.kind}`;
      const s = n.sigilId ? game.content.sigilById[n.sigilId] : null;
      el.innerHTML = `${s ? glyph(s) : '<span class="k"></span>'}<span>${esc(n.text)}</span>`;
      host.appendChild(el);
      setTimeout(() => { el.classList.add("leaving"); setTimeout(() => el.remove(), 320); }, TOAST_MS + i * 120);
    }, i * 160);
  });
}

export async function copyText(text, button) {
  const done = label => { if (button) { const old = button.textContent; button.textContent = label; setTimeout(() => (button.textContent = old), 1400); } };
  try { await navigator.clipboard.writeText(text); done("Copied"); }
  catch { done("Copy failed"); }
}
