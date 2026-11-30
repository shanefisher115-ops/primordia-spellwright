// A stand-in for the growth service's /api/app/* routes (growth/src/autonomousIntake.ts), for tests.
//   POST /__mode { mode: "ok" | "bad-link" | "down" }   how the next requests behave
//   GET  /__calls                                         the link requests it received (body and headers)
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

export async function startFakeGrowth({ token }) {
  let mode = "ok";
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const json = (status, data) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
    if (req.url === "/__mode") { mode = body.mode; return json(200, { ok: true }); }
    if (req.url === "/__calls") return json(200, { calls });
    if (mode === "down") return json(500, { error: "down" });
    if (req.headers.authorization !== `Bearer ${token}`) return json(401, { error: "bad token" });
    if (req.method === "GET" && req.url === "/api/app/offers") {
      return json(200, { offers: [
        { key: "maxbounty:hysa1", title: "High-yield savings account", disclosure: "Paid referral link — we earn a commission if you sign up.", tasks: ["task_structural_002", "not-a-task"] },
        { key: "maxbounty:budget2", title: "Budgeting app trial", disclosure: "Paid referral link — we earn a commission if you sign up.", tasks: ["task_monthly_001"] },
        { key: "bad key", title: "Broken", disclosure: "x", tasks: ["task_structural_002"] },
        { key: "maxbounty:nodisclosure", title: "No disclosure", disclosure: "", tasks: ["task_structural_002"] },
      ] });
    }
    if (req.method === "POST" && req.url === "/api/app/link") {
      calls.push({ body, headers: req.headers });
      const url = mode === "bad-link" ? "https://evil.example/go/" + randomBytes(16).toString("base64url") : `http://127.0.0.1:${server.address().port}/go/${randomBytes(16).toString("base64url")}`;
      return json(201, { url });
    }
    json(404, { error: "not found" });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}
