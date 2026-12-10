//! Loop A: one governed validation loop, proven end to end.
//!
//! A `validate_bracket` spell is routed (fail closed), raced for by two realm
//! agents through one atomic claim, executed by the winner with the
//! deterministic `mcp.manufactor.validate` tool, audited before it becomes
//! visible, and landed once. See docs/loop-a.md for what this does and does
//! not prove, and tests/loop_a.rs for the proof.

pub mod canonical;
pub mod kernel;
pub mod validate;

use serde_json::Value;
use std::path::PathBuf;

/// The pinned fixture (see fixtures/BENCH-BRACKET-001.provenance.json).
pub const FIXTURE_ID: &str = "BENCH-BRACKET-001";
/// Git blob SHA of the fixture: its canonical file identity.
pub const FIXTURE_GIT_BLOB: &str = "1691d332b0d2317291e76199a4106c7af76f9a29";
/// SHA-256 of the fixture's raw bytes as pinned (LF line endings, 9024 bytes).
pub const FIXTURE_RAW_SHA256: &str = "e603f2bda5f75eb03c6f0b6be985f15099e4eb2cd6cceac4c93d25899d055a92";
/// SHA-256 of the same content rendered with CRLF line endings (9379 bytes):
/// the owner's Windows copy. Same git blob, same parsed JSON.
pub const FIXTURE_RAW_SHA256_CRLF: &str = "292bcf7043777f6affe040adff02ad7a2e1bdfed25f25a7bd865ab09309e26f1";

pub fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures")
}

pub fn fixture_path() -> PathBuf {
    fixtures_dir().join(format!("{FIXTURE_ID}.json"))
}

pub fn provenance_path() -> PathBuf {
    fixtures_dir().join(format!("{FIXTURE_ID}.provenance.json"))
}

pub fn golden_path() -> PathBuf {
    fixtures_dir().join(format!("{FIXTURE_ID}.golden.json"))
}

/// Raw bytes and parsed JSON of the pinned fixture.
pub fn load_fixture() -> Result<(Vec<u8>, Value), String> {
    let path = fixture_path();
    let raw = std::fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let job = serde_json::from_slice(&raw).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok((raw, job))
}
