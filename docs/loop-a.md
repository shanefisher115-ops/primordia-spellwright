# Loop A: one governed validation loop

Loop A shows that one orchestration loop is correct end to end. It does not
show that the loop scales. A `validate_bracket` spell is routed (and rejected
fail-closed when it is malformed). Two realm agents race for one atomic
claim. The winner runs a deterministic validator. The result is audited
before anything can read it, and it lands exactly once. The landed result
hashes to the same value as a direct, ungoverned run of the validator.

Code: `src/loop_a/` (`canonical.rs`, `validate.rs`, `kernel.rs`). Proof:
`tests/loop_a.rs`. Evidence: `evidence/loop-a/`.

## Replay

```bash
cargo test --test loop_a
```

```bash
cargo run --example loop_a_proof
```

The first runs the eight named tests. The second runs the governed loop and
the same eight check functions in-process, and rewrites `evidence/loop-a/`.
To confirm that the committed golden hash still matches a direct tool run on
your build:

```bash
cargo run --example loop_a_golden
```

## What Loop A proves

Each claim names the test that would fail if it were false. Every test was
also run against a deliberately broken kernel to confirm that it fails.

- **Spell routing, fail-closed** (`malformed_spell_rejected`). The kernel
  records `spell_received` for every submission. It rejects each of these and
  records `rejection_recorded`: an unknown spell name, a missing or blank
  `idempotencyKey`, an unknown entity or fixture, a proposer other than
  `"direct"`, or an `expectedVersion` that differs from the entity's version.
  A rejection changes no state: the entity version stays the same, nothing
  executes, and nothing lands.
- **Idempotency** (`idempotent_replay_no_double_land`). A repeated
  `idempotencyKey` returns the first recorded outcome, even if the rest of the
  spell changed. The replay records only its `spell_received`; nothing
  re-executes and nothing re-lands.
- **Atomic claim with recorded rejection** (`single_winner`). Both realms
  (Agent and Data) receive the spell. Their threads are released together by a
  barrier and race one compare-and-swap on a claim word that packs status,
  generation and owner into one `AtomicU64`. In each of 50 fresh runs, exactly
  one claim wins, the loser's `claim_rejected` (code `CLAIM_LOST`) is recorded,
  and the tool executes exactly once. Each realm has a private workspace; the
  kernel refuses cross-realm reads (`WORKSPACE_ACCESS_DENIED`).
