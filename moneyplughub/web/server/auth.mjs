// Passkey accounts and cookie sessions.
//
//   POST /api/auth/register/options   { displayName, legacyToken? }  -> { challengeId, publicKey }
//   POST /api/auth/register/verify    { challengeId, credential }    -> { userRef, recoveryCodes }  + session cookie
//   POST /api/auth/login/options      {}                             -> { challengeId, publicKey }
//   POST /api/auth/login/verify       { challengeId, credential }    -> { userRef }                 + session cookie
//   POST /api/auth/recover            { code }                       -> { userRef, codesLeft }      + session cookie
//   GET  /api/auth/me
//   POST /api/auth/passkeys/options | /api/auth/passkeys/verify | /api/auth/passkeys/remove   (signed in)
//   POST /api/auth/recovery-codes     (signed in) replaces all codes
//   POST /api/auth/logout | /api/auth/logout-all
import { randomBytes } from "node:crypto";
import { creationOptions, requestOptions, verifyRegistration, verifyAuthentication, WebAuthnError } from "./webauthn.mjs";

export const SESSION_COOKIE = "mph_session";

export function readCookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

export function createAuth({ store, config, HttpError, invites = { required: false } }) {
  const { rpId, rpName, origins, secureCookies } = config;
  const cookie = (value, maxAgeMs) => [
    `${SESSION_COOKIE}=${value}`, "Path=/", "HttpOnly", "SameSite=Strict",
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`, ...(secureCookies ? ["Secure"] : []),
  ].join("; ");
  const clearCookie = () => cookie("", 0);
  const name = v => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, 32);

  async function startSession(req, res, userId) {
    const { token, maxAgeMs } = await store.createSession(userId, req.headers["user-agent"]);
    res.setHeader("Set-Cookie", cookie(token, maxAgeMs));
  }
  const wrap = fn => { try { return fn(); } catch (e) { if (e instanceof WebAuthnError) throw new HttpError(400, e.message); throw e; } };

  async function sessionUserId(req) { return store.sessionUser(readCookie(req, SESSION_COOKIE)); }
  async function requireUser(req) {
    const id = await sessionUserId(req);
    if (!id) throw new HttpError(401, "Sign in to continue.");
    return id;
  }

  const routes = {
    async "POST /api/auth/register/options"(req, body) {
      const legacyUserId = body.legacyToken ? await store.legacyUser(body.legacyToken) : null;
      if (body.legacyToken && !legacyUserId) throw new HttpError(400, "That old device session can't be claimed. It may already be linked to a passkey.");
      if (legacyUserId) {
        const user = await store.load(legacyUserId);
        const displayName = name(body.displayName) || user.displayName;
        const ch = await store.createChallenge({ kind: "register", userId: legacyUserId, displayName });
        return { challengeId: ch.id, publicKey: creationOptions({ rp: { id: rpId, name: rpName }, user: { id: user.userHandle, name: displayName, displayName }, challenge: ch.challenge }) };
      }
      const displayName = name(body.displayName);
      if (!displayName) throw new HttpError(400, "A name is required.");
      if (invites.required && !invites.codeOk(body.inviteCode)) {
        throw new HttpError(403, invites.usesCodes ? "Sign-up is invite-only. Enter a valid invite code." : "Sign-up is invite-only. Use Continue with Google with the email you were invited with.");
      }
      const pendingUserId = "u_" + randomBytes(10).toString("hex");
      const pendingHandle = randomBytes(16).toString("base64url");
      const ch = await store.createChallenge({ kind: "register", pendingUserId, pendingHandle, displayName });
      return { challengeId: ch.id, publicKey: creationOptions({ rp: { id: rpId, name: rpName }, user: { id: pendingHandle, name: displayName, displayName }, challenge: ch.challenge }) };
    },

    async "POST /api/auth/register/verify"(req, body, res) {
      const ch = await store.takeChallenge(body.challengeId, "register");
      if (!ch) throw new HttpError(400, "This sign-up request expired. Start again.");
      const cred = wrap(() => verifyRegistration(body.credential, { challenge: ch.challenge, origins, rpId }));
      if (await store.credential(cred.id)) throw new HttpError(409, "That passkey is already registered.");
      cred.nickname = name(body.nickname) || null;
      let userId;
      if (ch.user_id) {
        // Claiming an old anonymous device account: attach the passkey, retire the device token.
        userId = ch.user_id;
        await store.addCredential(userId, cred);
        await store.dropLegacyTokens(userId);
        if (ch.display_name) await store.renameUser(userId, ch.display_name);
      } else {
        userId = ch.pending_user_id;
        await store.createUserWithCredential({ userId, userHandle: ch.pending_handle, displayName: ch.display_name, credential: cred });
      }
      await startSession(req, res, userId);
      const user = await store.load(userId);
      return { userRef: user.userRef, recoveryCodes: await store.replaceRecoveryCodes(userId), claimed: Boolean(ch.user_id) };
    },

    async "POST /api/auth/login/options"() {
      const ch = await store.createChallenge({ kind: "login" });
      return { challengeId: ch.id, publicKey: requestOptions({ rpId, challenge: ch.challenge }) };
    },

    async "POST /api/auth/login/verify"(req, body, res) {
      const ch = await store.takeChallenge(body.challengeId, "login");
      if (!ch) throw new HttpError(400, "This sign-in request expired. Try again.");
      const stored = await store.credential(body.credential?.id);
      if (!stored) throw new HttpError(401, "That passkey isn't registered here. Use a recovery code, or create an account.");
      const out = wrap(() => verifyAuthentication(body.credential, stored, { challenge: ch.challenge, origins, rpId }));
      const user = await store.load(stored.userId);
      if (out.userHandle && out.userHandle !== user.userHandle) throw new HttpError(401, "The passkey doesn't belong to this account.");
      await store.touchCredential(stored.id, out.signCount);
      await startSession(req, res, stored.userId);
      return { userRef: user.userRef };
    },

    async "POST /api/auth/recover"(req, body, res) {
      const userId = await store.useRecoveryCode(body.code);
      if (!userId) throw new HttpError(401, "That recovery code isn't valid or was already used.");
      await startSession(req, res, userId);
      const user = await store.load(userId);
      return { userRef: user.userRef, codesLeft: await store.recoveryCodesLeft(userId) };
    },

    async "GET /api/auth/me"(req) {
      const userId = await sessionUserId(req);
      if (!userId) return { signedIn: false };
      const user = await store.load(userId);
      return {
        signedIn: true, userRef: user.userRef, displayName: user.displayName,
        passkeys: await store.listCredentials(userId), identities: await store.listIdentities(userId), recoveryCodesLeft: await store.recoveryCodesLeft(userId),
      };
    },

    async "POST /api/auth/passkeys/options"(req) {
      const userId = await requireUser(req);
      const user = await store.load(userId);
      const ch = await store.createChallenge({ kind: "add-passkey", userId });
      const existing = (await store.listCredentials(userId)).map(c => c.id);
      return { challengeId: ch.id, publicKey: creationOptions({ rp: { id: rpId, name: rpName }, user: { id: user.userHandle, name: user.displayName, displayName: user.displayName }, challenge: ch.challenge, excludeCredentialIds: existing }) };
    },
    async "POST /api/auth/passkeys/verify"(req, body) {
      const userId = await requireUser(req);
      const ch = await store.takeChallenge(body.challengeId, "add-passkey");
      if (!ch || ch.user_id !== userId) throw new HttpError(400, "This request expired. Try again.");
      const cred = wrap(() => verifyRegistration(body.credential, { challenge: ch.challenge, origins, rpId }));
      if (await store.credential(cred.id)) throw new HttpError(409, "That passkey is already registered.");
      cred.nickname = name(body.nickname) || null;
      await store.addCredential(userId, cred);
      return { ok: true, passkeys: await store.listCredentials(userId) };
    },
    async "POST /api/auth/passkeys/remove"(req, body) {
      const userId = await requireUser(req);
      const r = await store.removeCredential(userId, body.id);
      if (!r.ok) throw new HttpError(400, r.reason);
      return { ok: true, passkeys: await store.listCredentials(userId) };
    },
    async "POST /api/auth/recovery-codes"(req) {
      const userId = await requireUser(req);
      return { recoveryCodes: await store.replaceRecoveryCodes(userId) };
    },
    async "POST /api/auth/logout"(req, body, res) {
      await store.endSession(readCookie(req, SESSION_COOKIE));
      res.setHeader("Set-Cookie", clearCookie());
      return { ok: true };
    },
    async "POST /api/auth/logout-all"(req, body, res) {
      const userId = await requireUser(req);
      await store.endAllSessions(userId);
      res.setHeader("Set-Cookie", clearCookie());
      return { ok: true };
    },
  };

  return { routes, requireUser, sessionUserId, startSession };
}
