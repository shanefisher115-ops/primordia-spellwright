//! `mcp.manufactor.validate`: the deterministic Loop A validator.
//!
//! Pure function of the parsed job JSON: no model calls, no clock, no I/O, no
//! identity. It returns the canonical core report
//! `{ jobId, inputSha256, findings, verdict }`, whose canonical bytes (see
//! `canonical.rs`) are what Loop A hashes.

use super::canonical::{canonical_bytes, canonical_sha256, sha256_hex};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Grimoire name of the tool.
pub const TOOL_NAME: &str = "mcp.manufactor.validate";
/// V6: a dimension's endpoint span must match its value within this.
pub const SPAN_TOLERANCE: f64 = 1e-6;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Finding {
    pub code: String,
    pub path: String,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Verdict {
    Pass,
    Fail,
}

/// The canonical core report. Carries no timestamp, agent identity or realm
/// name: identity lives in the envelope around it and is never hashed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreReport {
    pub job_id: String,
    /// SHA-256 of the canonical serialization of the parsed input JSON
    /// (never of the raw file bytes, which differ by line endings per platform).
    pub input_sha256: String,
    /// Sorted by (code, path), then message, so the order is total.
    pub findings: Vec<Finding>,
    pub verdict: Verdict,
}

impl CoreReport {
    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).expect("core report serializes")
    }

    /// The bytes Loop A hashes.
    pub fn canonical_bytes(&self) -> Vec<u8> {
        canonical_bytes(&self.to_value())
    }

    pub fn sha256(&self) -> String {
        sha256_hex(&self.canonical_bytes())
    }
}

/// Runs checks V1-V6 on a parsed job and returns the canonical core report.
pub fn validate(job: &Value) -> CoreReport {
    let mut findings = Vec::new();
    let mut add = |code: &str, path: String, message: String| {
        findings.push(Finding { code: code.into(), path, message });
    };
    let spec = at(job, &["inputs", "spec"]);
    let spec_field = |name: &str| spec.and_then(|s| s.get(name));

    // V1: schemaVersion == "1.0" and jobId non-empty.
    if job.get("schemaVersion").and_then(Value::as_str) != Some("1.0") {
        add("V1", "schemaVersion".into(), format!("schemaVersion must be \"1.0\" (found {})", show(job.get("schemaVersion"))));
    }
    if !non_empty(job.get("jobId")) {
        add("V1", "jobId".into(), format!("jobId must be a non-empty string (found {})", show(job.get("jobId"))));
    }

    // V2: inputs.spec.materialGrade non-empty.
    if !non_empty(spec_field("materialGrade")) {
        add(
            "V2",
            "inputs.spec.materialGrade".into(),
            format!("materialGrade must be a non-empty string (found {})", show(spec_field("materialGrade"))),
        );
    }

    // V3: thicknessMm > 0 and equal to stockDimensionsMm.thicknessMm.
    let stock = spec_field("stockDimensionsMm");
    let stock_num = |name: &str| stock.and_then(|s| s.get(name)).and_then(Value::as_f64);
    match spec_field("thicknessMm").and_then(Value::as_f64) {
        None => add(
            "V3",
            "inputs.spec.thicknessMm".into(),
            format!("thicknessMm must be a number (found {})", show(spec_field("thicknessMm"))),
        ),
        Some(t) => {
            if !(t > 0.0) {
                add("V3", "inputs.spec.thicknessMm".into(), format!("thicknessMm must be > 0 (found {t})"));
            }
            match stock_num("thicknessMm") {
                None => add(
                    "V3",
                    "inputs.spec.stockDimensionsMm.thicknessMm".into(),
                    "stockDimensionsMm.thicknessMm must be a number".into(),
                ),
                Some(s) if s != t => add(
                    "V3",
                    "inputs.spec.thicknessMm".into(),
                    format!("thicknessMm {t} does not equal stockDimensionsMm.thicknessMm {s}"),
                ),
                Some(_) => {}
            }
        }
    }

    // V4-V6 walk dimensions[].
    match spec_field("dimensions").and_then(Value::as_array) {
        None => add("V4", "inputs.spec.dimensions".into(), "dimensions must be an array".into()),
        Some(dims) => {
            let width = stock_num("widthMm");
            let height = stock_num("heightMm");
            for (i, dim) in dims.iter().enumerate() {
                let base = format!("inputs.spec.dimensions[{i}]");
                let kind = dim.get("type").and_then(Value::as_str);
                let value = dim.get("value").and_then(Value::as_f64);
                let p1 = point(dim.get("p1"));
                let p2 = point(dim.get("p2"));

                // V4: non-empty toleranceText.
                if !non_empty(dim.get("toleranceText")) {
                    add("V4", format!("{base}.toleranceText"), "toleranceText must be a non-empty string".into());
                }

                // V5: diameter > 0, <= min(stock width, height), hole inside the stock.
                if kind == Some("diameter") {
                    check_diameter(&base, value, p1, p2, width, height, &mut add);
                }

                // V6: endpoint span matches value.
                check_span(&base, kind, value, p1, p2, &mut add);
            }
        }
    }

    findings.sort();
    let verdict = if findings.is_empty() { Verdict::Pass } else { Verdict::Fail };
    CoreReport {
        job_id: job.get("jobId").and_then(Value::as_str).unwrap_or("").to_string(),
        input_sha256: canonical_sha256(job),
        findings,
        verdict,
    }
}

