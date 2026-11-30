// Recommended offers on tasks, from the growth service (growth/, its /api/app/* routes). One catalog,
// one ledger and one control panel for every channel: this server only relays.
//
//   GET /api/offers                  (signed in) -> { offers: [{ key, title, disclosure, tasks }] }
//   GET /go/offer?key=…&task=…       asks growth for a fresh tracked link, then redirects to it
//
// The browser never talks to growth, and growth is never told anything about the player: the link
// request carries only the offer and the task. The offer list is cached for ten minutes; if growth
// is down the app just shows no offers.
const TASK = /^task_[a-z]+_[0-9]{3}$/;
const KEY = /^[a-z0-9][a-z0-9_-]{0,39}:[A-Za-z0-9._-]{1,80}$/;
const GO = /^\/go\/[A-Za-z0-9_-]{22}$/;

// growth's links must point back at growth's own /go/ route: https, or http on localhost for tests.
const isGrowthLink = (url, growthUrl) => {
  try {
    const u = new URL(url), g = new URL(growthUrl);
    return u.origin === g.origin && GO.test(u.pathname) && !u.search && (u.protocol === "https:" || ["localhost", "127.0.0.1"].includes(u.hostname));
  } catch { return false; }
};

export function createOffers({ growthUrl, growthToken, fetchImpl = (...a) => fetch(...a), now = Date.now, ttlMs = 10 * 60e3 }) {
  const enabled = Boolean(growthUrl && growthToken);
  const auth = { authorization: `Bearer ${growthToken}` };
  let cache = { at: -Infinity, offers: [] }, inflight = null;

  const clean = list => (Array.isArray(list) ? list : []).flatMap(o => {
    const tasks = Array.isArray(o?.tasks) ? o.tasks.filter(t => TASK.test(t)).slice(0, 50) : [];
    if (!KEY.test(String(o?.key)) || !tasks.length || typeof o.title !== "string" || typeof o.disclosure !== "string" || !o.disclosure.trim()) return [];
    return [{ key: o.key, title: o.title.slice(0, 120), disclosure: o.disclosure.slice(0, 300), tasks }];
  });

  async function list() {
    if (!enabled) return [];
    if (now() - cache.at < ttlMs) return cache.offers;
    inflight ||= (async () => {
      try {
        const res = await fetchImpl(`${growthUrl}/api/app/offers`, { headers: auth, signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`growth answered ${res.status}`);
        cache = { at: now(), offers: clean((await res.json()).offers) };
      } catch (err) {
        console.error("Couldn't load offers from growth:", err.message);
        cache = { at: now() - ttlMs + 60e3, offers: cache.offers };        // keep what we had; try again in a minute
      } finally { inflight = null; }
    })();
    await inflight;
    return cache.offers;
  }

  const page = (res, status, text) => {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MoneyPlugHub</title><body style="font-family:system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px"><p>${text}</p><p><a href="/">Back to MoneyPlugHub</a></p></body>`);
  };

  // GET /go/offer?key=…&task=…
  async function go(req, res) {
    const q = new URL(req.url, "http://localhost").searchParams;
    const key = q.get("key") || "", task = q.get("task") || "";
    const offer = (await list()).find(o => o.key === key && o.tasks.includes(task));
    if (!offer) return page(res, 404, "That offer isn't available anymore.");
    let url = null;
    try {
      const r = await fetchImpl(`${growthUrl}/api/app/link`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ offerKey: key, taskId: task }), signal: AbortSignal.timeout(5000) });
      if (r.ok) url = (await r.json()).url;
    } catch (err) { console.error("Couldn't get an offer link from growth:", err.message); }
    if (!isGrowthLink(url, growthUrl)) return page(res, 502, "That offer can't be opened right now. Try again in a minute.");
    res.writeHead(302, { Location: url, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    res.end();
  }

  return { enabled, list, go };
}
