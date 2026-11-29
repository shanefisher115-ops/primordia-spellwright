// Invite links, who invited whom, and "with someone" tasks that a partner confirms.
//
//   GET  /api/referrals                    -> { code, link, referredBy, referred, incoming, outgoing }
//   POST /api/referrals/claim              { code }             join through someone's invite link (once, soon after sign-up)
//   POST /api/referrals/joint              { taskId, partnerRef } ask a partner to confirm a task you did together
//   POST /api/referrals/joint/respond      { id, accept }       confirm or decline; confirming completes it for both
//
// A partner is someone you invited or who invited you. Rules (progression.json#jointProof): the partner
// needs a profile and an account at least partnerMinAccountDays old, one open request per task and
// pair, requests lapse after requestDays, and an invite link only counts within claimWindowHours of
// creating the account. Internal user ids never leave the server; people are identified by userRef.
const REF = /^uh_[0-9a-f]{16}$/;
const DAY = 86400e3;

export function createReferrals({ store, authority, auth, HttpError, loadContent, origin }) {
  const person = p => p && { userRef: p.userRef, displayName: p.displayName, since: p.since ?? null };
  const rules = async () => {
    const C = await loadContent();
    const J = C.progression.jointProof || { tasks: [] };
    return { C, tasks: J.tasks, minAgeMs: (J.partnerMinAccountDays ?? 3) * DAY, ttlMs: (J.requestDays ?? 14) * DAY, claimMs: (J.claimWindowHours ?? 24) * 3600e3 };
  };
  const request = (j, C) => ({ id: j.id, taskId: j.taskId, title: C.taskById[j.taskId]?.title || j.taskId, from: j.from, to: j.to, createdAt: j.createdAt, expiresAt: j.expiresAt });
  // Everyone this player can do a task with.
  async function partners(userId) {
    const [up, down] = await Promise.all([store.referrerOf(userId), store.referredBy(userId)]);
    return [...(up ? [up] : []), ...down];
  }
  async function requireProfile(userId) {
    const user = await store.load(userId);
    if (!user?.state?.profile) throw new HttpError(409, "Create your profile first.");
    return user;
  }

  const routes = {
    async "GET /api/referrals"(req) {
      const userId = await auth.requireUser(req);
      const [{ C }, me, up, down, joints] = await Promise.all([rules(), store.load(userId), store.referrerOf(userId), store.referredBy(userId), store.jointsFor(userId)]);
      return {
        code: me.userRef,
        link: `${origin}/?ref=${me.userRef}`,
        referredBy: person(up),
        referred: down.map(person),
        incoming: joints.filter(j => j.toUser === userId).map(j => request(j, C)),
        outgoing: joints.filter(j => j.fromUser === userId).map(j => request(j, C)),
      };
    },

    async "POST /api/referrals/claim"(req, body) {
      const userId = await auth.requireUser(req);
      const { claimMs } = await rules();
      const code = String(body.code || "");
      if (!REF.test(code)) throw new HttpError(400, "That invite link isn't valid.");
      const referrerId = await store.userIdForRef(code);
      if (!referrerId) throw new HttpError(404, "That invite link isn't valid.");
      if (referrerId === userId) throw new HttpError(400, "You can't use your own invite link.");
      const me = await store.load(userId);
      if (Date.now() - me.createdAt > claimMs) throw new HttpError(400, "Invite links only count when you join through them.");
      if ((await store.referrerOf(referrerId))?.id === userId) throw new HttpError(400, "You invited them, so they can't invite you.");
      if (!(await store.addReferral(userId, referrerId))) throw new HttpError(409, "You already joined through someone's invite.");
      return { ok: true, referredBy: person(await store.referrerOf(userId)) };
    },

    async "POST /api/referrals/joint"(req, body) {
      const userId = await auth.requireUser(req);
      const { C, tasks, minAgeMs, ttlMs } = await rules();
      const taskId = String(body.taskId || "");
      if (!tasks.includes(taskId)) throw new HttpError(400, "That task isn't one you do with a partner.");
      await requireProfile(userId);
      const partnerId = REF.test(String(body.partnerRef || "")) ? await store.userIdForRef(body.partnerRef) : null;
      if (!partnerId || !(await partners(userId)).some(p => p.id === partnerId)) throw new HttpError(403, "You can only do this with someone you invited, or who invited you.");
      const partner = await store.load(partnerId);
      if (!partner.state?.profile) throw new HttpError(409, `${partner.displayName} hasn't set up their profile yet.`);
      if (Date.now() - partner.createdAt < minAgeMs) throw new HttpError(403, `${partner.displayName}'s account is too new. It has to be ${Math.round(minAgeMs / DAY)} days old before it can confirm tasks.`);
      if (!(await authority.withPartner(userId, taskId, null, { check: true })).ok) throw new HttpError(409, "You've done this as often as it pays for now. It refreshes later.");
      if (await store.pendingJoint(taskId, userId, partnerId) || await store.pendingJoint(taskId, partnerId, userId)) throw new HttpError(409, `There's already a request open for this with ${partner.displayName}.`);
      const j = await store.createJoint({ taskId, fromUser: userId, toUser: partnerId, ttlMs });
      return { ok: true, request: request(j, C) };
    },

    async "POST /api/referrals/joint/respond"(req, body) {
      const userId = await auth.requireUser(req);
      const { C } = await rules();
      const j = await store.jointTask(body.id);
      if (!j || j.toUser !== userId) throw new HttpError(404, "That request doesn't exist.");
      await requireProfile(userId);
      const accept = body.accept === true;
      if (!(await store.respondJoint(j.id, userId, accept ? "confirmed" : "declined"))) throw new HttpError(409, "This request was already answered, or it expired.");
      if (!accept) return { ok: true, status: "declined" };
      // Both of you get it. If one of you has already done it as often as it pays, the other still does.
      const mine = await authority.withPartner(userId, j.taskId, j.from);
      const theirs = await authority.withPartner(j.fromUser, j.taskId, j.to).catch(() => null);
      return { ok: true, status: "confirmed", title: C.taskById[j.taskId]?.title, result: mine.result, state: mine.state, partnerCredited: Boolean(theirs?.result?.ok) };
    },
  };

  return { routes };
}
