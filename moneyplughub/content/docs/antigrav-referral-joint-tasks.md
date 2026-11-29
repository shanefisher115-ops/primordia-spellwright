# ANTIGRAV() Score Report — Invite links + "with someone" tasks

**Guardian:** AntigravGuardian (Tier 2) · **Realm:** All
**Target:** MoneyPlugHub referral / partner-confirmed joint-task feature
`server/referrals.mjs`, `public/js/referralview.js`, `authority.mjs` (`withPartner`),
`game.js` (`completeWith`/`needsPartner`), `store.mjs` + `store-d1.mjs` + `store-common.mjs`
(`referrals`, `joint_tasks`), `app.mjs` wiring, `progression.json#jointProof`,
`test/referrals.test.mjs`.
**Verdict:** ✅ **APPROVED** — score **88 / 100** (≥ 70 threshold).

## Validation evidence

Both harnesses green:

| Suite | SQLite (production server) | D1 (Cloudflare Worker) |
|---|---|---|
| balance / forge / bank rules / notes | passed | — (server-side suites cover) |
| server | 60 / 60 | 60 / 60 |
| google | 37 / 37 | 37 / 37 |
| forge-server | 15 / 15 | 15 / 15 |
| bank | 38 / 38 | 38 / 38 |
| **referrals** | **30 / 30** | **30 / 30** |
| deploy | 17 / 17 | — |
| `tsc --noEmit` (RealmParser pipeline) | clean | — |

## Sub-scores

| Axis | Score | Notes |
|---|---|---|
| **Uniqueness** | 28 / 30 | Partner-confirmed task proof is a distinctive mechanic: completion credit is not self-issued but granted only via a second account's confirmation, each completion tagged with the other's userRef. No generic/copy-paste task template. |
| **Sovereignty** | 31 / 35 | Completion cannot be automated by tapping; it requires two independent human decisions (ask + confirm) across two sovereign accounts. Invites form a genuine bilateral-trust graph, not a passive network effect. Internal account ids never leave the server. |
| **Friction** | 29 / 35 | Explicitly raises friction where it belongs: partner needs a profile + 3-day-old account; a request lapses after 14 days; a tap never completes a with-someone task; repeat completions are capped (`repeatIndex < 3`). Matches the "high-friction, sovereign cognition" anti-collapse principle. |

## Collapse risk flags

None in the MoneyPlugHub referral feature itself. Anti-collapse guardrails verified in the
diff and `referrals.test.mjs`:
- Self-invite refused; invite loops refused; one invite path per account; claim window 24 h.
- One open request per task-and-pair; requests expire; respond is single-use.
- No infinite low-friction posting/completion loop.

⚠️ **Out-of-scope advisory (not gating this feature):** unrelated untracked working files
`amo-dispatcher.cjs` (and siblings `run-syndication.cjs`, `stripe-test.js` in `primordia-web-client/`)
contain **hardcoded credentials** (e.g. a Supabase service-role JWT). These are from a separate
syndication workstream and are *not* part of the MoneyPlugHub referral diff under review, but they
are a real credential-exposure collapse risk and must not be committed. Treat as collateral flag.

## Required actions (conditions of approval)

1. **Do not stage/commit** the untracked working files containing hardcoded secrets
   (`amo-dispatcher.cjs`, `run-syndication.cjs`, `test-direct.cjs`, `stripe-test.js`,
   `stripe.exe`). Move them to a `.gitignore`d scratch area or scrub the keys and load from env.
2. Add a `.gitignore` entry (or remove) for `MoneyPlugHub`/`PrimordialAntigravity` submodule
   content-churn and the generated `output/`, `resources/`, `src/output/`, `target/`, `Bin/`,
   `Saved/`, `Binaries/`, `Intermediate/` folders so only intentional source lands in a commit.
3. Before staging the referral feature, run `git add` only on the scoped referral files listed
   above plus their content/test wiring, and re-run `npm run test:web` followed by
   `npm run test:worker` for the exact staged set.

## Re-audit trigger

Re-run this report (→ score must stay ≥ 70) if any change to `jointProof` rules lowers the
friction (e.g. removing the partner-account age gate, widening the claim window, lifting the
repeat cap, or allowing self-confirmation).
