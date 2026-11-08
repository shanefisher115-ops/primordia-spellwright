// Invite-only sign-up for a closed beta.
//   MPH_INVITE_CODES    comma-separated codes, e.g. "tide-2027,ember-friends" (shared, case-insensitive)
//   MPH_ALLOWED_EMAILS  comma-separated Google emails that may sign up without a code
// With neither set, sign-up is open. Existing accounts always sign in, and claiming an old
// device account never needs a code.
import { timingSafeEqual } from "node:crypto";

const norm = s => String(s || "").trim().toLowerCase();
const list = v => String(v || "").split(",").map(norm).filter(Boolean);

export function invitePolicy(env = process.env) {
  const codes = list(env.MPH_INVITE_CODES);
  const emails = list(env.MPH_ALLOWED_EMAILS);
  const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
  return {
    required: codes.length > 0 || emails.length > 0,
    usesCodes: codes.length > 0,
    usesEmails: emails.length > 0,
    codeOk: code => { const c = norm(code); return Boolean(c) && codes.some(x => same(x, c)); },
    emailOk: email => Boolean(email) && emails.includes(norm(email)),
  };
}
