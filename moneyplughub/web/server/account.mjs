// Your data: download everything the server holds about you, or delete the account for good.
//
//   GET  /api/account/export                         -> JSON of everything stored (no secrets or tokens)
//   POST /api/account/delete   { confirm: "DELETE" }  needs a sign-in from the last 15 minutes
import { readCookie, SESSION_COOKIE } from "./auth.mjs";

const FRESH_MS = 15 * 60e3;

export function createAccount({ store, auth, bank, HttpError, secureCookies }) {
  const person = p => p && { userRef: p.userRef, displayName: p.displayName, since: p.since };
  const routes = {
    async "GET /api/account/export"(req) {
      const userId = await auth.requireUser(req);
      const user = await store.load(userId);
      const [passkeys, identities, referredBy, referred, extra, items] = await Promise.all([
        store.listCredentials(userId), store.listIdentities(userId), store.referrerOf(userId), store.referredBy(userId), store.accountRecords(userId), store.bankItems(userId),
      ]);
      return {
        format: "mph.account-export/1", exportedAt: new Date().toISOString(),
        account: { userRef: user.userRef, displayName: user.displayName, createdAt: user.createdAt },
        signIn: { passkeys, identities, sessions: extra.sessions, recoveryCodesLeft: await store.recoveryCodesLeft(userId) },
        banks: items.map(({ accessTokenEnc, userId: _owner, cursor, ...item }) => item),
        referrals: { referredBy: person(referredBy), referred: referred.map(person) },
        jointRequests: extra.joint,
        game: user.state,
      };
    },

    async "POST /api/account/delete"(req, body, res) {
      const userId = await auth.requireUser(req);
      if (body.confirm !== "DELETE") throw new HttpError(400, "Type DELETE to confirm.");
      const started = await store.sessionStartedAt(readCookie(req, SESSION_COOKIE));
      if (!started || Date.now() - started > FRESH_MS) throw new HttpError(403, "For your safety, sign out, sign in again, then delete your account within 15 minutes.");
      await store.withUser(userId, async () => {
        // Bank access is revoked first. If that fails, nothing is deleted, so access can't outlive the account.
        await bank.revokeAll(userId);
        await store.deleteUser(userId);
      });
      res.setHeader("Set-Cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookies ? "; Secure" : ""}`);
      return { ok: true };
    },
  };
  return { routes };
}