- **Audit before visibility** (`audit_before_visibility`). A single sequencer
  assigns gapless, increasing sequence numbers; order is proven by these
  numbers, not by timestamps (records have none). The winner records
  `audit_committed` (its seq becomes the envelope's `auditSeq`) and stages the
  envelope as pending. Then it CASes its claim to LANDING, records `landed`,
  and only then makes the envelope visible. The only read path returns an
  envelope only if its `audit_committed` and `landed` records exist and match
  its agent, generation and core hash. Reads made before the commit, or while
  the envelope is staged, return nothing. Envelopes planted in shared memory
  without audit records are refused.
- **Mid-execution revocation with no partial state**
  (`kill_switch_no_partial_state`). A test-only checkpoint hook pauses the
  winner at each point between claim and landing: right after the claim, after
  validation, and after the audit commit with the envelope staged. The test
  revokes the winner there. Revocation CASes the claim from CLAIMED to
  REVOKING, records `revoked`, then sets REVOKED. On resume, the winner
  discards its staged envelope and workspace, records `aborted`, and reopens
  the slot at generation + 1. The other realm then claims at generation 2 and
  lands. The audit order is `claim_won` < `revoked` < `aborted` < second
  `claim_won`. Reads during the pause and after the abort return nothing, the
  final hash equals the golden hash, and exactly one report has landed.
- **Deterministic governed landing** (`golden_hash_matches`,
  `deterministic_repeat`). The landed core's SHA-256 equals the golden hash
  from a direct tool run with no spell, kernel or realms. Two fresh runs give
  byte-identical canonical cores, identical hashes and identical audit
  entry-type sequences.
- **The validator detects bad input** (`validator_rejects_bad_inputs`). Four
  mutated copies of the fixture each FAIL with exactly the expected code:
  material grade removed (V2), `thicknessMm` 0 (V3), one `toleranceText`
  removed (V4), and the hole center moved outside the stock (V5).

## What Loop A does NOT prove

- **Scale or load.** It covers one entity, one fixture and two realms.
- **Multi-tenant isolation.** The realms are threads in one process. Their
  workspaces are isolated by the kernel API and Rust visibility, not by OS or
  network boundaries.
- **A quantized or local proposer.** The proposer is always `"direct"`, and
  any other value is rejected.
- **Production deployment.** The audit log, entity state and shared memory
  are in memory and do not survive a restart. There is no crash recovery: a
  revoked winner that never resumes leaves the claim REVOKED, and the spell
  does not finish.
- **GPU or MCP-wire execution.** `mcp.manufactor.validate` is registered in
  the Loop A kernel's host-side grimoire (`kernel::TOOLS`). It is not a Vulkan
  glyph, and the stdio MCP server's `tools/list` does not offer it.

## Canonical report and hash

The validator returns `{ jobId, inputSha256, findings, verdict }`.

- Findings are `{ code, path, message }`, sorted by `(code, path)` with
  `message` as the final tie-break.
- `verdict` is `PASS` only when there are no findings.
- The canonical bytes are compact JSON with object keys sorted by UTF-8 byte
  order. `canonical.rs` sorts the keys itself, so the bytes stay canonical
  even if `serde_json`'s `preserve_order` feature is switched on.
- The core report has no timestamp, agent identity or realm name. Identity
  lives in the envelope `{ core, sigil: { agentId, realm, inputVersion,
  proposer, claimGeneration }, auditSeq }`, which is never hashed.
- `inputSha256` is the SHA-256 of the canonical serialization of the parsed
  fixture, not of the raw file. That keeps it the same on every platform:
  the LF file (9024 bytes, `e603f2bd…`) and the owner's CRLF copy (9379 bytes,
  `292bcf70…`) both give `30b2536b…`. `golden_hash_matches` checks this, and
  Python's `json.dumps(sort_keys=True, separators=(',', ':'),
  ensure_ascii=False)` reproduces it.

## Fixture

`fixtures/BENCH-BRACKET-001.json` comes from `shanefisher115-ops/Manufactor`
at commit `1c1b5f2c7ffc07976a0290d28181c3e7fbd73113`, path
`src/benchmarks/jobs/BENCH-BRACKET-001/job.json`. Its git blob is `1691d332…`
and its SHA-256 is `e603f2bd…`. The owner approved this source pin. See
`fixtures/BENCH-BRACKET-001.provenance.json` for the details.
`.gitattributes` marks `fixtures/**` and `evidence/**` as `-text`, so Git
never rewrites their line endings on checkout.

## Evidence pack (`evidence/loop-a/`)

| File | Contents |
|---|---|
| `provenance.json` | Byte copy of the fixture provenance sidecar |
| `golden.json` | Byte copy of the golden file: direct-run core, its canonical bytes, `sha256`, `inputSha256`, raw file SHA-256 |
| `landed-report.json` | The landed envelope from one governed run, with its core hash and audit seqs |
| `audit.jsonl` | That run's audit log, one canonical-JSON record per line |
| `summary.json` | `inputSha256`, `goldenSha256`, `landedSha256`, `hashesEqual`, `raceIterations`, and the result of each of the eight checks |
| `checks.json` | What each check observed: winners per race iteration, the full audit log of each kill-switch run, the findings for each mutation |

On replay, the hashes, canonical cores and audit entry-type sequences come
out the same. Which realm wins each race is decided by the CAS, so agent
identities in `audit.jsonl`, `landed-report.json` and `checks.json` can
differ from run to run.

## The test-only hook

The checkpoint hook (`Kernel::set_checkpoint_hook`) and the forged-envelope
injector (`Kernel::inject_unaudited_report`) exist only with the
`loop-a-test-hooks` feature. That feature is turned on only for tests and
examples, through the crate's dev-dependency on itself. A normal
`cargo build` contains neither.
