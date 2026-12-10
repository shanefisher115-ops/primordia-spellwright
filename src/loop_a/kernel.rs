//! The Loop A kernel: spell routing, versioned entity state, the atomic claim
//! race between realms, the audit sequencer, and audit-gated shared memory.
//!
//! Life of a spell (see docs/loop-a.md):
//!
//! 1. `spell_received` is recorded for every submission.
//! 2. Routing fails closed: an unknown spell name, a missing or blank
//!    idempotencyKey, an unknown entity or fixture, a proposer other than
//!    "direct" or a stale expectedVersion each record `rejection_recorded` and
//!    change no state. A repeated idempotencyKey returns the first recorded
//!    outcome without executing anything.
//! 3. Every eligible realm gets the spell; their threads are released together
//!    by a barrier and race one compare-and-swap on the claim slot (status,
//!    generation, owner packed in one `AtomicU64`). Exactly one CAS can win.
//!    The kernel records `claim_won`, then `claim_rejected` for each loser.
//! 4. The winner runs `mcp.manufactor.validate` in its private workspace
//!    (`validated`), records `audit_committed` (whose sequence number goes in
//!    the envelope as `auditSeq`), stages the envelope in shared memory as
//!    pending (unreadable), then CASes its claim from CLAIMED to LANDING, bumps
//!    the entity version, records `landed`, and only then makes the envelope
//!    visible. A read returns an envelope only if the `audit_committed` and
//!    `landed` records it points at exist and match it.
//! 5. A revocation CASes the claim from CLAIMED to REVOKING, records
//!    `revoked`, then sets REVOKED. The revoked winner discards its staged
//!    envelope and workspace, records `aborted`, and reopens the slot at
//!    generation + 1 for the realms that are still eligible.

use super::canonical::sha256_hex;
use super::validate::{self, CoreReport, TOOL_NAME};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Barrier, Mutex, MutexGuard};

pub const SPELL_VALIDATE_BRACKET: &str = "validate_bracket";
pub const PROPOSER_DIRECT: &str = "direct";
pub const ENTITY_BRACKET: &str = "BENCH-BRACKET-001";
pub const FIXTURE_BRACKET: &str = "BENCH-BRACKET-001";
pub const AGENT_REALM: (&str, &str) = ("spellwright.agent", "Agent");
pub const DATA_REALM: (&str, &str) = ("spellwright.data", "Data");

/// Spell routing table: spell name -> grimoire tool name.
pub const SPELLS: &[(&str, &str)] = &[(SPELL_VALIDATE_BRACKET, TOOL_NAME)];
/// The kernel's host-side grimoire: tool name -> deterministic implementation.
pub const TOOLS: &[(&str, fn(&Value) -> CoreReport)] = &[(TOOL_NAME, validate::validate)];
/// Fixture ids the kernel will load. A spell never supplies a file path.
pub const FIXTURES: &[&str] = &[FIXTURE_BRACKET];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spell {
    pub spell_name: String,
    pub fixture_id: String,
    pub target_entity: String,
    pub expected_version: u64,
    pub idempotency_key: String,
    pub proposer: String,
}

impl Spell {
    /// A well-formed `validate_bracket` spell against BENCH-BRACKET-001.
    pub fn validate_bracket(idempotency_key: &str, expected_version: u64) -> Self {
        Spell {
            spell_name: SPELL_VALIDATE_BRACKET.into(),
            fixture_id: FIXTURE_BRACKET.into(),
            target_entity: ENTITY_BRACKET.into(),
            expected_version,
            idempotency_key: idempotency_key.into(),
            proposer: PROPOSER_DIRECT.into(),
        }
    }
}

