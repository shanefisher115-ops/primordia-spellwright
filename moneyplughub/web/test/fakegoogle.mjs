// A stand-in for Google's OAuth endpoints, used only by the test suite.
//   GET  /certs   JWKS with the test signing key
//   POST /token   checks client id/secret, redirect URI and the PKCE verifier, returns an ID token
//   POST /__next  tells the next /token call which claims to sign (and how to break the token)
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, sign } from "node:crypto";

const b64u = v => Buffer.from(v).toString("base64url");

export async function startFakeGoogle({ clientId, clientSecret, redirectUri }) {
  const main = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...main.publicKey.export({ format: "jwk" }), kid: "test-key-1", alg: "RS256", use: "sig" };
  let next = null;

  const signToken = ({ claims, signWith = "main", alg = "RS256", kid = "test-key-1" }) => {
    const header = b64u(JSON.stringify({ alg, kid, typ: "JWT" }));
    const payload = b64u(JSON.stringify(claims));
    if (alg === "none") return `${header}.${payload}.`;
    const key = (signWith === "other" ? other : main).privateKey;
    return `${header}.${payload}.${b64u(sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key))}`;
  };

  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString();
    const json = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
    if (req.url === "/certs") return json(200, { keys: [jwk] }, { "cache-control": "public, max-age=3600" });
    if (req.url === "/__next") { next = JSON.parse(raw); return json(200, { ok: true }); }
    if (req.url === "/token" && req.method === "POST") {
      const f = new URLSearchParams(raw);
      if (f.get("client_id") !== clientId || f.get("client_secret") !== clientSecret) return json(401, { error: "invalid_client" });
      if (f.get("redirect_uri") !== redirectUri || f.get("grant_type") !== "authorization_code") return json(400, { error: "invalid_request" });
      if (!next) return json(400, { error: "invalid_grant" });
      const challenge = b64u(createHash("sha256").update(f.get("code_verifier") || "").digest());
      if (challenge !== next.codeChallenge) return json(400, { error: "invalid_grant", error_description: "PKCE verification failed" });
      const t = next; next = null;
      return json(200, { id_token: signToken(t), access_token: "unused", token_type: "Bearer" });
    }
    json(404, { error: "not_found" });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise(r => server.close(r)) };
}
