// A software WebAuthn authenticator for tests: builds real attestation objects and assertions
// with P-256 or Ed25519 keys, so the server's passkey verification runs end to end.
import { createHash, generateKeyPairSync, sign, randomBytes } from "node:crypto";

const sha256 = b => createHash("sha256").update(b).digest();
const b64u = b => Buffer.from(b).toString("base64url");

// Tiny CBOR encoder: ints, bytes, text, maps.
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
export function cbor(v) {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === "string") { const s = Buffer.from(v); return Buffer.concat([head(3, s.length), s]); }
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  if (typeof v === "object") return cbor(new Map(Object.entries(v)));
  throw new Error("cbor: unsupported value");
}

export function makeAuthenticator(kind = "p256") {
  const { privateKey, publicKey } = generateKeyPairSync(kind === "ed25519" ? "ed25519" : "ec", kind === "ed25519" ? {} : { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = kind === "ed25519"
    ? new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, "base64url")]])
    : new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]);
  const credId = randomBytes(16);
  let counter = 0;
  const self = { userHandle: null };
  const signData = data => kind === "ed25519" ? sign(null, data, privateKey) : sign("sha256", data, { key: privateKey, dsaEncoding: "der" });

  return {
    id: b64u(credId),
    // Like a real authenticator, the user handle belongs to the registration that succeeded.
    set userHandle(v) { self.userHandle = v; },
    set counter(v) { counter = v; },
    get counter() { return counter; },
    create(options, { origin, rpId = options.rp.id, type = "webauthn.create", challenge = options.challenge } = {}) {
      const clientDataJSON = Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
      const idLen = Buffer.alloc(2); idLen.writeUInt16BE(credId.length);
      const authData = Buffer.concat([sha256(Buffer.from(rpId)), Buffer.from([0x45 | 0x18]), Buffer.alloc(4), Buffer.alloc(16), idLen, credId, cbor(cose)]);
      const attestationObject = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
      return { id: b64u(credId), rawId: b64u(credId), type: "public-key", response: { clientDataJSON: b64u(clientDataJSON), attestationObject: b64u(attestationObject), transports: ["internal"] } };
    },
    get(options, { origin, rpId = options.rpId, challenge = options.challenge, tamper = false } = {}) {
      counter += 1;
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }));
      const c = Buffer.alloc(4); c.writeUInt32BE(counter);
      const authData = Buffer.concat([sha256(Buffer.from(rpId)), Buffer.from([0x05]), c]);
      const sig = signData(Buffer.concat([authData, sha256(clientDataJSON)]));
      if (tamper) sig[sig.length - 1] ^= 1;
      return { id: b64u(credId), rawId: b64u(credId), type: "public-key", response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authData), signature: b64u(sig), userHandle: self.userHandle } };
    },
  };
}