/// Why the kernel refused something. Every rejection is recorded in the audit log.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "SCREAMING_SNAKE_CASE", rename_all_fields = "camelCase")]
pub enum Rejection {
    MalformedSpell { detail: String },
    UnknownSpell { spell_name: String },
    MissingIdempotencyKey,
    DuplicateInFlight,
    UnknownEntity { entity: String },
    EntityBusy { entity: String },
    UnknownFixture { fixture_id: String },
    FixtureUnreadable { detail: String },
    UnknownTool { tool: String },
    UnsupportedProposer { proposer: String },
    StaleVersion { expected: u64, current: u64 },
    ClaimLost { winner: String },
    NoEligibleRealm,
    ClaimInvariant { detail: String },
    UnknownAgent { agent_id: String },
    WorkspaceAccessDenied { requester: String, owner: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sigil {
    pub agent_id: String,
    pub realm: String,
    pub input_version: u64,
    pub proposer: String,
    pub claim_generation: u64,
}

/// What lands in shared memory: the hashed core plus the identity around it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope {
    pub core: CoreReport,
    pub sigil: Sigil,
    pub audit_seq: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum Outcome {
    Landed { envelope: Envelope, landed_seq: u64 },
    Rejected { rejection: Rejection, audit_seq: u64 },
}

impl Outcome {
    pub fn envelope(&self) -> Option<&Envelope> {
        match self {
            Outcome::Landed { envelope, .. } => Some(envelope),
            Outcome::Rejected { .. } => None,
        }
    }

    pub fn rejection(&self) -> Option<&Rejection> {
        match self {
            Outcome::Rejected { rejection, .. } => Some(rejection),
            Outcome::Landed { .. } => None,
        }
    }
}

// ---------------------------------------------------------------- audit

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditKind {
    SpellReceived,
    ClaimWon,
    ClaimRejected,
    Validated,
    AuditCommitted,
    Landed,
    Revoked,
    Aborted,
    RejectionRecorded,
}

impl AuditKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AuditKind::SpellReceived => "spell_received",
            AuditKind::ClaimWon => "claim_won",
            AuditKind::ClaimRejected => "claim_rejected",
            AuditKind::Validated => "validated",
            AuditKind::AuditCommitted => "audit_committed",
            AuditKind::Landed => "landed",
            AuditKind::Revoked => "revoked",
            AuditKind::Aborted => "aborted",
            AuditKind::RejectionRecorded => "rejection_recorded",
        }
    }
}

/// One audit record. No wall-clock time: order is proven by `seq` alone.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub seq: u64,
    pub kind: AuditKind,
    #[serde(skip_serializing_if = "String::is_empty", default)]
    pub entity: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub idempotency_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub realm: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub claim_generation: Option<u64>,
    pub detail: Value,
}

/// The single audit sequencer: sequence numbers are assigned under one lock,
/// start at 1 and increase by exactly 1 per record.
#[derive(Default)]
pub struct AuditLog {
    entries: Mutex<Vec<AuditEntry>>,
}

struct Event<'a> {
    kind: AuditKind,
    entity: &'a str,
    key: Option<&'a str>,
    agent: Option<&'a Realm>,
    generation: Option<u64>,
    detail: Value,
}

impl AuditLog {
    fn record(&self, e: Event) -> u64 {
        let mut entries = lock(&self.entries);
        let seq = entries.len() as u64 + 1;
        entries.push(AuditEntry {
            seq,
            kind: e.kind,
            entity: e.entity.to_string(),
            idempotency_key: e.key.map(str::to_string),
            agent_id: e.agent.map(|r| r.agent_id.clone()),
            realm: e.agent.map(|r| r.realm.clone()),
            claim_generation: e.generation,
            detail: e.detail,
        });
        seq
    }

    pub fn entries(&self) -> Vec<AuditEntry> {
        lock(&self.entries).clone()
    }

    pub fn kinds(&self) -> Vec<AuditKind> {
        lock(&self.entries).iter().map(|e| e.kind).collect()
    }

    pub fn get(&self, seq: u64) -> Option<AuditEntry> {
        let entries = lock(&self.entries);
        seq.checked_sub(1).and_then(|i| entries.get(i as usize)).cloned()
    }

    /// Highest sequence number assigned so far (0 when empty).
    pub fn head(&self) -> u64 {
        lock(&self.entries).len() as u64
    }

    pub fn count(&self, kind: AuditKind) -> usize {
        lock(&self.entries).iter().filter(|e| e.kind == kind).count()
    }
}

// ---------------------------------------------------------------- claim slot

const OPEN: u64 = 0;
const CLAIMED: u64 = 1;
const LANDING: u64 = 2;
const LANDED: u64 = 3;
const REVOKING: u64 = 4;
const REVOKED: u64 = 5;
const FAILED: u64 = 6;

/// Claim state for one accepted spell: status, generation and owner packed in
/// one atomic word, changed only by compare-and-swap.
pub struct ClaimSlot {
    state: AtomicU64,
}

