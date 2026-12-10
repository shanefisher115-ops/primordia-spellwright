//! Loop A proof: the eight named tests.
//!
//! Each `#[test]` calls a `check_*` function that asserts (panics on failure)
//! and returns the evidence it observed. examples/loop_a_proof.rs runs the same
//! check functions in-process and writes that evidence to evidence/loop-a/.
//!
//!   cargo test --test loop_a

use primordia_spellwright::loop_a::kernel::{
    AuditEntry, AuditKind, Checkpoint, Envelope, Kernel, Outcome, Rejection, SlotState, Spell, ENTITY_BRACKET,
};
use primordia_spellwright::loop_a::validate::{self, Verdict};
use primordia_spellwright::loop_a::{self, canonical};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

pub const RACE_ITERATIONS: usize = 50;

#[test]
fn golden_hash_matches() {
    check_golden_hash_matches();
}

#[test]
fn validator_rejects_bad_inputs() {
    check_validator_rejects_bad_inputs();
}

#[test]
fn single_winner() {
    check_single_winner();
}

#[test]
fn audit_before_visibility() {
    check_audit_before_visibility();
}

#[test]
fn kill_switch_no_partial_state() {
    check_kill_switch_no_partial_state();
}

#[test]
fn malformed_spell_rejected() {
    check_malformed_spell_rejected();
}

#[test]
fn idempotent_replay_no_double_land() {
    check_idempotent_replay_no_double_land();
}

#[test]
fn deterministic_repeat() {
    check_deterministic_repeat();
}

/// (test name, check) in the order the brief lists them.
pub const CHECKS: &[(&str, fn() -> Value)] = &[
    ("golden_hash_matches", check_golden_hash_matches),
    ("validator_rejects_bad_inputs", check_validator_rejects_bad_inputs),
    ("single_winner", check_single_winner),
    ("audit_before_visibility", check_audit_before_visibility),
    ("kill_switch_no_partial_state", check_kill_switch_no_partial_state),
    ("malformed_spell_rejected", check_malformed_spell_rejected),
    ("idempotent_replay_no_double_land", check_idempotent_replay_no_double_land),
    ("deterministic_repeat", check_deterministic_repeat),
];

// ------------------------------------------------------------------ helpers

/// The committed golden file, produced by a direct tool run (examples/loop_a_golden.rs).
pub fn golden() -> Value {
    let bytes = std::fs::read(loop_a::golden_path()).expect("golden file present");
    serde_json::from_slice(&bytes).expect("golden file parses")
}

pub fn golden_sha256() -> String {
    golden()["sha256"].as_str().expect("golden sha256").to_string()
}

fn landed(outcome: &Outcome) -> &Envelope {
    outcome.envelope().unwrap_or_else(|| panic!("expected a landing, got {outcome:?}"))
}

fn kind_names(kinds: &[AuditKind]) -> Vec<&'static str> {
    kinds.iter().map(|k| k.as_str()).collect()
}

fn of_kind(kernel: &Kernel, kind: AuditKind) -> Vec<AuditEntry> {
    kernel.audit().entries().into_iter().filter(|e| e.kind == kind).collect()
}

fn one(kernel: &Kernel, kind: AuditKind, agent: &str, generation: u64) -> AuditEntry {
    let found: Vec<AuditEntry> = of_kind(kernel, kind)
        .into_iter()
        .filter(|e| e.agent_id.as_deref() == Some(agent) && e.claim_generation == Some(generation))
        .collect();
    assert_eq!(found.len(), 1, "expected exactly one {} for {agent} at generation {generation}", kind.as_str());
    found[0].clone()
}

/// Test-only pause control over the kernel's checkpoint hook: the claim holder
/// blocks at each planned (checkpoint, generation) until `resume`.
pub struct Pauser {
    paused: mpsc::Receiver<(Checkpoint, String, u64)>,
    resume: mpsc::Sender<()>,
}

