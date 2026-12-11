# Suite comparison by test name

Baseline: clean checkout of main bb30ab3 (and feature/living-tick-v1 tip c1fd775 for the pipeline suite). After: loop-bc/replay-rejection-proofs.

## Node pipeline suite (node --test test/*.test.mjs)

| test | main bb30ab3 | living-tick c1fd775 | branch |
|---|---|---|---|
| G-code checks catch missing units, spindle and end | ok | ok | ok |
| audit chain: every record links to the previous | - | ok | ok |
| autobuilder: builds run one at a time, report results, require reasons | ok | ok | ok |
| bolt: a busy port gives an actionable error | ok | ok | ok |
| bolt: autobuilder jobs follow the build to the end | ok | ok | ok |
| bolt: odd paths and stray WebSocket clients never crash the server | ok | ok | ok |
| bolt: submit, events, spool, allow-list, cancel, auth | ok | ok | ok |
| build law: materials, stages in order, no-op refusal | - | ok | ok |
| check 1 replay determinism: seed + mutation log reproduces the world | - | ok | ok |
| check 2 one-winner claim: conflicting proposals, exactly one commits | - | ok | ok |
| check 3 audit before visibility: record exists while old state is still visible | - | ok | ok |
| check 4 kill-switch cleanliness: kernel killed mid-tick leaves no partial state | - | ok | ok |
| check 5 fail-closed: illegal wake, off-terrain move, dead-kernel routing all reject | - | ok | ok |
| check 6 provenance: every commit traces to proposer, tick, and hash chain | - | ok | ok |
| determinism: same seed, same civilization | - | ok | ok |
| determinism: two identical runs produce identical audit outcomes | - | ok | ok |
| gather depletes and refuses empty cells | - | ok | ok |
| job store validates, dedupes ids, and never changes a finished job | ok | ok | ok |
| learning: refusal memory beats no memory (ablation) | - | ok | ok |
| proof run: one owner intent wakes the world through kernel reactions | - | ok | ok |
| reject_advisor_confidence_irrelevant | - | - | ok |
| reject_audit_record_exists | - | - | ok |
| reject_identity_required | - | - | ok |
| reject_policy_violation_refused_with_reason | - | - | ok |
| reject_state_hash_unchanged | - | - | ok |
| reject_then_accept_still_lands | - | - | ok |
| replay_audit_chain_matches | - | - | ok |
| replay_golden_hash_pinned | - | - | ok |
| replay_input_change_changes_hash | - | - | ok |
| replay_same_seed_same_hash | - | - | ok |
| replay_seed_change_changes_hash | - | - | ok |
| result lines are parsed from script output | ok | ok | ok |
| settlement run: crowd builds, trades, and replays to the same hash | - | ok | ok |
| spell-step shape: illuminate cast carries spell provenance into the audit | - | ok | ok |
| spell-step shape: wake before lantern is refused on the record, with provenance | - | ok | ok |
| trade is atomic: a one-sided offer refuses and stores do not move | - | ok | ok |
| websocket frames round-trip through the parser, split anywhere | ok | ok | ok |
| world.intent lights the lantern and the world reacts | - | ok | ok |
| world.intent rejects a missing kind instead of guessing | - | ok | ok |
| world.replay matches the live world | - | ok | ok |
| world.tick honours a ticks count from a spell step | - | ok | ok |

Totals: main 9/9 pass; living-tick 30/30 pass; branch 41/41 pass. No test changed from ok to not ok; no test disappeared.

## Rust suite (cargo test --no-fail-fast)

Identical by test name and result on main and on the branch: 32 pass, 7 fail. The 7 failures are the GPU tests (civ_gpu: 4, lz4_gpu: 3), which panic with ERROR_INCOMPATIBLE_DRIVER because the container has no Vulkan device. They fail the same way on clean main. This branch changes no Rust code.

