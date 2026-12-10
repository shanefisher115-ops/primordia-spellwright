//! Loop A golden hash: runs `mcp.manufactor.validate` DIRECTLY on the pinned
//! fixture (no spell, no kernel, no realms) and records the canonical core
//! report and its SHA-256 in fixtures/BENCH-BRACKET-001.golden.json.
//!
//!   cargo run --example loop_a_golden            # write if absent, else verify (exit 1 on mismatch)
//!   cargo run --example loop_a_golden -- --write # overwrite

use primordia_spellwright::loop_a::{self, canonical, validate};
use serde_json::json;
use std::process::ExitCode;

fn main() -> ExitCode {
    let write = std::env::args().any(|a| a == "--write");
    let (raw, job) = match loop_a::load_fixture() {
        Ok(f) => f,
        Err(e) => {
            eprintln!("fixture unreadable: {e}");
            return ExitCode::FAILURE;
        }
    };
    let raw_sha256 = canonical::sha256_hex(&raw);
    if raw_sha256 != loop_a::FIXTURE_RAW_SHA256 && raw_sha256 != loop_a::FIXTURE_RAW_SHA256_CRLF {
        eprintln!("fixture raw sha256 {raw_sha256} matches neither pinned rendering; refusing to make a golden");
        return ExitCode::FAILURE;
    }

    let core = validate::validate(&job);
    let canonical_core = String::from_utf8(core.canonical_bytes()).expect("canonical JSON is UTF-8");
    let golden = json!({
        "fixtureId": loop_a::FIXTURE_ID,
        "method": "mcp.manufactor.validate run directly on the parsed fixture: no spell, no kernel, no realms",
        "rawFileSha256": raw_sha256,
        "inputSha256": core.input_sha256,
        "core": core.to_value(),
        "canonicalCore": canonical_core,
        "sha256": core.sha256(),
    });
    let text = serde_json::to_string_pretty(&golden).expect("golden serializes") + "\n";

    let path = loop_a::golden_path();
    match std::fs::read_to_string(&path) {
        Ok(existing) if !write => {
            let old: serde_json::Value = serde_json::from_str(&existing).unwrap_or_default();
            if old["sha256"] == golden["sha256"] && old["inputSha256"] == golden["inputSha256"] {
                println!("golden verified: sha256 {} inputSha256 {}", golden["sha256"], golden["inputSha256"]);
                ExitCode::SUCCESS
            } else {
                eprintln!(
                    "golden MISMATCH: committed sha256 {} inputSha256 {}, this run sha256 {} inputSha256 {}",
                    old["sha256"], old["inputSha256"], golden["sha256"], golden["inputSha256"]
                );
                ExitCode::FAILURE
            }
        }
        _ => {
            std::fs::write(&path, text).expect("write golden");
            println!("golden written to {}: sha256 {} inputSha256 {}", path.display(), golden["sha256"], golden["inputSha256"]);
            ExitCode::SUCCESS
        }
    }
}