fn pack(status: u64, generation: u64, owner: u16) -> u64 {
    (generation << 32) | ((owner as u64) << 16) | status
}

fn unpack(word: u64) -> (u64, u64, u16) {
    (word & 0xffff, word >> 32, ((word >> 16) & 0xffff) as u16)
}

impl ClaimSlot {
    fn new() -> Self {
        ClaimSlot { state: AtomicU64::new(pack(OPEN, 1, 0)) }
    }

    fn cas(&self, from: u64, to: u64) -> bool {
        self.state.compare_exchange(from, to, Ordering::AcqRel, Ordering::Acquire).is_ok()
    }

    fn try_claim(&self, generation: u64, owner: u16) -> bool {
        self.cas(pack(OPEN, generation, 0), pack(CLAIMED, generation, owner))
    }

    fn holds(&self, generation: u64, owner: u16) -> bool {
        self.state.load(Ordering::Acquire) == pack(CLAIMED, generation, owner)
    }

    fn load(&self) -> (u64, u64, u16) {
        unpack(self.state.load(Ordering::Acquire))
    }
}

// ---------------------------------------------------------------- realms

/// A realm agent. Its workspace is private: nothing outside the realm reads
/// it, and `Kernel::read_workspace` refuses any requester but the owner.
pub struct Realm {
    index: u16,
    agent_id: String,
    realm: String,
    workspace: Mutex<Workspace>,
}

#[derive(Default)]
struct Workspace {
    input: Option<Value>,
    core: Option<CoreReport>,
}

/// What the owning realm may see of its own workspace.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceView {
    pub agent_id: String,
    pub holds_input: bool,
    pub core_sha256: Option<String>,
}

impl Realm {
    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    pub fn realm(&self) -> &str {
        &self.realm
    }

    fn clear_workspace(&self) {
        *lock(&self.workspace) = Workspace::default();
    }
}

// ---------------------------------------------------------------- shared memory

#[derive(Default)]
struct EntitySlot {
    /// Staged by the claim holder; never returned by a read.
    pending: Option<Envelope>,
    /// Landed envelope and the `landed` audit seq it became readable at.
    visible: Option<(Envelope, u64)>,
}

#[derive(Default)]
struct SharedMemory {
    slots: HashMap<String, EntitySlot>,
    /// Every landing ever made, in order.
    landed: Vec<(String, u64)>,
}

/// What shared memory holds for an entity, for tests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SlotState {
    Empty,
    Pending,
    Visible,
    VisibleAndPending,
}

/// Where the test-only hook can pause the claim holder.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Checkpoint {
    /// Right after `claim_won`, before the tool runs.
    AfterClaim,
    /// After `validated`, before `audit_committed`.
    AfterValidate,
    /// After `audit_committed` and staging, before the landing CAS.
    BeforeLand,
}

impl Checkpoint {
    pub const ALL: [Checkpoint; 3] = [Checkpoint::AfterClaim, Checkpoint::AfterValidate, Checkpoint::BeforeLand];

    pub fn as_str(self) -> &'static str {
        match self {
            Checkpoint::AfterClaim => "after_claim",
            Checkpoint::AfterValidate => "after_validate",
            Checkpoint::BeforeLand => "before_land",
        }
    }
}

/// Test-only hook: called with (checkpoint, agentId, claimGeneration) on the
/// claim holder's thread; it may block to pause the holder.
#[cfg(feature = "loop-a-test-hooks")]
pub type CheckpointHook = Arc<dyn Fn(Checkpoint, &str, u64) + Send + Sync>;

// ---------------------------------------------------------------- kernel

pub struct Kernel {
    audit: AuditLog,
    entities: Mutex<HashMap<String, u64>>,
    shared: Mutex<SharedMemory>,
    /// idempotencyKey -> None while in flight, Some(first outcome) after.
    idempotency: Mutex<HashMap<String, Option<Outcome>>>,
    realms: Vec<Realm>,
    revoked: Mutex<HashSet<String>>,
    /// Claim slot of the spell in flight, per entity.
    active: Mutex<HashMap<String, Arc<ClaimSlot>>>,
    executions: AtomicU64,
    fixture_dir: PathBuf,
    #[cfg(feature = "loop-a-test-hooks")]
    hook: Mutex<Option<CheckpointHook>>,
}

