// Recommended offers on tasks (server/offers.mjs). Loaded once after sign-in; links go through the
// server's /go/offer route, which gets a tracked link from the growth service.
import { esc } from "./ui.js";

/** Map of task id -> offers approved for it. Empty when offers are off or can't be loaded. */
export async function loadOffers() {
  try {
    const res = await fetch("/api/offers", { credentials: "same-origin", headers: { "x-mph-request": "1" } });
    if (!res.ok) return new Map();
    const byTask = new Map();
    for (const o of (await res.json()).offers || []) for (const t of o.tasks) byTask.set(t, [...(byTask.get(t) || []), o]);
    return byTask;
  } catch { return new Map(); }
}

// The disclosure is shown in full next to the link, not hidden in a tooltip.
export function offerLink(game, task) {
  const offers = game.offers?.get(task.id);
  if (!offers?.length) return "";
  return offers.slice(0, 2).map(o => `<p class="offer-line">
      <a href="/go/offer?key=${encodeURIComponent(o.key)}&amp;task=${encodeURIComponent(task.id)}" target="_blank" rel="sponsored noopener noreferrer">Recommended: ${esc(o.title)} ↗</a>
      <span class="muted">${esc(o.disclosure)}</span></p>`).join("");
}
