// Builds web/worker/dist, the static files Workers Assets serves: web/public, plus content/data at
// /content/data (the browser loads the game data from there), plus a _headers file with the same
// security headers the API sends. Wrangler runs this before `wrangler dev` and `wrangler deploy`.
import { cp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { securityHeaders } from "../server/app.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, "dist");
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await cp(path.join(here, "..", "public"), dist, { recursive: true });
await cp(path.resolve(here, "..", "..", "content", "data"), path.join(dist, "content", "data"), { recursive: true });

// Static responses don't run the Worker, so they get their headers here. Plaid is allowed in the CSP
// because the deployed site has bank connections on; HSTS is ignored by browsers on plain http.
const headers = { ...securityHeaders({ secure: true, bankEnabled: true }), "Cache-Control": "no-cache" };
await writeFile(path.join(dist, "_headers"), "/*\n" + Object.entries(headers).map(([k, v]) => `  ${k}: ${v}`).join("\n") + "\n");
console.log(`Built ${path.relative(process.cwd(), dist)}`);
for (const page of ["privacy.html", "terms.html"]) {
  if ((await readFile(path.join(dist, page), "utf8")).includes("[[")) console.warn(`WARNING: ${page} still has [[blanks]] to fill in before going public.`);
}