enum Exec {
    Landed(Envelope, u64),
    Aborted,
    Failed(Rejection),
}

impl Kernel {
    /// An empty kernel loading fixtures from `fixture_dir`, with entity
    /// BENCH-BRACKET-001 at version 0 and no realms.
    pub fn new(fixture_dir: PathBuf) -> Self {
        Kernel {
            audit: AuditLog::default(),
            entities: Mutex::new(HashMap::from([(ENTITY_BRACKET.to_string(), 0)])),
            shared: Mutex::new(SharedMemory::default()),
            idempotency: Mutex::new(HashMap::new()),
            realms: Vec::new(),
            revoked: Mutex::new(HashSet::new()),
            active: Mutex::new(HashMap::new()),
            executions: AtomicU64::new(0),
            fixture_dir,
            #[cfg(feature = "loop-a-test-hooks")]
            hook: Mutex::new(None),
        }
    }

    /// The Loop A setup: the repo's fixtures, realms Agent and Data.
    pub fn loop_a() -> Self {
        let mut kernel = Kernel::new(super::fixtures_dir());
        kernel.register_realm(AGENT_REALM.0, AGENT_REALM.1);
        kernel.register_realm(DATA_REALM.0, DATA_REALM.1);
        kernel
    }

    pub fn register_realm(&mut self, agent_id: &str, realm: &str) {
        assert!(self.realms.iter().all(|r| r.agent_id != agent_id), "duplicate agent {agent_id}");
        self.realms.push(Realm {
            index: self.realms.len() as u16 + 1,
            agent_id: agent_id.into(),
            realm: realm.into(),
            workspace: Mutex::new(Workspace::default()),
        });
    }

    pub fn realms(&self) -> &[Realm] {
        &self.realms
    }

    pub fn audit(&self) -> &AuditLog {
        &self.audit
    }

    /// How many times a grimoire tool has executed.
    pub fn executions(&self) -> u64 {
        self.executions.load(Ordering::SeqCst)
    }

    pub fn entity_version(&self, entity: &str) -> Option<u64> {
        lock(&self.entities).get(entity).copied()
    }

    /// Submits a typed spell.
    pub fn submit(&self, spell: &Spell) -> Outcome {
        self.receive(&spell.target_entity, non_blank(&spell.idempotency_key), json!({ "spell": spell }));
        self.dispatch(spell)
    }

    /// Submits a spell as raw JSON; missing or mistyped fields fail closed.
    pub fn submit_json(&self, raw: &Value) -> Outcome {
        let entity = raw.get("targetEntity").and_then(Value::as_str).unwrap_or("");
        let key = raw.get("idempotencyKey").and_then(Value::as_str).and_then(non_blank);
        self.receive(entity, key, json!({ "spell": raw }));
        match parse_spell(raw) {
            Ok(spell) => self.dispatch(&spell),
            Err(rejection) => self.reject(entity, key, rejection),
        }
    }

    fn receive(&self, entity: &str, key: Option<&str>, detail: Value) -> u64 {
        self.audit.record(Event { kind: AuditKind::SpellReceived, entity, key, agent: None, generation: None, detail })
    }

    fn reject(&self, entity: &str, key: Option<&str>, rejection: Rejection) -> Outcome {
        let audit_seq = self.audit.record(Event {
            kind: AuditKind::RejectionRecorded,
            entity,
            key,
            agent: None,
            generation: None,
            detail: json!({ "rejection": rejection }),
        });
        Outcome::Rejected { rejection, audit_seq }
    }

    fn dispatch(&self, spell: &Spell) -> Outcome {
        let entity = spell.target_entity.as_str();
        let Some(tool_name) = SPELLS.iter().find(|(name, _)| *name == spell.spell_name).map(|(_, t)| *t) else {
            return self.reject(entity, non_blank(&spell.idempotency_key), Rejection::UnknownSpell { spell_name: spell.spell_name.clone() });
        };
        let Some(key) = non_blank(&spell.idempotency_key) else {
            return self.reject(entity, None, Rejection::MissingIdempotencyKey);
        };
        {
            let mut idem = lock(&self.idempotency);
            match idem.get(key) {
                Some(Some(first)) => return first.clone(),
                Some(None) => {
                    drop(idem);
                    return self.reject(entity, Some(key), Rejection::DuplicateInFlight);
                }
                None => {
                    idem.insert(key.to_string(), None);
                }
            }
        }
        let outcome = self.route(spell, key, tool_name);
        lock(&self.idempotency).insert(key.to_string(), Some(outcome.clone()));
        outcome
    }

