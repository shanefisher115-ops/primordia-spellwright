-- Primordia spell commit authority: Postgres is the single commit authority.
-- State, ledger and outbox change in one ACID transaction. Policy evaluation
-- and approval signature verification happen in the kernel before this call;
-- their hashes are pinned into the receipt. Only committed spells consume an
-- idempotency key, so a version conflict can be rebased and retried with the
-- same key. Conflicts and rejections land in spell_attempts, never the ledger.

create table if not exists realm_state (
  org_id     text   not null,
  realm      text   not null,
  entity_id  text   not null,
  version    bigint not null default 0 check (version >= 0),
  state      jsonb  not null,
  updated_at timestamptz not null default now(),
  primary key (org_id, realm, entity_id)
);

create table if not exists spell_ledger (
  spell_id        uuid primary key,
  org_id          text not null,
  idempotency_key text not null,
  realm           text not null,
  entity_id       text not null,
  intent          text not null,
  sigil_id        text not null,
  payload_hash    text not null,
  base_version    bigint not null,
  new_version     bigint not null check (new_version = base_version + 1),
  policy_version  text not null,
  policy_hash     text not null,
  registry_epoch  bigint not null,
  grimoire_version bigint,
  prev_receipt_hash text not null,
  receipt_hash    text not null unique,
  receipt         jsonb not null,
  committed_at    timestamptz not null default now(),
  unique (org_id, idempotency_key)
);

create table if not exists spell_attempts (
  attempt_id bigserial primary key,
  spell_id   uuid not null,
  org_id     text not null,
  status     text not null check (status in ('conflict', 'rejected')),
  reasons    text[] not null,
  detail     jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists spell_outbox (
  outbox_id   bigserial primary key,
  spell_id    uuid not null references spell_ledger (spell_id),
  org_id      text not null,
  topic       text not null,
  payload     jsonb not null,
  target_key  text not null unique,
  compensation_intent text,
  status      text not null default 'pending'
              check (status in ('pending', 'dispatched', 'dead_letter', 'compensated')),
  attempts    int not null default 0 check (attempts >= 0),
  available_at timestamptz not null default now(),
  dispatched_at timestamptz,
  unique (spell_id, topic)
);

create index if not exists idx_spell_outbox_poll
  on spell_outbox (available_at, outbox_id)
  where status = 'pending';

-- Canonical signed registry snapshots. The kernel verifies the root signature
-- and entry hash chain before trusting any row here; the table is storage,
-- not trust. Epoch is monotonic: a snapshot older than the newest seen epoch
-- must be refused by the kernel.
create table if not exists sigil_registry_snapshots (
  epoch       bigint primary key,
  head_hash   text not null,
  snapshot    jsonb not null,
  signature_b64 text not null,
  issued_at   timestamptz not null
);

-- One atomic commit. Returns jsonb: committed (with receipt, replayed flag)
-- or conflict (current version and state for rebase). The scoped advisory
-- lock serializes one entity only; unrelated entities never stall each other.
create or replace function commit_spell(
  p_spell_id uuid,
  p_org_id text,
  p_realm text,
  p_entity_id text,
  p_intent text,
  p_sigil_id text,
  p_idempotency_key text,
  p_expected_version bigint,
  p_payload jsonb,
  p_payload_hash text,
  p_next_state jsonb,
  p_policy_version text,
  p_policy_hash text,
  p_registry_epoch bigint,
  p_grimoire_version bigint,
  p_prev_receipt_hash text,
  p_receipt_hash text,
  p_receipt jsonb,
  p_outbox_topics text[],
  p_compensation_intent text
) returns jsonb
language plpgsql
as $$
declare
  v_prior spell_ledger%rowtype;
  v_current realm_state%rowtype;
  v_new_version bigint;
  v_topic text;
begin
  perform pg_advisory_xact_lock(
    hashtextextended(p_org_id || ':' || p_realm || ':' || p_entity_id, 0));

  select * into v_prior from spell_ledger
   where org_id = p_org_id and idempotency_key = p_idempotency_key;
  if found then
    if v_prior.payload_hash <> p_payload_hash then
      return jsonb_build_object('status', 'conflict',
        'reasons', jsonb_build_array('idempotency_payload_conflict'),
        'currentVersion', v_prior.new_version);
    end if;
    return jsonb_build_object('status', 'committed', 'replayed', true,
      'receipt', v_prior.receipt);
  end if;

  select * into v_current from realm_state
   where org_id = p_org_id and realm = p_realm and entity_id = p_entity_id
   for update;
  if not found then
    v_current.version := 0;
    v_current.state := null;
  end if;

  if v_current.version <> p_expected_version then
    insert into spell_attempts (spell_id, org_id, status, reasons, detail)
    values (p_spell_id, p_org_id, 'conflict',
      array['version_conflict'],
      jsonb_build_object('currentVersion', v_current.version));
    return jsonb_build_object('status', 'conflict',
      'reasons', jsonb_build_array('version_conflict'),
      'currentVersion', v_current.version,
      'currentState', v_current.state);
  end if;

  v_new_version := v_current.version + 1;

  insert into realm_state (org_id, realm, entity_id, version, state, updated_at)
  values (p_org_id, p_realm, p_entity_id, v_new_version, p_next_state, now())
  on conflict (org_id, realm, entity_id)
  do update set version = excluded.version, state = excluded.state,
                updated_at = excluded.updated_at;

  insert into spell_ledger (
    spell_id, org_id, idempotency_key, realm, entity_id, intent, sigil_id,
    payload_hash, base_version, new_version, policy_version, policy_hash,
    registry_epoch, grimoire_version, prev_receipt_hash, receipt_hash, receipt)
  values (
    p_spell_id, p_org_id, p_idempotency_key, p_realm, p_entity_id, p_intent,
    p_sigil_id, p_payload_hash, v_current.version, v_new_version,
    p_policy_version, p_policy_hash, p_registry_epoch, p_grimoire_version,
    p_prev_receipt_hash, p_receipt_hash, p_receipt);

  foreach v_topic in array coalesce(p_outbox_topics, array['realm.mutation']) loop
    insert into spell_outbox (spell_id, org_id, topic, payload, target_key,
                              compensation_intent)
    values (p_spell_id, p_org_id, v_topic, p_payload,
            p_spell_id::text || ':' || v_topic, p_compensation_intent);
  end loop;

  return jsonb_build_object('status', 'committed', 'replayed', false,
    'receipt', p_receipt);
end;
$$;

-- Relay claim: at-least-once, skip-locked so parallel relays never double
-- claim. Handlers must dedupe on target_key; exactly-once is not claimed.
--   update spell_outbox set status = 'dispatched', dispatched_at = now()
--    where outbox_id in (
--      select outbox_id from spell_outbox
--       where status = 'pending' and available_at <= now()
--       order by available_at, outbox_id
--       for update skip locked
--       limit 100)
--   returning *;
-- On terminal failure the relay marks dead_letter and inserts a
-- spell.compensate outbox row when compensation_intent is set; it never
-- mutates realm_state out of band.