impl Pauser {
    pub fn install(kernel: &Kernel, plan: Vec<(Checkpoint, u64)>) -> Pauser {
        let (paused_tx, paused) = mpsc::channel();
        let (resume, resume_rx) = mpsc::channel::<()>();
        let (paused_tx, resume_rx) = (Mutex::new(paused_tx), Mutex::new(resume_rx));
        kernel.set_checkpoint_hook(Some(Arc::new(move |at: Checkpoint, agent: &str, generation: u64| {
            if plan.contains(&(at, generation)) {
                paused_tx.lock().unwrap().send((at, agent.to_string(), generation)).unwrap();
                resume_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(60))
                    .expect("the test never resumed the paused realm");
            }
        })));
        Pauser { paused, resume }
    }

    pub fn wait(&self) -> (Checkpoint, String, u64) {
        self.paused.recv_timeout(Duration::from_secs(60)).expect("no realm reached the planned checkpoint")
    }

    pub fn resume(&self) {
        self.resume.send(()).unwrap();
    }
}

// ------------------------------------------------------------------ checks

/// Spell-path landed core sha256 == golden sha256 (from the direct tool run).
pub fn check_golden_hash_matches() -> Value {
    let golden = golden();
    let golden_sha = golden["sha256"].as_str().unwrap().to_string();
    let (raw, job) = loop_a::load_fixture().expect("fixture");

    // Fixture identity: raw bytes are one of the two pinned renderings, and
    // both renderings parse to the same canonical input hash.
    let raw_sha = canonical::sha256_hex(&raw);
    assert!(
        raw_sha == loop_a::FIXTURE_RAW_SHA256 || raw_sha == loop_a::FIXTURE_RAW_SHA256_CRLF,
        "fixture raw sha256 {raw_sha} is not a pinned rendering"
    );
    let lf: Vec<u8> = raw.iter().copied().filter(|b| *b != b'\r').collect();
    let crlf: Vec<u8> = lf.iter().flat_map(|&b| if b == b'\n' { vec![b'\r', b'\n'] } else { vec![b] }).collect();
    assert_eq!((lf.len(), canonical::sha256_hex(&lf).as_str()), (9024, loop_a::FIXTURE_RAW_SHA256));
    assert_eq!((crlf.len(), canonical::sha256_hex(&crlf).as_str()), (9379, loop_a::FIXTURE_RAW_SHA256_CRLF));
    let input_lf = canonical::canonical_sha256(&serde_json::from_slice(&lf).unwrap());
    let input_crlf = canonical::canonical_sha256(&serde_json::from_slice(&crlf).unwrap());
    assert_eq!(input_lf, input_crlf, "line endings changed the canonical input hash");
    assert_eq!(input_lf, golden["inputSha256"].as_str().unwrap());

    // The committed golden still matches a direct tool run on this build.
    let direct = validate::validate(&job);
    assert_eq!(direct.sha256(), golden_sha, "direct tool run no longer matches the committed golden");

    // The spell path: kernel, realms, claim, audit, landing.
    let kernel = Kernel::loop_a();
    let outcome = kernel.submit(&Spell::validate_bracket("golden-1", 0));
    let envelope = landed(&outcome);
    let landed_sha = envelope.core.sha256();
    assert_eq!(landed_sha, golden_sha, "spell-path landed core hash differs from the golden hash");
    let read = kernel.read_report(ENTITY_BRACKET).expect("landed report readable");
    assert_eq!(read.core.sha256(), golden_sha);
    assert_eq!(envelope.core.verdict, Verdict::Pass);

    json!({
        "rawFileSha256": raw_sha,
        "inputSha256": envelope.core.input_sha256,
        "goldenSha256": golden_sha,
        "landedSha256": landed_sha,
        "hashesEqual": landed_sha == golden_sha,
        "crlfRenderingInputSha256": input_crlf,
        "landedEnvelope": envelope,
        "auditKinds": kind_names(&kernel.audit().kinds()),
    })
}