    fn route(&self, spell: &Spell, key: &str, tool_name: &str) -> Outcome {
        let entity = spell.target_entity.as_str();
        let reject = |r| self.reject(entity, Some(key), r);
        let Some(current) = self.entity_version(entity) else {
            return reject(Rejection::UnknownEntity { entity: entity.into() });
        };
        let Some(tool) = TOOLS.iter().find(|(name, _)| *name == tool_name).map(|(_, f)| *f) else {
            return reject(Rejection::UnknownTool { tool: tool_name.into() });
        };
        if !FIXTURES.contains(&spell.fixture_id.as_str()) {
            return reject(Rejection::UnknownFixture { fixture_id: spell.fixture_id.clone() });
        }
        let job: Value = match std::fs::read(self.fixture_dir.join(format!("{}.json", spell.fixture_id)))
            .map_err(|e| e.to_string())
            .and_then(|raw| serde_json::from_slice(&raw).map_err(|e| e.to_string()))
        {
            Ok(job) => job,
            Err(detail) => return reject(Rejection::FixtureUnreadable { detail }),
        };
        if spell.proposer != PROPOSER_DIRECT {
            return reject(Rejection::UnsupportedProposer { proposer: spell.proposer.clone() });
        }
        if spell.expected_version != current {
            return reject(Rejection::StaleVersion { expected: spell.expected_version, current });
        }
        let slot = Arc::new(ClaimSlot::new());
        {
            let mut active = lock(&self.active);
            if active.contains_key(entity) {
                drop(active);
                return reject(Rejection::EntityBusy { entity: entity.into() });
            }
            active.insert(entity.to_string(), slot.clone());
        }
        let outcome = self.run_rounds(spell, key, tool, &job, current, &slot);
        lock(&self.active).remove(entity);
        outcome
    }

