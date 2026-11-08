// Minimal, strict WebAuthn (passkey) verification with node:crypto. No dependencies.
// Supports attestation "none" (we don't need to know the authenticator's make) and the three
// common key types: ES256 (-7), EdDSA (-8) and RS256 (-257).
// Spec: https://www.w3.org/TR/webauthn-3/ (registration §7.1, authentication §7.2)
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";

export class WebAuthnError extends Error {}
const fail = msg => { throw new WebAuthnError(msg); };
const b64u = buf => Buffer.from(buf).toString("base64url");
const fromB64u = s => { if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) fail("Malformed base64url field."); return Buffer.from(s, "base64url"); };
const sha256 = buf => createHash("sha256").update(buf).digest();

export const ALGS = { ES256: -7, EdDSA: -8, RS256: -257 };

// ---------- CBOR (RFC 8949), just what WebAuthn uses: ints, bytes, text, arrays, maps, simple values.
export function decodeCbor(buf, start = 0) {
  let pos = start;
  const need = n => { if (pos + n > buf.length) fail("Truncated CBOR."); };
  const readArg = info => {
    if (info < 24) return info;
    const size = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
    if (!size) fail("Unsupported CBOR length encoding.");
    need(size);
    let v = 0;
    for (let i = 0; i < size; i++) v = v * 256 + buf[pos + i];
    pos += size;
    if (!Number.isSafeInteger(v)) fail("CBOR integer too large.");
    return v;
  };
  const item = depth => {
    if (depth > 16) fail("CBOR nested too deeply.");
    need(1);
    const b = buf[pos++], major = b >> 5, info = b & 31;
    switch (major) {
      case 0: return readArg(info);
      case 1: return -1 - readArg(info);
      case 2: { const n = readArg(info); need(n); const v = buf.subarray(pos, pos + n); pos += n; return Buffer.from(v); }
      case 3: { const n = readArg(info); need(n); const v = buf.subarray(pos, pos + n).toString("utf8"); pos += n; return v; }
      case 4: { const n = readArg(info); const a = []; for (let i = 0; i < n; i++) a.push(item(depth + 1)); return a; }
      case 5: { const n = readArg(info); const m = new Map(); for (let i = 0; i < n; i++) { const k = item(depth + 1); m.set(k, item(depth + 1)); } return m; }
      case 7: if (info === 20) return false; if (info === 21) return true; if (info === 22) return null; fail("Unsupported CBOR simple value.");
      default: fail("Unsupported CBOR type.");
    }
  };
  const value = item(0);
  return { value, end: pos };
}

// ---------- authenticator data (§6.1)
export function parseAuthData(buf) {
  if (buf.length < 37) fail("Authenticator data too short.");
  const flags = buf[32];
  const out = {
    rpIdHash: buf.subarray(0, 32),
    flags: { up: !!(flags & 0x01), uv: !!(flags & 0x04), be: !!(flags & 0x08), bs: !!(flags & 0x10), at: !!(flags & 0x40), ed: !!(flags & 0x80) },
    signCount: buf.readUInt32BE(33),
  };
  if (out.flags.at) {
    if (buf.length < 55) fail("Attested credential data missing.");
    const idLen = buf.readUInt16BE(53);
    if (idLen > 1023 || buf.length < 55 + idLen) fail("Bad credential id length.");
    out.credentialId = Buffer.from(buf.subarray(55, 55 + idLen));
    const { value, end } = decodeCbor(buf, 55 + idLen);
    out.cosePublicKey = value;
    if (!out.flags.ed && end !== buf.length) fail("Unexpected bytes after the credential public key.");
  }
  return out;
}

// ---------- COSE key (RFC 9052/9053) -> JWK
export function coseToJwk(cose) {
  if (!(cose instanceof Map)) fail("Credential public key isn't a COSE map.");
  const kty = cose.get(1), alg = cose.get(3);
  if (alg === ALGS.ES256) {
    if (kty !== 2 || cose.get(-1) !== 1) fail("ES256 key must be EC2 on P-256.");
    const x = cose.get(-2), y = cose.get(-3);
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) fail("Bad P-256 coordinates.");
    return { alg, jwk: { kty: "EC", crv: "P-256", x: b64u(x), y: b64u(y) } };
  }
  if (alg === ALGS.EdDSA) {
    if (kty !== 1 || cose.get(-1) !== 6) fail("EdDSA key must be OKP Ed25519.");
    const x = cose.get(-2);
    if (!Buffer.isBuffer(x) || x.length !== 32) fail("Bad Ed25519 key.");
    return { alg, jwk: { kty: "OKP", crv: "Ed25519", x: b64u(x) } };
  }
  if (alg === ALGS.RS256) {
    if (kty !== 3) fail("RS256 key must be RSA.");
    const n = cose.get(-1), e = cose.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256) fail("RSA keys must be at least 2048 bits.");
    return { alg, jwk: { kty: "RSA", n: b64u(n), e: b64u(e) } };
  }
  fail(`Unsupported key algorithm ${alg}.`);
}

