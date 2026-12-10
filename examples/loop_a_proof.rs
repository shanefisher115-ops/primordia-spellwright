//! Loop A proof run: drives the governed loop end to end and writes the
//! evidence pack to evidence/loop-a/.
//!
//!   cargo run --example loop_a_proof
//!
//! Files written:
//!   provenance.json     byte copy of fixtures/BENCH-BRACKET-001.provenance.json
//!   golden.json         byte copy of fixtures/BENCH-BRACKET-001.golden.json (re-verified by a direct tool run)
//!   landed-report.json  the landed envelope (core + sigil + auditSeq) of one governed run, with its hash
//!   audit.jsonl         that run's audit log, one canonical-JSON record per line
//!   summary.json        hashes side by side, race iterations, and the eight named checks
//!   checks.json         everything each check observed (race winners, kill-switch audits, ...)
//!
//! The eight checks are the `check_*` functions of tests/loop_a.rs, compiled in
//! here unchanged, so this run and `cargo test --test loop_a` execute the same code.

#[path = "../tests/loop_a.rs"]
#[allow(dead_code)]
mod loop_a_tests;

use primordia_spellwright::loop_a::kernel::{Kernel, Spell, ENTITY_BRACKET};
use primordia_spellwright::loop_a::{self, canonical, validate};
use serde_json::{json, Value};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::process::ExitCode;

fn write_json(dir: &Path, name: &str, value: &Value) {
    let text = serde_json::to_string_pretty(value).expect("serializes") + "\n";
    std::fs::write(dir.join(name), text).unwrap_or_else(|e| panic!("write {name}: {e}"));
}

fn main() -> ExitCode {
    let out = Path::new(env!("CARGO_MANIFEST_DIR")).join("evidence").join("loop-a");
    std::fs::create_dir_all(&out).expect("create evidence/loop-a");

    // Provenance and golden: byte copies of the committed fixtures files.
    std::fs::copy(loop_a::provenance_path(), out.join("provenance.json")).expect("copy provenance");
    std::fs::copy(loop_a::golden_path(), out.join("golden.json")).expect("copy golden");
    let golden = loop_a_tests::golden();
    let golden_sha = golden["sha256"].as_str().expect("golden sha256").to_string();
    let (raw, job) = loop_a::load_fixture().expect("fixture");
    let direct_sha = validate::validate(&job).sha256();

    // One governed run, end to end.
    let kernel = Kernel::loop_a();
    let outcome = kernel.submit(&Spell::validate_bracket("loop-a-proof-1", 0));
    let Some(envelope) = outcome.envelope() else {
        eprintln!("the governed run did not land: {outcome:?}");
        return ExitCode::FAILURE;
    };
    let landed_sha = envelope.core.sha256();
    let read_back = kernel.read_report(ENTITY_BRACKET);
    write_json(
        &out,
        "landed-report.json",
        &json!({
            "envelope": envelope,
            "coreSha256": landed_sha,
            "canonicalCore": String::from_utf8(envelope.core.canonical_bytes()).unwrap(),
            "auditCommittedSeq": envelope.audit_seq,
            "landedSeq": kernel.visible_at_seq(ENTITY_BRACKET),
            "readBackEqualsLanded": read_back.as_ref() == Some(envelope),
        }),
    );
    let mut audit = String::new();
    for entry in kernel.audit().entries() {
        audit.push_str(&String::from_utf8(canonical::canonical_bytes(&serde_json::to_value(entry).unwrap())).unwrap());
        audit.push('\n');
    }
    std::fs::write(out.join("audit.jsonl"), audit).expect("write audit.jsonl");

    // The eight named checks, in-process.
    let mut tests = Vec::new();
    let mut details = serde_json::Map::new();
    for (name, check) in loop_a_tests::CHECKS {
        match catch_unwind(AssertUnwindSafe(check)) {
            Ok(detail) => {
                tests.push(json!({ "name": name, "result": "pass" }));
                details.insert(name.to_string(), detail);
            }
            Err(panic) => {
                let message = panic
                    .downcast_ref::<String>()
                    .cloned()
                    .or_else(|| panic.downcast_ref::<&str>().map(|s| s.to_string()))
                    .unwrap_or_else(|| "panicked".into());
                tests.push(json!({ "name": name, "result": "fail", "error": message }));
            }
        }
    }
    write_json(&out, "checks.json", &Value::Object(details));

    let hashes_equal = landed_sha == golden_sha && direct_sha == golden_sha;
    let all_passed = tests.iter().all(|t| t["result"] == "pass");
    write_json(
        &out,
        "summary.json",
        &json!({
            "fixture": {
                "id": loop_a::FIXTURE_ID,
                "gitBlobSha": loop_a::FIXTURE_GIT_BLOB,
                "rawFileSha256": canonical::sha256_hex(&raw),
            },
            "inputSha256": envelope.core.input_sha256,
            "goldenSha256": golden_sha,
            "directRunSha256": direct_sha,
            "landedSha256": landed_sha,
            "hashesEqual": hashes_equal,
            "raceIterations": loop_a_tests::RACE_ITERATIONS,
            "tests": tests,
            "allChecksPassed": all_passed,
            "replay": ["cargo test --test loop_a", "cargo run --example loop_a_proof"],
        }),
    );

    println!("evidence written to {}", out.display());
    println!("inputSha256  {}", envelope.core.input_sha256);
    println!("goldenSha256 {golden_sha}");
    println!("landedSha256 {landed_sha}");
    for t in &tests {
        println!("{:<34} {}", t["name"].as_str().unwrap(), t["result"].as_str().unwrap());
    }
    if hashes_equal && all_passed {
        ExitCode::SUCCESS
    } else {
        eprintln!("Loop A checks FAILED (hashesEqual={hashes_equal}, allChecksPassed={all_passed})");
        ExitCode::FAILURE
    }
}