    /// Claim rounds: all eligible realms race; a revoked winner reopens the
    /// slot at the next generation for the realms still eligible.
    fn run_rounds(&self, spell: &Spell, key: &str, tool: fn(&Value) -> CoreReport, job: &Value, input_version: u64, slot: &ClaimSlot) -> Outcome {
        let entity = spell.target_entity.as_str();
        let mut generation = 1;
        loop {
            let contenders: Vec<&Realm> = {
                let revoked = lock(&self.revoked);
                self.realms.iter().filter(|r| !revoked.contains(&r.agent_id)).collect()
            };
            if contenders.is_empty() {
                return self.reject(entity, Some(key), Rejection::NoEligibleRealm);
            }
            let barrier = Barrier::new(contenders.len());
            let won: Vec<bool> = std::thread::scope(|s| {
                let racers: Vec<_> = contenders
                    .iter()
                    .map(|realm| {
                        let barrier = &barrier;
                        s.spawn(move || {
                            barrier.wait();
                            slot.try_claim(generation, realm.index)
                        })
                    })
                    .collect();
                racers.into_iter().map(|t| t.join().expect("realm thread")).collect()
            });
            let winners: Vec<&Realm> = contenders.iter().zip(&won).filter(|(_, w)| **w).map(|(r, _)| *r).collect();
            if winners.len() != 1 {
                return self.reject(
                    entity,
                    Some(key),
                    Rejection::ClaimInvariant { detail: format!("{} winners at generation {generation}", winners.len()) },
                );
            }
            let winner = winners[0];
            self.audit.record(Event {
                kind: AuditKind::ClaimWon,
                entity,
                key: Some(key),
                agent: Some(winner),
                generation: Some(generation),
                detail: json!({ "contenders": contenders.len() }),
            });
            for loser in contenders.iter().filter(|r| r.index != winner.index) {
                self.audit.record(Event {
                    kind: AuditKind::ClaimRejected,
                    entity,
                    key: Some(key),
                    agent: Some(loser),
                    generation: Some(generation),
                    detail: json!({ "rejection": Rejection::ClaimLost { winner: winner.agent_id.clone() } }),
                });
            }
            match self.execute(winner, spell, key, tool, job, input_version, generation, slot) {
                Exec::Landed(envelope, landed_seq) => return Outcome::Landed { envelope, landed_seq },
                Exec::Aborted => generation += 1,
                Exec::Failed(rejection) => return self.reject(entity, Some(key), rejection),
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn execute(
        &self,
        realm: &Realm,
        spell: &Spell,
        key: &str,
        tool: fn(&Value) -> CoreReport,
        job: &Value,
        input_version: u64,
        generation: u64,
        slot: &ClaimSlot,
    ) -> Exec {
        let entity = spell.target_entity.as_str();
        let event = |kind, detail| Event { kind, entity, key: Some(key), agent: Some(realm), generation: Some(generation), detail };

        self.checkpoint(Checkpoint::AfterClaim, realm, generation);
        if !slot.holds(generation, realm.index) {
            return self.abort(realm, entity, key, generation, slot, Checkpoint::AfterClaim);
        }

        // The tool runs inside the realm's private workspace.
        lock(&realm.workspace).input = Some(job.clone());
        self.executions.fetch_add(1, Ordering::SeqCst);
        let core = tool(job);
        let core_sha256 = core.sha256();
        lock(&realm.workspace).core = Some(core.clone());
        self.audit.record(event(
            AuditKind::Validated,
            json!({ "tool": TOOL_NAME, "coreSha256": core_sha256, "verdict": core.verdict, "findings": core.findings.len() }),
        ));

        self.checkpoint(Checkpoint::AfterValidate, realm, generation);
        if !slot.holds(generation, realm.index) {
            return self.abort(realm, entity, key, generation, slot, Checkpoint::AfterValidate);
        }

        // Audit first: the landing's audit record exists before anything is readable.
        let audit_seq = self.audit.record(event(
            AuditKind::AuditCommitted,
            json!({ "coreSha256": core_sha256, "inputVersion": input_version }),
        ));
        let envelope = Envelope {
            core,
            sigil: Sigil {
                agent_id: realm.agent_id.clone(),
                realm: realm.realm.clone(),
                input_version,
                proposer: PROPOSER_DIRECT.into(),
                claim_generation: generation,
            },
            audit_seq,
        };
        lock(&self.shared).slots.entry(entity.to_string()).or_default().pending = Some(envelope.clone());

        self.checkpoint(Checkpoint::BeforeLand, realm, generation);
        // Linearization point: CLAIMED -> LANDING. A revocation that wins this race aborts us.
        if !slot.cas(pack(CLAIMED, generation, realm.index), pack(LANDING, generation, realm.index)) {
            return self.abort(realm, entity, key, generation, slot, Checkpoint::BeforeLand);
        }

        let mut entities = lock(&self.entities);
        let current = entities.get(entity).copied().unwrap_or(u64::MAX);
        if current != input_version {
            drop(entities);
            self.discard(realm, entity);
            self.audit.record(event(AuditKind::Aborted, json!({ "stage": "landing", "reason": "stale entity version", "current": current })));
            slot.cas(pack(LANDING, generation, realm.index), pack(FAILED, generation, realm.index));
            return Exec::Failed(Rejection::StaleVersion { expected: input_version, current });
        }
        entities.insert(entity.to_string(), input_version + 1);
        let landed_seq = self.audit.record(event(
            AuditKind::Landed,
            json!({ "auditSeq": audit_seq, "coreSha256": core_sha256, "entityVersion": input_version + 1 }),
        ));
        {
            let mut shared = lock(&self.shared);
            let s = shared.slots.entry(entity.to_string()).or_default();
            s.pending = None;
            s.visible = Some((envelope.clone(), landed_seq));
            shared.landed.push((entity.to_string(), landed_seq));
        }
        drop(entities);
        slot.cas(pack(LANDING, generation, realm.index), pack(LANDED, generation, realm.index));
        Exec::Landed(envelope, landed_seq)
    }

    /// The claim holder found its claim revoked: drop everything it staged,
    /// record `aborted` (after `revoked`), reopen the slot at generation + 1.
    fn abort(&self, realm: &Realm, entity: &str, key: &str, generation: u64, slot: &ClaimSlot, stage: Checkpoint) -> Exec {
        loop {
            match slot.load() {
                (REVOKING, g, o) if g == generation && o == realm.index => std::thread::yield_now(),
                (REVOKED, g, o) if g == generation && o == realm.index => break,
                other => {
                    return Exec::Failed(Rejection::ClaimInvariant {
                        detail: format!("claim lost without revocation: state {other:?}"),
                    })
                }
            }
        }
        self.discard(realm, entity);
        self.audit.record(Event {
            kind: AuditKind::Aborted,
            entity,
            key: Some(key),
            agent: Some(realm),
            generation: Some(generation),
            detail: json!({ "stage": stage, "reason": "claim revoked" }),
        });
        slot.cas(pack(REVOKED, generation, realm.index), pack(OPEN, generation + 1, 0));
        Exec::Aborted
    }

    fn discard(&self, realm: &Realm, entity: &str) {
        if let Some(s) = lock(&self.shared).slots.get_mut(entity) {
            s.pending = None;
        }
        realm.clear_workspace();
    }

    /// Kill switch: bars the agent from all future claims and revokes the
    /// claim it holds, if any. Fails only for an unknown agent.
    pub fn revoke(&self, agent_id: &str) -> Result<u64, Rejection> {
        let realm = self
            .realms
            .iter()
            .find(|r| r.agent_id == agent_id)
            .ok_or_else(|| Rejection::UnknownAgent { agent_id: agent_id.into() })?;
        lock(&self.revoked).insert(agent_id.to_string());
        let active: Vec<(String, Arc<ClaimSlot>)> = lock(&self.active).iter().map(|(e, s)| (e.clone(), s.clone())).collect();
        for (entity, slot) in active {
            let (status, generation, owner) = slot.load();
            if status == CLAIMED
                && owner == realm.index
                && slot.cas(pack(CLAIMED, generation, owner), pack(REVOKING, generation, owner))
            {
                let seq = self.audit.record(Event {
                    kind: AuditKind::Revoked,
                    entity: &entity,
                    key: None,
                    agent: Some(realm),
                    generation: Some(generation),
                    detail: json!({ "claimRevoked": true }),
                });
                slot.cas(pack(REVOKING, generation, owner), pack(REVOKED, generation, owner));
                return Ok(seq);
            }
        }
        Ok(self.audit.record(Event {
            kind: AuditKind::Revoked,
            entity: "",
            key: None,
            agent: Some(realm),
            generation: None,
            detail: json!({ "claimRevoked": false }),
        }))
    }

    /// The only read path into shared memory. Returns a landed envelope only
    /// when its `audit_committed` record and its `landed` record both exist and
    /// match it; a staged (pending) envelope is never returned.
    pub fn read_report(&self, entity: &str) -> Option<Envelope> {
        let shared = lock(&self.shared);
        let (envelope, landed_seq) = shared.slots.get(entity)?.visible.as_ref()?;
        let core_sha256 = envelope.core.sha256();
        let committed = self.audit.get(envelope.audit_seq)?;
        let committed_ok = committed.kind == AuditKind::AuditCommitted
            && committed.entity == entity
            && committed.agent_id.as_deref() == Some(envelope.sigil.agent_id.as_str())
            && committed.claim_generation == Some(envelope.sigil.claim_generation)
            && committed.detail["coreSha256"] == core_sha256.as_str();
        let landed = self.audit.get(*landed_seq)?;
        let landed_ok = landed.kind == AuditKind::Landed
            && landed.entity == entity
            && landed.detail["auditSeq"] == envelope.audit_seq
            && landed.detail["coreSha256"] == core_sha256.as_str()
            && envelope.audit_seq < *landed_seq;
        (committed_ok && landed_ok).then(|| envelope.clone())
    }

    /// The `landed` audit seq at which the entity's report became readable.
    pub fn visible_at_seq(&self, entity: &str) -> Option<u64> {
        lock(&self.shared).slots.get(entity)?.visible.as_ref().map(|(_, seq)| *seq)
    }

    pub fn slot_state(&self, entity: &str) -> SlotState {
        match lock(&self.shared).slots.get(entity) {
            None => SlotState::Empty,
            Some(s) => match (s.visible.is_some(), s.pending.is_some()) {
                (false, false) => SlotState::Empty,
                (false, true) => SlotState::Pending,
                (true, false) => SlotState::Visible,
                (true, true) => SlotState::VisibleAndPending,
            },
        }
    }

    /// How many reports have ever landed for the entity.
    pub fn landed_count(&self, entity: &str) -> usize {
        lock(&self.shared).landed.iter().filter(|(e, _)| e == entity).count()
    }

    /// A realm's workspace, readable only by that realm's own agent.
    pub fn read_workspace(&self, requester: &str, owner: &str) -> Result<WorkspaceView, Rejection> {
        let realm = self
            .realms
            .iter()
            .find(|r| r.agent_id == owner)
            .ok_or_else(|| Rejection::UnknownAgent { agent_id: owner.into() })?;
        if requester != realm.agent_id {
            return Err(Rejection::WorkspaceAccessDenied { requester: requester.into(), owner: owner.into() });
        }
        let ws = lock(&realm.workspace);
        Ok(WorkspaceView {
            agent_id: realm.agent_id.clone(),
            holds_input: ws.input.is_some(),
            core_sha256: ws.core.as_ref().map(CoreReport::sha256),
        })
    }

    #[cfg(feature = "loop-a-test-hooks")]
    fn checkpoint(&self, at: Checkpoint, realm: &Realm, generation: u64) {
        let hook = lock(&self.hook).clone();
        if let Some(hook) = hook {
            hook(at, &realm.agent_id, generation);
        }
    }

    #[cfg(not(feature = "loop-a-test-hooks"))]
    fn checkpoint(&self, _at: Checkpoint, _realm: &Realm, _generation: u64) {}

    /// Test-only: install (or clear) the checkpoint hook.
    #[cfg(feature = "loop-a-test-hooks")]
    pub fn set_checkpoint_hook(&self, hook: Option<CheckpointHook>) {
        *lock(&self.hook) = hook;
    }

    /// Test-only: put an envelope straight into shared memory as visible,
    /// claiming it became readable at `landed_seq`, with no audit records
    /// written for it. The read path must refuse it.
    #[cfg(feature = "loop-a-test-hooks")]
    pub fn inject_unaudited_report(&self, entity: &str, envelope: Envelope, landed_seq: u64) {
        lock(&self.shared).slots.entry(entity.to_string()).or_default().visible = Some((envelope, landed_seq));
    }
}

fn parse_spell(raw: &Value) -> Result<Spell, Rejection> {
    let text = |field: &str| -> Result<String, Rejection> {
        match raw.get(field) {
            Some(Value::String(s)) => Ok(s.clone()),
            Some(other) => Err(Rejection::MalformedSpell { detail: format!("{field} must be a string, found {other}") }),
            None if field == "idempotencyKey" => Err(Rejection::MissingIdempotencyKey),
            None => Err(Rejection::MalformedSpell { detail: format!("{field} is missing") }),
        }
    };
    let spell_name = text("spellName")?;
    if !SPELLS.iter().any(|(name, _)| *name == spell_name) {
        return Err(Rejection::UnknownSpell { spell_name });
    }
    let idempotency_key = text("idempotencyKey")?;
    if non_blank(&idempotency_key).is_none() {
        return Err(Rejection::MissingIdempotencyKey);
    }
    let expected_version = raw
        .get("expectedVersion")
        .and_then(Value::as_u64)
        .ok_or_else(|| Rejection::MalformedSpell { detail: "expectedVersion must be a non-negative integer".into() })?;
    Ok(Spell {
        spell_name,
        fixture_id: text("fixtureId")?,
        target_entity: text("targetEntity")?,
        expected_version,
        idempotency_key,
        proposer: text("proposer")?,
    })
}

fn non_blank(s: &str) -> Option<&str> {
    (!s.trim().is_empty()).then_some(s)
}

/// Locks, ignoring poisoning: a panicking test thread must not wedge the kernel.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// SHA-256 of raw bytes, re-exported for callers that hash fixture files.
pub fn raw_sha256(bytes: &[u8]) -> String {
    sha256_hex(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claim_word_round_trips() {
        for (status, generation, owner) in [(OPEN, 1, 0), (CLAIMED, 7, 2), (REVOKED, u32::MAX as u64, u16::MAX)] {
            assert_eq!(unpack(pack(status, generation, owner)), (status, generation, owner));
        }
    }

    #[test]
    fn only_one_cas_claims_a_generation() {
        let slot = ClaimSlot::new();
        assert!(slot.try_claim(1, 1));
        assert!(!slot.try_claim(1, 2));
        assert!(!slot.try_claim(2, 2));
        assert!(slot.holds(1, 1));
    }
}