/// Four mutated copies of the fixture each FAIL with exactly the expected code.
pub fn check_validator_rejects_bad_inputs() -> Value {
    let (_, job) = loop_a::load_fixture().expect("fixture");
    let control = validate::validate(&job);
    assert_eq!(control.verdict, Verdict::Pass, "control: the pinned fixture must pass");
    assert!(control.findings.is_empty());
    assert_eq!(job["inputs"]["spec"]["dimensions"][2]["id"], "hole-diameter");

    let cases: [(&str, &str, fn(&mut Value)); 4] = [
        ("materialGrade removed", "V2", |j| {
            j["inputs"]["spec"].as_object_mut().unwrap().remove("materialGrade").expect("had materialGrade");
        }),
        ("thicknessMm 0", "V3", |j| j["inputs"]["spec"]["thicknessMm"] = json!(0)),
        ("one toleranceText removed", "V4", |j| {
            j["inputs"]["spec"]["dimensions"][0].as_object_mut().unwrap().remove("toleranceText").expect("had toleranceText");
        }),
        ("hole center moved outside stock", "V5", |j| {
            // Same 8 mm diameter, center moved from (30, 40) to (110, 40); the stock is 100 x 80.
            let hole = &mut j["inputs"]["spec"]["dimensions"][2];
            hole["p1"] = json!({"x": 106, "y": 40});
            hole["p2"] = json!({"x": 114, "y": 40});
        }),
    ];

    let mut results = Vec::new();
    for (name, expected_code, mutate) in cases {
        let mut copy = job.clone();
        mutate(&mut copy);
        assert_ne!(copy, job, "{name}: mutation changed nothing");
        let report = validate::validate(&copy);
        assert_eq!(report.verdict, Verdict::Fail, "{name}: expected FAIL");
        let codes: BTreeSet<&str> = report.findings.iter().map(|f| f.code.as_str()).collect();
        assert_eq!(codes, BTreeSet::from([expected_code]), "{name}: findings {:?}", report.findings);
        assert_ne!(report.sha256(), control.sha256());
        results.push(json!({ "case": name, "expectedCode": expected_code, "verdict": report.verdict, "findings": report.findings }));
    }
    json!({ "control": { "verdict": control.verdict, "findings": control.findings }, "cases": results })
}

/// 50 fresh kernels; both realms barrier-released into the claim CAS each time.
pub fn check_single_winner() -> Value {
    let golden_sha = golden_sha256();
    let mut winners = Vec::new();
    let mut wins: BTreeMap<String, usize> = BTreeMap::new();
    for i in 0..RACE_ITERATIONS {
        let kernel = Kernel::loop_a();
        let outcome = kernel.submit(&Spell::validate_bracket(&format!("race-{i}"), 0));
        let envelope = landed(&outcome);
        let won = of_kind(&kernel, AuditKind::ClaimWon);
        let rejected = of_kind(&kernel, AuditKind::ClaimRejected);
        assert_eq!(won.len(), 1, "iteration {i}: claim_won count");
        assert_eq!(rejected.len(), 1, "iteration {i}: claim_rejected count");
        assert_eq!(kernel.executions(), 1, "iteration {i}: execution counter");
        assert_eq!(kernel.landed_count(ENTITY_BRACKET), 1, "iteration {i}: landed count");
        let (winner, loser) = (won[0].agent_id.clone().unwrap(), rejected[0].agent_id.clone().unwrap());
        assert_ne!(winner, loser, "iteration {i}");
        assert_eq!(winner, envelope.sigil.agent_id, "iteration {i}: the claim winner landed");
        assert_eq!((won[0].claim_generation, envelope.sigil.claim_generation), (Some(1), 1));
        assert_eq!(rejected[0].detail["rejection"]["code"], "CLAIM_LOST");
        assert_eq!(envelope.core.sha256(), golden_sha, "iteration {i}");

        // Isolated workspaces: each realm reads only its own.
        assert!(matches!(kernel.read_workspace(&loser, &winner), Err(Rejection::WorkspaceAccessDenied { .. })));
        assert!(matches!(kernel.read_workspace(&winner, &loser), Err(Rejection::WorkspaceAccessDenied { .. })));
        assert_eq!(kernel.read_workspace(&winner, &winner).unwrap().core_sha256.as_deref(), Some(golden_sha.as_str()));
        assert!(!kernel.read_workspace(&loser, &loser).unwrap().holds_input);

        *wins.entry(envelope.sigil.realm.clone()).or_default() += 1;
        winners.push(envelope.sigil.realm.clone());
    }
    json!({
        "iterations": RACE_ITERATIONS,
        "claimWonPerIteration": 1,
        "claimRejectedPerIteration": 1,
        "executionsPerIteration": 1,
        "winnerRealmPerIteration": winners,
        "winsByRealm": wins,
    })
}

