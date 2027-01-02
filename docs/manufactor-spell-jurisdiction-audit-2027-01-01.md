# Manufactor spell jurisdiction audit

Audited 2027-01-01 against Manufactor master `58447a8`. Method: GitHub code
search for mutating route exports under `app/api`, then spell, sigil,
grimoire and idempotency markers in route files and server handlers.
40 POST routes, 1 PATCH route, 3 route-level DELETE handlers. No server
actions. No spell markers in any route file.

## Verdict

Spell jurisdiction is real inside the package lane and absent everywhere
else. `app/api/packages/[[...segments]]/route.ts` reaches
`src/server/packageApi.ts`, the only server handler importing package spell
code, with sigil and grimoire receipts behind it. Every other mutating
route is a side door: state changes, billing, keys, sessions and external
side effects with no spell envelope, no idempotency key requirement, no
expected version, and no governed receipt.

## Route map

### Governed, partial

- `POST/DELETE app/api/packages/[[...segments]]/route.ts` — package spells,
  sigil and grimoire receipts. Known gap carried from earlier audits:
  org id is not yet an authorization boundary, receipts are per-package,
  and there is no global registry or cumulative limit across packages.

### Compute-only, no durable state

These take POST but mutate nothing durable. They still need rate limits
and cost caps, not spell jurisdiction, unless their output is persisted.

- `app/api/v1/analyze/route.ts`, `app/api/v1/analyze-sample/route.ts`,
  `app/api/v1/revision-diff/route.ts`, `app/api/v1/receipt/verify/route.ts`,
  `app/api/v1/verify-vision-proposal/route.ts`, `app/api/cam/validate/route.ts`,
  `app/api/metallurgy/advice/route.ts`, `app/api/blueprint/generate/route.ts`,
  `app/api/blueprint/voice-interpret/route.ts`, `app/api/chat/route.ts`
- `app/api/v1/mcp/route.ts`, `app/api/v1/mcp/samples/route.ts` — tool calls;
  jurisdiction depends on the tool. Read and preflight tools are compute.
  Any tool that writes must route through the same gate as its REST twin.
- Fallback stubs with no real effect today: `app/api/ai/pro-image/route.ts`,
  `app/api/ai/image-edit/route.ts`, `app/api/ai/live-voice/route.ts`,
  `app/api/ai/veo-generate/route.ts`, `app/api/ai/deep-thinking/route.ts`,
  `app/api/ai/maps-grounding/route.ts`,
  `app/api/ai/visual-defect-inspection/route.ts`,
  `app/api/proxy/gemini/route.ts`. When any of these gains a real provider,
  it gains cost and side effects and enters jurisdiction.

### State-mutating, ungated side doors

- Quoting: `app/api/v1/quoting/[[...segments]]/route.ts` reaches
  `src/server/quotingApi.ts`, which imports no spell code. Quote decision
  spells exist in the package lane; the quoting API does not use them.
  Highest-value closure: quote issue, approve and release are exactly the
  irreversible, money-moving casts the framework exists to govern.
- Billing: `app/api/v1/billing/checkout/route.ts`,
  `app/api/v1/billing/portal/route.ts`, `app/api/v1/billing/webhook/route.ts`,
  `app/api/v1/billing/claim-key/route.ts`, `app/api/v1/billing/plans/route.ts`,
  `app/api/v1/billing/status/route.ts`,
  `app/api/v1/billing/entitlement/route.ts`. Stripe webhooks are external
  side effects arriving inbound; they need idempotent ledgering even
  though the caller is Stripe, not a sigil holder.
- API keys: `app/api/v1/keys/request/route.ts`,
  `app/api/v1/keys/verify/route.ts`, `app/api/v1/keys/revoke/route.ts`.
  Key issue and revoke are capability minting and revocation; they belong
  in the registry with signed receipts.
- Signups and proof: `app/api/signups/route.ts`,
  `app/api/public-insights/events/route.ts`,
  `app/api/public-insights/feedback/route.ts`,
  `app/api/public-insights/proof-outcome/route.ts`. Proof outcome writes
  feed the walkthrough and feedback counts; ungoverned writes there can
  inflate proof. Tutorial ratings were already caught doing this once.
- Blog studio: `app/api/blog/studio/session/route.ts` (POST and DELETE),
  `app/api/blog/studio/generate/route.ts`,
  `PATCH app/api/blog/studio/posts/[id]/route.ts`. Publish is an
  irreversible public cast and needs exact approval signature.
- Sessions: `app/api/public-insights/admin/session/route.ts` (POST and
  DELETE). Session minting is capability issuance.
- Benchmarks: `app/api/benchmarks/[jobId]/route.ts`. Job state mutation
  and compute spend.

## Branch plan, in order

1. Inventory freeze. Commit this route map as a machine-readable
   jurisdiction registry in the Manufactor repo. A CI test enumerates
   mutating route exports and fails when a route has no registry entry.
   New side doors become impossible to add silently.
2. Shadow envelope. Add spell envelope middleware that stamps intent,
   sigil, idempotency key and expected version on mutating routes and
   logs would-be refusals without enforcing. Measure real traffic shape
   before enforcement.
3. Authority tables. Land `realm_state`, `spell_ledger`, `spell_attempts`
   and `spell_outbox` in Supabase Postgres from the Spellwright authority
   schema. Package receipts migrate onto the ledger; per-package state
   becomes realm state.
4. Close quoting first. Quote issue, approve and release become exact
   approval spells with signed approval, cumulative limits and outbox
   dispatch for email and webhook effects.
5. Close keys and billing. Key issue and revoke become registry spells.
   Stripe webhooks ledger idempotently on Stripe event id; entitlement
   changes become committed spells, never direct row edits.
6. Close proof and blog. Proof outcome writes require a sigil and land
   in the ledger so counts derive from receipts. Blog publish requires
   an exact approval signature bound to the post hash.
7. Enforce. Shadow refusals become real refusals route by route, each
   with twins: governed cast commits, ungated twin refuses, replay is
   idempotent, stale version conflicts with rebase hint.
8. Global registry. Replace per-package sigil state with root-signed
   registry snapshots and monotonic revocation epochs, so cumulative
   limits and revocation hold across packages and routes.

Each step is its own branch with merge and deploy approval separate.
Nothing in this audit merges or deploys anything.