fn check_diameter(
    base: &str,
    value: Option<f64>,
    p1: Option<(f64, f64)>,
    p2: Option<(f64, f64)>,
    width: Option<f64>,
    height: Option<f64>,
    add: &mut impl FnMut(&str, String, String),
) {
    let Some(d) = value else {
        add("V5", format!("{base}.value"), "diameter value must be a number".into());
        return;
    };
    if !(d > 0.0) {
        add("V5", format!("{base}.value"), format!("diameter {d} must be > 0"));
    }
    let (Some(w), Some(h)) = (width, height) else {
        add("V5", base.to_string(), "stockDimensionsMm.widthMm and heightMm must be numbers to check a diameter".into());
        return;
    };
    if !(d <= w.min(h)) {
        add("V5", format!("{base}.value"), format!("diameter {d} exceeds min(stock width {w}, height {h})"));
    }
    let (Some((x1, y1)), Some((x2, y2))) = (p1, p2) else {
        add("V5", base.to_string(), "diameter p1 and p2 must be points {x, y}".into());
        return;
    };
    let (cx, cy, r) = ((x1 + x2) / 2.0, (y1 + y2) / 2.0, d / 2.0);
    let inside = cx - r >= 0.0 && cx + r <= w && cy - r >= 0.0 && cy + r <= h;
    if !inside {
        add(
            "V5",
            base.to_string(),
            format!("hole centered ({cx}, {cy}) with radius {r} extends outside stock [0,{w}] x [0,{h}]"),
        );
    }
}

fn check_span(
    base: &str,
    kind: Option<&str>,
    value: Option<f64>,
    p1: Option<(f64, f64)>,
    p2: Option<(f64, f64)>,
    add: &mut impl FnMut(&str, String, String),
) {
    let (Some(v), Some((x1, y1)), Some((x2, y2))) = (value, p1, p2) else {
        add("V6", base.to_string(), "value, p1 and p2 are required to check the span".into());
        return;
    };
    let span = match kind {
        Some("linear-horizontal") => x2 - x1,
        Some("linear-vertical") => y2 - y1,
        Some("diameter") => (x2 - x1).hypot(y2 - y1),
        other => {
            add("V6", format!("{base}.type"), format!("unknown dimension type {}", show(other.map(|s| Value::from(s)).as_ref())));
            return;
        }
    };
    let diff = (span - v).abs();
    if !(diff <= SPAN_TOLERANCE) {
        add("V6", base.to_string(), format!("endpoint span {span} does not match value {v} (|diff| {diff} > {SPAN_TOLERANCE})"));
    }
}

fn at<'a>(v: &'a Value, path: &[&str]) -> Option<&'a Value> {
    path.iter().try_fold(v, |cur, key| cur.get(key))
}

/// Non-empty after trimming whitespace: a blank string counts as empty.
fn non_empty(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::String(s)) if !s.trim().is_empty())
}

fn point(v: Option<&Value>) -> Option<(f64, f64)> {
    let v = v?;
    Some((v.get("x")?.as_f64()?, v.get("y")?.as_f64()?))
}

fn show(v: Option<&Value>) -> String {
    match v {
        None => "missing".into(),
        Some(v) => String::from_utf8(canonical_bytes(v)).expect("canonical JSON is UTF-8"),
    }
}