/// audit_committed seq < seq at which the report first becomes readable; reads
/// before the audit commit (and while staged) return nothing; an unaudited
/// envelope in shared memory is never returned.
pub fn check_audit_before_visibility() -> Value {
    let kernel = Arc::new(Kernel::loop_a());
    let pauser = Pauser::install(&kernel, vec![(Checkpoint::AfterValidate, 1), (Checkpoint::BeforeLand, 1)]);

    // A reader polling shared memory the whole time.
    let done = Arc::new(AtomicBool::new(false));
    let poller = {
        let (kernel, done) = (kernel.clone(), done.clone());
        std::thread::spawn(move || loop {
            let finished = done.load(Ordering::SeqCst);
            if let Some(envelope) = kernel.read_report(ENTITY_BRACKET) {
                return Some((kernel.audit().head(), envelope));
            }
            if finished {
                return None;
            }
            std::thread::yield_now();
        })
    };
    let submitter = {
        let kernel = kernel.clone();
        std::thread::spawn(move || kernel.submit(&Spell::validate_bracket("visibility-1", 0)))
    };

    // Paused after the tool ran, before the audit commit.
    assert_eq!(pauser.wait().0, Checkpoint::AfterValidate);
    assert_eq!(kernel.audit().count(AuditKind::AuditCommitted), 0);
    let read_before_commit = kernel.read_report(ENTITY_BRACKET);
    assert!(read_before_commit.is_none(), "read before audit commit returned a report");
    assert_eq!(kernel.slot_state(ENTITY_BRACKET), SlotState::Empty);
    pauser.resume();

    // Paused after the audit commit with the envelope staged, before landing.
    assert_eq!(pauser.wait().0, Checkpoint::BeforeLand);
    assert_eq!(kernel.audit().count(AuditKind::AuditCommitted), 1);
    assert_eq!(kernel.audit().count(AuditKind::Landed), 0);
    assert_eq!(kernel.slot_state(ENTITY_BRACKET), SlotState::Pending);
    assert!(kernel.read_report(ENTITY_BRACKET).is_none(), "staged envelope was readable");
    pauser.resume();

    let outcome = submitter.join().unwrap();
    done.store(true, Ordering::SeqCst);
    let (observed_head, observed) = poller.join().unwrap().expect("report never became readable");
    let envelope = landed(&outcome);
    assert_eq!(&observed, envelope);

    let committed_seq = envelope.audit_seq;
    let readable_seq = kernel.visible_at_seq(ENTITY_BRACKET).unwrap();
    assert_eq!(kernel.audit().get(committed_seq).unwrap().kind, AuditKind::AuditCommitted);
    assert_eq!(kernel.audit().get(readable_seq).unwrap().kind, AuditKind::Landed);
    assert!(committed_seq < readable_seq, "audit_committed {committed_seq} not before readable {readable_seq}");
    assert!(readable_seq <= observed_head, "poller saw the report before its landed record");

    // The read path itself requires the audit records: forged envelopes are refused.
    let forged = Kernel::loop_a();
    forged.inject_unaudited_report(ENTITY_BRACKET, envelope.clone(), 2);
    assert!(forged.read_report(ENTITY_BRACKET).is_none(), "unaudited envelope was readable");
    forged.submit(&Spell::validate_bracket("", 0)); // audit seq 1 spell_received, 2 rejection_recorded
    let mut wrong_kind = envelope.clone();
    wrong_kind.audit_seq = 1;
    forged.inject_unaudited_report(ENTITY_BRACKET, wrong_kind, 2);
    assert!(forged.read_report(ENTITY_BRACKET).is_none(), "envelope pointing at a non-audit_committed record was readable");

    json!({
        "auditCommittedSeq": committed_seq,
        "readableAtSeq": readable_seq,
        "pollerFirstSawReportAtAuditHead": observed_head,
        "readBeforeAuditCommit": read_before_commit,
        "readWhileStaged": Value::Null,
        "unauditedInjectionRead": Value::Null,
        "auditKinds": kind_names(&kernel.audit().kinds()),
    })
}