function verifySignature(alg, jwk, data, signature) {
  const key = createPublicKey({ key: jwk, format: "jwk" });
  try {
    if (alg === ALGS.ES256) return cryptoVerify("sha256", data, key, signature); // WebAuthn ES256 signatures are DER, the default
    if (alg === ALGS.EdDSA) return cryptoVerify(null, data, key, signature);
    if (alg === ALGS.RS256) return cryptoVerify("sha256", data, key, signature);
  } catch { return false; }
  return false;
}

function checkClientData(clientDataJSON, { type, challenge, origins }) {
  let cd;
  try { cd = JSON.parse(clientDataJSON.toString("utf8")); } catch { fail("clientDataJSON isn't JSON."); }
  if (cd.type !== type) fail(`Expected a ${type} response.`);
  if (cd.challenge !== challenge) fail("Challenge mismatch.");
  if (!origins.includes(cd.origin)) fail(`Origin ${String(cd.origin).slice(0, 80)} isn't allowed.`);
  if (cd.crossOrigin === true) fail("Cross-origin requests aren't allowed.");
  return cd;
}

export function creationOptions({ rp, user, challenge, excludeCredentialIds = [] }) {
  return {
    challenge,
    rp,
    user, // { id: base64url, name, displayName }
    pubKeyCredParams: [ALGS.EdDSA, ALGS.ES256, ALGS.RS256].map(alg => ({ type: "public-key", alg })),
    timeout: 120000,
    attestation: "none",
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "preferred" },
    excludeCredentials: excludeCredentialIds.map(id => ({ type: "public-key", id })),
  };
}

export function requestOptions({ rpId, challenge }) {
  // Empty allowCredentials: discoverable passkeys, so the user doesn't type a username.
  return { challenge, rpId, timeout: 120000, userVerification: "preferred", allowCredentials: [] };
}

// §7.1 Registering a new credential. Returns what to store.
export function verifyRegistration(credential, { challenge, origins, rpId }) {
  const r = credential?.response;
  if (credential?.type !== "public-key" || !r) fail("Not a public-key credential.");
  const clientDataJSON = fromB64u(r.clientDataJSON);
  checkClientData(clientDataJSON, { type: "webauthn.create", challenge, origins });
  const { value: att } = decodeCbor(fromB64u(r.attestationObject));
  if (!(att instanceof Map) || !Buffer.isBuffer(att.get("authData"))) fail("Malformed attestation object.");
  // We request attestation "none". Some authenticators still send packed self-attestation; we don't rely on it.
  const auth = parseAuthData(att.get("authData"));
  if (!auth.rpIdHash.equals(sha256(Buffer.from(rpId)))) fail("Relying party id mismatch.");
  if (!auth.flags.up) fail("User presence flag not set.");
  if (!auth.flags.at || !auth.credentialId) fail("No credential data in the response.");
  if (b64u(auth.credentialId) !== credential.id || (credential.rawId && credential.rawId !== credential.id)) fail("Credential id mismatch.");
  const { alg, jwk } = coseToJwk(auth.cosePublicKey);
  createPublicKey({ key: jwk, format: "jwk" }); // throws on an invalid point
  return {
    id: credential.id,
    publicKeyJwk: jwk,
    alg,
    signCount: auth.signCount,
    backedUp: auth.flags.bs,
    userVerified: auth.flags.uv,
    transports: Array.isArray(r.transports) ? r.transports.filter(t => typeof t === "string").slice(0, 6) : [],
  };
}

// §7.2 Verifying an authentication assertion against a stored credential.
export function verifyAuthentication(credential, stored, { challenge, origins, rpId }) {
  const r = credential?.response;
  if (credential?.type !== "public-key" || !r) fail("Not a public-key credential.");
  if (credential.id !== stored.id) fail("Credential id mismatch.");
  const clientDataJSON = fromB64u(r.clientDataJSON);
  checkClientData(clientDataJSON, { type: "webauthn.get", challenge, origins });
  const authData = fromB64u(r.authenticatorData);
  const auth = parseAuthData(authData);
  if (!auth.rpIdHash.equals(sha256(Buffer.from(rpId)))) fail("Relying party id mismatch.");
  if (!auth.flags.up) fail("User presence flag not set.");
  const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
  if (!verifySignature(stored.alg, stored.publicKeyJwk, signed, fromB64u(r.signature))) fail("Signature check failed.");
  // A counter that doesn't move forward suggests a cloned authenticator. Synced passkeys report 0 always.
  if ((auth.signCount !== 0 || stored.signCount !== 0) && auth.signCount <= stored.signCount) fail("Authenticator counter went backwards. This passkey may have been cloned.");
  return { signCount: auth.signCount, userVerified: auth.flags.uv, userHandle: r.userHandle || null };
}
