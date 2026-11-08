// Browser side of passkey accounts. The server (web/server/auth.mjs) verifies everything; this
// file only converts between JSON and the ArrayBuffers the WebAuthn API uses.
const HEADERS = { "content-type": "application/json", "x-mph-request": "1" };
export const LEGACY_TOKEN_KEY = "mph.session.v1"; // device token from before passkeys existed

async function call(method, path, body) {
  const res = await fetch(path, { method, headers: HEADERS, credentials: "same-origin", body: method === "GET" ? undefined : JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`);
  return data;
}

const toBuf = s => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0)).buffer;
};
const toB64u = buf => {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const passkeysSupported = () => Boolean(window.PublicKeyCredential && navigator.credentials?.create && window.isSecureContext);

function friendly(err) {
  if (err?.name === "NotAllowedError") return new Error("The passkey prompt was closed or timed out. Try again when you're ready.");
  if (err?.name === "InvalidStateError") return new Error("This device already has a passkey for this account.");
  if (err?.name === "SecurityError") return new Error("Passkeys need a secure connection (https) on this site's own domain.");
  return err instanceof Error ? err : new Error(String(err));
}

async function createCredential(publicKey) {
  const options = {
    ...publicKey,
    challenge: toBuf(publicKey.challenge),
    user: { ...publicKey.user, id: toBuf(publicKey.user.id) },
    excludeCredentials: (publicKey.excludeCredentials || []).map(c => ({ ...c, id: toBuf(c.id) })),
  };
  let cred;
  try { cred = await navigator.credentials.create({ publicKey: options }); } catch (e) { throw friendly(e); }
  return {
    id: cred.id, rawId: toB64u(cred.rawId), type: cred.type,
    response: {
      clientDataJSON: toB64u(cred.response.clientDataJSON),
      attestationObject: toB64u(cred.response.attestationObject),
      transports: cred.response.getTransports?.() || [],
    },
  };
}

async function getCredential(publicKey) {
  let cred;
  try { cred = await navigator.credentials.get({ publicKey: { ...publicKey, challenge: toBuf(publicKey.challenge), allowCredentials: [] } }); } catch (e) { throw friendly(e); }
  return {
    id: cred.id, rawId: toB64u(cred.rawId), type: cred.type,
    response: {
      clientDataJSON: toB64u(cred.response.clientDataJSON),
      authenticatorData: toB64u(cred.response.authenticatorData),
      signature: toB64u(cred.response.signature),
      userHandle: cred.response.userHandle ? toB64u(cred.response.userHandle) : null,
    },
  };
}

const deviceName = () => {
  const p = navigator.userAgentData?.platform || (/(Windows|Mac|iPhone|iPad|Android|Linux)/.exec(navigator.userAgent)?.[1]) || "This device";
  return `${p} passkey`;
};

export const legacyToken = () => { try { return localStorage.getItem(LEGACY_TOKEN_KEY); } catch { return null; } };

export const authApi = {
  me: () => call("GET", "/api/auth/me"),
  async register({ displayName, claimLegacy, inviteCode }) {
    const legacy = claimLegacy ? legacyToken() : null;
    const { challengeId, publicKey } = await call("POST", "/api/auth/register/options", { displayName, legacyToken: legacy || undefined, inviteCode: inviteCode || undefined });
    const credential = await createCredential(publicKey);
    const out = await call("POST", "/api/auth/register/verify", { challengeId, credential, nickname: deviceName() });
    if (out.claimed) { try { localStorage.removeItem(LEGACY_TOKEN_KEY); } catch { /* ignore */ } }
    return out;
  },
  async signIn() {
    const { challengeId, publicKey } = await call("POST", "/api/auth/login/options");
    return call("POST", "/api/auth/login/verify", { challengeId, credential: await getCredential(publicKey) });
  },
  recover: code => call("POST", "/api/auth/recover", { code }),
  async addPasskey() {
    const { challengeId, publicKey } = await call("POST", "/api/auth/passkeys/options");
    return call("POST", "/api/auth/passkeys/verify", { challengeId, credential: await createCredential(publicKey), nickname: deviceName() });
  },
  removePasskey: id => call("POST", "/api/auth/passkeys/remove", { id }),
  newRecoveryCodes: () => call("POST", "/api/auth/recovery-codes"),
  // "Continue with Google": the server returns Google's sign-in URL and the browser goes there.
  async google({ mode = "login", claimLegacy = false, inviteCode } = {}) {
    const legacy = claimLegacy ? legacyToken() : null;
    const { url } = await call("POST", "/api/auth/google/start", { mode, legacyToken: legacy || undefined, inviteCode: inviteCode || undefined });
    location.assign(url);
  },
  unlinkGoogle: () => call("POST", "/api/auth/google/unlink"),
  logout: () => call("POST", "/api/auth/logout"),
  logoutAll: () => call("POST", "/api/auth/logout-all"),
};

// Messages for the ?authError=… codes the Google callback redirects with.
export const AUTH_ERRORS = {
  cancelled: "Google sign-in was cancelled.",
  expired: "That sign-in took too long or was already used. Try again.",
  state: "That sign-in didn't start in this browser. Start again from this page.",
  token: "Google's answer couldn't be verified. Try again.",
  "identity-taken": "That Google account is already linked to a different MoneyPlugHub account. Sign in with it instead.",
  "already-linked": "This account already has a Google sign-in linked.",
  "signed-out": "You were signed out before Google finished. Sign in and try again.",
  disabled: "Google sign-in isn't set up on this server.",
  invite: "This beta is invite-only. Enter your invite code before continuing, or use the Google account you were invited with.",
};