/// Pause the winner between claim and landing (at each checkpoint), revoke it,
/// and check no partial state is ever readable and the other realm lands the golden core.
pub fn check_kill_switch_no_partial_state() -> Value {
    let golden_sha = golden_sha256();
    let mut runs = Vec::new();
    for at in Checkpoint::ALL {
        let kernel = Arc::new(Kernel::loop_a());
        let pauser = Pauser::install(&kernel, vec![(at, 1), (Checkpoint::AfterClaim, 2)]);
        let submitter = {
            let kernel = kernel.clone();
            std::thread::spawn(move || kernel.submit(&Spell::validate_bracket("kill-1", 0)))
        };

        // The winner is paused after its claim, before landing.
        let (paused_at, winner, generation) = pauser.wait();
        assert_eq!((paused_at, generation), (at, 1));
        assert!(kernel.read_report(ENTITY_BRACKET).is_none(), "{at:?}: report readable during the pause");
        let staged = kernel.slot_state(ENTITY_BRACKET);
        let expected_staged = if at == Checkpoint::BeforeLand { SlotState::Pending } else { SlotState::Empty };
        assert_eq!(staged, expected_staged, "{at:?}");

        kernel.revoke(&winner).expect("revoke the paused winner");
        assert!(kernel.read_report(ENTITY_BRACKET).is_none(), "{at:?}: report readable after revoke");
        pauser.resume();

        // The other realm claims at generation 2; pause it to inspect the post-abort state.
        let (paused_at, second, generation) = pauser.wait();
        assert_eq!((paused_at, generation), (Checkpoint::AfterClaim, 2));
        assert_ne!(second, winner);
        assert!(kernel.read_report(ENTITY_BRACKET).is_none(), "{at:?}: report readable after the abort");
        assert_eq!(kernel.slot_state(ENTITY_BRACKET), SlotState::Empty, "{at:?}: staged state survived the abort");
        let revoked_ws = kernel.read_workspace(&winner, &winner).unwrap();
        assert!(!revoked_ws.holds_input && revoked_ws.core_sha256.is_none(), "{at:?}: revoked workspace not cleared");
        assert_eq!(kernel.landed_count(ENTITY_BRACKET), 0);
        assert_eq!(kernel.entity_version(ENTITY_BRACKET), Some(0));
        pauser.resume();

        let outcome = submitter.join().unwrap();
        let envelope = landed(&outcome);
        assert_eq!((envelope.sigil.agent_id.as_str(), envelope.sigil.claim_generation), (second.as_str(), 2));
        assert_eq!(envelope.core.sha256(), golden_sha, "{at:?}: final hash");
        assert_eq!(kernel.read_report(ENTITY_BRACKET).unwrap().core.sha256(), golden_sha);
        assert_eq!(kernel.landed_count(ENTITY_BRACKET), 1, "{at:?}: landed reports");
        assert_eq!(kernel.audit().count(AuditKind::Landed), 1);
        assert_eq!(kernel.entity_version(ENTITY_BRACKET), Some(1));

        // Audit order: claim_won < revoked < aborted < second claim_won.
        let claim_won = one(&kernel, AuditKind::ClaimWon, &winner, 1).seq;
        let revoked = one(&kernel, AuditKind::Revoked, &winner, 1).seq;
        let aborted = one(&kernel, AuditKind::Aborted, &winner, 1).seq;
        let reclaimed = one(&kernel, AuditKind::ClaimWon, &second, 2).seq;
        assert!(claim_won < revoked && revoked < aborted && aborted < reclaimed, "{at:?}: audit order");

        let mut expected = vec!["spell_received", "claim_won", "claim_rejected"];
        expected.extend(match at {
            Checkpoint::AfterClaim => vec![],
            Checkpoint::AfterValidate => vec!["validated"],
            Checkpoint::BeforeLand => vec!["validated", "audit_committed"],
        });
        expected.extend(["revoked", "aborted", "claim_won", "validated", "audit_committed", "landed"]);
        let kinds = kind_names(&kernel.audit().kinds());
        assert_eq!(kinds, expected, "{at:?}: audit sequence");

        runs.push(json!({
            "pausedAt": at,
            "revokedAgent": winner,
            "landedBy": second,
            "landedClaimGeneration": envelope.sigil.claim_generation,
            "stagedDuringPause": format!("{staged:?}"),
            "seq": { "claimWon": claim_won, "revoked": revoked, "aborted": aborted, "reclaimed": reclaimed },
            "auditKinds": kinds,
            "landedSha256": envelope.core.sha256(),
            "landedReports": 1,
            "audit": kernel.audit().entries(),
        }));
    }
    json!({ "runs": runs })
}

