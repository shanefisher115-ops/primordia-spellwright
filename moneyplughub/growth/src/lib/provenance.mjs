// ECDSA P-256 (ES256) signatures over canonical JSON, plus the HMAC tokens used in unsubscribe links.
//
// This is the seam for Manufactor's alppSigningService: anything with the same { kid, publicJwk,
// sign(payload), verify(payload, envelope) } shape can be passed to the intake service instead.
import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign, timingSafeEqual, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const sha256hex = b => createHash("sha256").update(b).digest("hex");

// Deterministic JSON: keys sorted, undefined dropped, no NaN/Infinity. Same input, same bytes.
export function canonicalize(v) {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") { if (!Number.isFinite(v)) throw new TypeError("Cannot sign a non-finite number"); return JSON.stringify(v); }
  if (Array.isArray(v)) return "[" + v.map(x => canonicalize(x === undefined ? null : x)).join(",") + "]";
  if (typeof v === "object") return "{" + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + canonicalize(v[k])).join(",") + "}";
  throw new TypeError(`Cannot sign a value of type ${typeof v}`);
}

export function createSigner({ privateKeyPem }) {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("The signing key must be an ECDSA P-256 private key");
  const pub = createPublicKey(key);
  const kid = sha256hex(pub.export({ type: "spki", format: "der" })).slice(0, 16);
  return {
    kid,
    publicJwk: { ...pub.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" },
    sign(payload) {
      const bytes = Buffer.from(canonicalize(payload));
      return { alg: "ES256", kid, digest: sha256hex(bytes), sig: sign("sha256", bytes, { key, dsaEncoding: "ieee-p1363" }).toString("base64url") };
    },
    verify(payload, envelope) {
      try {
        if (envelope?.alg !== "ES256" || envelope.kid !== kid || typeof envelope.sig !== "string") return false;
        const bytes = Buffer.from(canonicalize(payload));
        return sha256hex(bytes) === envelope.digest && verify("sha256", bytes, { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(envelope.sig, "base64url"));
      } catch { return false; }
    },
  };
}

export function loadSigner(env = process.env) {
  const file = env.ALPP_SIGNING_KEY_FILE?.trim();
  const pem = file ? readFileSync(file, "utf8") : env.ALPP_SIGNING_KEY_PEM?.replace(/\\n/g, "\n");
  if (!pem) throw new Error("Set ALPP_SIGNING_KEY_FILE (path to a P-256 private key PEM) or ALPP_SIGNING_KEY_PEM");
  return createSigner({ privateKeyPem: pem });
}

export const generateSigningKeyPem = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" });

// Unsubscribe links carry `<leadId>.<mac>` so nobody can unsubscribe a stranger by guessing ids.
const mac = (secret, leadId) => createHmac("sha256", secret).update(`unsub:${leadId}`).digest("base64url");
export const unsubToken = (secret, leadId) => `${leadId}.${mac(secret, leadId)}`;
export function readUnsubToken(secret, token) {
  if (typeof token !== "string" || token.length > 200) return null;
  const i = token.lastIndexOf(".");
  if (i < 1) return null;
  const leadId = token.slice(0, i), got = Buffer.from(token.slice(i + 1)), want = Buffer.from(mac(secret, leadId));
  return got.length === want.length && timingSafeEqual(got, want) ? leadId : null;
}

// Webhook signature in the Svix format Resend uses: HMAC-SHA256 over "<id>.<timestamp>.<body>".
export function verifySvix({ secret, id, timestamp, signature, body, now = Date.now(), toleranceMs = 5 * 60e3 }) {
  if (!secret || !id || !timestamp || !signature) return false;
  const ts = Number(timestamp) * 1000;
  if (!Number.isFinite(ts) || Math.abs(now - ts) > toleranceMs) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const want = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest();
  return String(signature).split(" ").some(part => {
    const [v, sig] = part.split(",");
    if (v !== "v1" || !sig) return false;
    const got = Buffer.from(sig, "base64");
    return got.length === want.length && timingSafeEqual(got, want);
  });
}
