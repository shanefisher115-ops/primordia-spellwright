// Client-side seal verification (content/docs/cryptographic-sealing.md#verification).
// Recomputes the payload digest (JCS + SHA-256) and the lineage hash chain. Signatures are
// placeholders in the shipped content, so the signature check reports "unsigned".

const enc = new TextEncoder();

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// RFC 8785: sorted keys, no whitespace, ECMAScript number serialization (JSON.stringify already does this).
export function canonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonicalize(value[k])).join(",") + "}";
}

export async function lineageRoot(entries) {
  let link = await sha256Hex("mph-lineage-v2");
  for (const e of entries) link = await sha256Hex(`${link}:${e}`);
  return "sha256:" + link;
}

// checkSignature (server only) verifies the Ed25519 signature of sigils this server sealed.
export async function verifySigil(sigil, { checkSignature } = {}) {
  const seal = sigil.cryptographicSeal;
  const payload = Object.fromEntries(seal.sealedFields.map(f => [f, sigil[f]]));
  const digest = "sha256:" + (await sha256Hex(canonicalize(payload)));
  const root = await lineageRoot(sigil.lineage);
  const unsigned = seal.signature.startsWith("PLACEHOLDER");
  const checks = {
    digest: digest === seal.payloadDigest,
    lineageIntact: root === seal.lineageRoot && sigil.lineage[0]?.startsWith("genesis:"),
    sealChain: sigil.version === 1 ? seal.prevSealDigest === null : Boolean(seal.prevSealDigest),
    signature: unsigned ? "unsigned" : checkSignature ? Boolean(checkSignature(sigil)) : "not checked in browser",
  };
  return {
    sigilId: sigil.id,
    computedDigest: digest,
    computedLineageRoot: root,
    checks,
    intact: checks.digest && checks.lineageIntact && checks.sealChain && checks.signature !== false,
    verifiedAt: new Date().toISOString(),
  };
}