/// Unknown spell, empty/missing idempotencyKey and stale expectedVersion are
/// rejected fail-closed with a recorded rejection and no state change.
pub fn check_malformed_spell_rejected() -> Value {
    let kernel = Kernel::loop_a();
    let mut unknown = Spell::validate_bracket("bad-unknown", 0);
    unknown.spell_name = "validate_brackets".into();
    let mut missing_key = serde_json::to_value(Spell::validate_bracket("x", 0)).unwrap();
    missing_key.as_object_mut().unwrap().remove("idempotencyKey");

    let cases: Vec<(&str, Box<dyn Fn() -> Outcome + '_>, Rejection)> = vec![
        (
            "unknown spell",
            Box::new(|| kernel.submit(&unknown)),
            Rejection::UnknownSpell { spell_name: "validate_brackets".into() },
        ),
        ("empty idempotencyKey", Box::new(|| kernel.submit(&Spell::validate_bracket("", 0))), Rejection::MissingIdempotencyKey),
        ("blank idempotencyKey", Box::new(|| kernel.submit(&Spell::validate_bracket("   ", 0))), Rejection::MissingIdempotencyKey),
        ("missing idempotencyKey", Box::new(|| kernel.submit_json(&missing_key)), Rejection::MissingIdempotencyKey),
        (
            "stale expectedVersion",
            Box::new(|| kernel.submit(&Spell::validate_bracket("bad-stale", 3))),
            Rejection::StaleVersion { expected: 3, current: 0 },
        ),
    ];

    let mut results = Vec::new();
    for (name, submit, expected) in &cases {
        let before = kernel.audit().head();
        let outcome = submit();
        assert_eq!(outcome.rejection(), Some(expected), "{name}");
        let Outcome::Rejected { audit_seq, .. } = outcome else { unreachable!() };
        let record = kernel.audit().get(audit_seq).unwrap();
        assert_eq!(record.kind, AuditKind::RejectionRecorded, "{name}");
        assert_eq!(record.detail["rejection"], serde_json::to_value(expected).unwrap(), "{name}");
        let new: Vec<AuditKind> = kernel.audit().kinds()[before as usize..].to_vec();
        assert_eq!(kind_names(&new), ["spell_received", "rejection_recorded"], "{name}");
        assert_eq!(kernel.entity_version(ENTITY_BRACKET), Some(0), "{name}: version changed");
        assert_eq!(kernel.executions(), 0, "{name}: executed");
        assert_eq!(kernel.landed_count(ENTITY_BRACKET), 0, "{name}: landed");
        assert_eq!(kernel.audit().count(AuditKind::ClaimWon), 0, "{name}: claimed");
        assert!(kernel.read_report(ENTITY_BRACKET).is_none());
        results.push(json!({ "case": name, "rejection": expected, "auditSeq": audit_seq, "entityVersion": 0 }));
    }

    // Stale after a real landing: version 1 stays 1, still one landed report.
    landed(&kernel.submit(&Spell::validate_bracket("good-1", 0)));
    let stale = kernel.submit(&Spell::validate_bracket("bad-stale-2", 0));
    assert_eq!(stale.rejection(), Some(&Rejection::StaleVersion { expected: 0, current: 1 }));
    assert_eq!(kernel.entity_version(ENTITY_BRACKET), Some(1));
    assert_eq!((kernel.landed_count(ENTITY_BRACKET), kernel.executions()), (1, 1));
    results.push(json!({ "case": "stale expectedVersion after landing", "rejection": stale.rejection(), "entityVersion": 1 }));

    json!({ "cases": results, "auditKinds": kind_names(&kernel.audit().kinds()) })
}

