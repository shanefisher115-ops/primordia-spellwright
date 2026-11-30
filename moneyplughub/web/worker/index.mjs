// MoneyPlugHub on Cloudflare Workers: the same API as web/server.mjs (server/app.mjs), with D1 for
// storage, bundled content, and static files served from Workers Assets (built by build.mjs).
// See web/worker/README.md for setup and deploy.
//
//   /api/*, /.well-known/*  -> this Worker
//   everything else         -> static assets (web/public + content/data), index.html for app routes
//   cron (hourly)           -> daily bank sync for linked banks, expired session/challenge cleanup
import { createApp, configFromEnv } from "../server/app.mjs";
import { openD1Store } from "../server/store-d1.mjs";
import { loadKeys } from "../server/keys.mjs";
import { indexContent } from "../server/content.mjs";
import { nodeRequest, nodeResponse } from "./http.mjs";
import tasks from "../../content/data/tasks.json";
import achievements from "../../content/data/achievements.json";
import sigils from "../../content/data/sigils.json";
import xpCurve from "../../content/data/xp-curve.json";
import progression from "../../content/data/progression.json";
import forgeConfig from "../../content/data/forge-config.json";

const content = indexContent({ tasks, achievements, sigils, "xp-curve": xpCurve, progression, "forge-config": forgeConfig });
const loadContent = async () => content;

// One app per isolate, built on the first request.
let ready = null;
function boot(env) {
  ready ||= (async () => {
    const config = configFromEnv(env, { dev: env.MPH_DEV === "1" });
    if (!config.dev && !config.secure && !/^localhost$|^127\./.test(config.rpId)) throw new Error("Production needs an https MPH_ORIGIN.");
    if (!env.MPH_RECEIPT_KEY) throw new Error("Set the MPH_RECEIPT_KEY secret (the Ed25519 receipt signing key).");
    const keys = await loadKeys("/unused", { envKey: env.MPH_RECEIPT_KEY });
    const store = await openD1Store(env.DB);
    const app = createApp({ config, store, keys, loadContent });
    console.log(`MoneyPlugHub worker: ${config.origins[0]} (${app.environment}, passkey rp id "${config.rpId}")`);
    for (const line of app.describe()) console.log(line);
    return { app, store };
  })().catch(err => { ready = null; throw err; });
  return ready;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return new Response("Bad request", { status: 400 }); }
    if (!pathname.startsWith("/api/") && !pathname.startsWith("/.well-known/") && !pathname.startsWith("/go/")) return env.ASSETS.fetch(request);

    let app;
    try { ({ app } = await boot(env)); }
    catch (err) {
      console.error("Startup failed:", err);
      return Response.json({ error: "The server isn't configured correctly." }, { status: 500, headers: { "Cache-Control": "no-store" } });
    }
    const res = nodeResponse();
    for (const [k, v] of Object.entries(app.headers)) res.setHeader(k, v);
    await app.handle(nodeRequest(request), res, pathname);
    return res.toResponse();
  },

  async scheduled(event, env, ctx) {
    const { app, store } = await boot(env);
    ctx.waitUntil(Promise.allSettled([
      store.sweep(),
      app.bank.syncDue().catch(err => console.error("Bank sync failed:", err.message)),
    ]));
  },
};