/// Replaying the landed spell's idempotencyKey returns the original outcome:
/// nothing re-executes, nothing re-lands.
pub fn check_idempotent_replay_no_double_land() -> Value {
    let kernel = Kernel::loop_a();
    let spell = Spell::validate_bracket("replay-1", 0);
    let first = kernel.submit(&spell);
    landed(&first);
    let head = kernel.audit().head();

    let replay = kernel.submit(&spell);
    assert_eq!(replay, first, "replay returned a different outcome");
    // Same key with a different (now current) expectedVersion: still the original outcome.
    let replay_new_body = kernel.submit(&Spell::validate_bracket("replay-1", 1));
    assert_eq!(replay_new_body, first);

    let new: Vec<AuditKind> = kernel.audit().kinds()[head as usize..].to_vec();
    assert_eq!(kind_names(&new), ["spell_received", "spell_received"], "a replay did more than record its receipt");
    assert_eq!(kernel.landed_count(ENTITY_BRACKET), 1);
    assert_eq!(kernel.audit().count(AuditKind::Landed), 1);
    assert_eq!(kernel.audit().count(AuditKind::ClaimWon), 1);
    assert_eq!(kernel.executions(), 1);
    assert_eq!(kernel.entity_version(ENTITY_BRACKET), Some(1));
    assert_eq!(kernel.read_report(ENTITY_BRACKET).as_ref(), first.envelope());

    json!({ "replays": 2, "landedCount": 1, "landedAuditEntries": 1, "executions": 1, "auditKinds": kind_names(&kernel.audit().kinds()) })
}

/// Two full fresh runs: byte-identical canonical cores, identical hashes,
/// identical audit entry-type sequences.
pub fn check_deterministic_repeat() -> Value {
    let run = || {
        let kernel = Kernel::loop_a();
        let outcome = kernel.submit(&Spell::validate_bracket("det-1", 0));
        let envelope = landed(&outcome).clone();
        (envelope.core.canonical_bytes(), envelope.core.sha256(), kernel.audit().kinds())
    };
    let (bytes_a, sha_a, kinds_a) = run();
    let (bytes_b, sha_b, kinds_b) = run();
    assert_eq!(bytes_a, bytes_b, "canonical cores differ");
    assert_eq!(sha_a, sha_b);
    assert_eq!(kinds_a, kinds_b);
    assert_eq!(sha_a, golden_sha256());
    assert_eq!(kind_names(&kinds_a), ["spell_received", "claim_won", "claim_rejected", "validated", "audit_committed", "landed"]);
    json!({
        "canonicalCore": String::from_utf8(bytes_a).unwrap(),
        "sha256": [sha_a, sha_b],
        "auditKinds": kind_names(&kinds_a),
    })
}
