-- Growth funnel: leads, the email state machine, affiliate link ledger, syndicated posts.
-- Apply with the Supabase SQL editor or `supabase db push`. Safe to run twice.
--
-- Access model: the three services use the service_role key, which bypasses RLS. RLS is enabled on
-- every table with NO policy for anon, so the public API key can read nothing here except published
-- posts. Signed-in users whose JWT carries app_metadata.role = 'admin' get read-only access.

create extension if not exists pgcrypto;

create or replace function public.growth_touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin new.updated_at := now(); return new; end $$;

create or replace function public.growth_is_admin() returns boolean
language sql stable set search_path = '' as $$
  select coalesce((select auth.jwt()) -> 'app_metadata' ->> 'role', '') = 'admin'
$$;

-- ── leads ────────────────────────────────────────────────────────────────────────────────────────
create table if not exists public.leads (
  id                 uuid primary key default gen_random_uuid(),
  email              text not null check (length(email) between 3 and 254),
  email_norm         text not null unique,                       -- lower-cased; one lead per address
  name               text check (length(name) <= 120),
  company            text check (length(company) <= 160),
  country            text check (country ~ '^[A-Z]{2}$'),
  tier               text not null check (tier in ('prototype','small_batch','production','enterprise')),
  precision_work     boolean not null default false,
  specs              jsonb not null default '{}'::jsonb,
  cad                jsonb not null default '{}'::jsonb,
  telemetry          jsonb not null default '{}'::jsonb,
  quote              jsonb,                                       -- as supplied by Manufactor; never priced here
  preview_url        text check (preview_url ~ '^https://'),
  consent_marketing  boolean not null default false,
  consent_source     text not null check (length(consent_source) between 1 and 200),
  consent_at         timestamptz not null,
  consent_ip         inet,
  profile_digest     text not null check (profile_digest ~ '^[0-9a-f]{64}$'),
  profile_signature  jsonb not null,                              -- { alg, kid, digest, sig, payload }
  unsubscribed_at    timestamptz,
  suppressed_reason  text check (suppressed_reason in ('unsubscribe','bounce','complaint','manual')),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists leads_tier_created_idx on public.leads (tier, created_at desc);

-- ── funnel_state: one row per (lead, email node) ─────────────────────────────────────────────────
create table if not exists public.funnel_state (
  id                   uuid primary key default gen_random_uuid(),
  lead_id              uuid not null references public.leads (id) on delete cascade,
  node                 smallint not null check (node between 0 and 2),
  status               text not null default 'pending'
                       check (status in ('pending','sending','sent','dead','cancelled')),
  due_at               timestamptz not null,
  attempts             integer not null default 0 check (attempts >= 0),
  lease_until          timestamptz,
  provider_message_id  text,
  last_error           text,
  sent_at              timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (lead_id, node)
);
create index if not exists funnel_state_due_idx on public.funnel_state (due_at) where status in ('pending','sending');
create index if not exists funnel_state_lead_idx on public.funnel_state (lead_id);

-- ── monetization_ledger: every affiliate link we hand out, one unguessable token each ────────────
create table if not exists public.monetization_ledger (
  id                 uuid primary key default gen_random_uuid(),
  lead_id            uuid references public.leads (id) on delete set null,
  post_slug          text,
  channel            text not null check (channel in ('email','content')),
  funnel_node        smallint check (funnel_node between 0 and 2),
  network            text not null,
  offer_external_id  text not null,
  offer_title        text not null,
  click_token        text not null unique check (click_token ~ '^[A-Za-z0-9_-]{22}$'),
  tracking_url       text not null check (tracking_url ~ '^https://'),
  payout_amount      numeric(12,2) not null check (payout_amount >= 0),
  currency           text not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  status             text not null default 'issued' check (status in ('issued','sent','converted','reversed')),
  signature          jsonb not null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists monetization_ledger_lead_idx on public.monetization_ledger (lead_id);
create index if not exists monetization_ledger_post_idx on public.monetization_ledger (post_slug) where post_slug is not null;
create index if not exists monetization_ledger_offer_idx on public.monetization_ledger (network, offer_external_id);

-- ── syndicated_posts: one row per (article, platform) ────────────────────────────────────────────
create table if not exists public.syndicated_posts (
  id              uuid primary key default gen_random_uuid(),
  slug            text not null check (slug ~ '^[a-z0-9-]{1,120}$'),
  platform        text not null check (platform in ('sovereign','devto','medium')),
  title           text not null,
  description     text,
  canonical_url   text not null check (canonical_url ~ '^https://'),
  tags            text[] not null default '{}',
  body_markdown   text,                                           -- kept on the 'sovereign' row only
  content_sha256  text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  period_start    date not null,
  period_end      date not null,
  status          text not null check (status in ('draft','published','failed')),
  external_id     text,
  external_url    text,
  attempts        integer not null default 0,
  last_error      text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (slug, platform),
  check (period_end > period_start)
);
create index if not exists syndicated_posts_public_idx on public.syndicated_posts (period_start desc)
  where platform = 'sovereign' and status = 'published';

-- ── email_events: delivery, bounce and complaint log from the mail provider ──────────────────────
create table if not exists public.email_events (
  id                   uuid primary key default gen_random_uuid(),
  lead_id              uuid references public.leads (id) on delete cascade,
  provider             text not null,
  provider_event_id    text not null,
  provider_message_id  text,
  type                 text not null,
  detail               jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  unique (provider, provider_event_id)                            -- webhooks are delivered at least once
);
create index if not exists email_events_lead_idx on public.email_events (lead_id);

-- ── triggers ─────────────────────────────────────────────────────────────────────────────────────
do $$ declare t text; begin
  foreach t in array array['leads','funnel_state','monetization_ledger','syndicated_posts'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_touch', t);
    execute format('create trigger %I before update on public.%I for each row execute function public.growth_touch_updated_at()', t || '_touch', t);
  end loop;
end $$;

-- Suppressing a lead stops every email that has not gone out yet.
create or replace function public.growth_cancel_on_suppress() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.unsubscribed_at is not null and old.unsubscribed_at is null then
    update public.funnel_state set status = 'cancelled', lease_until = null
     where lead_id = new.id and status in ('pending','sending');
  end if;
  return new;
end $$;
drop trigger if exists leads_cancel_on_suppress on public.leads;
create trigger leads_cancel_on_suppress after update of unsubscribed_at on public.leads
  for each row execute function public.growth_cancel_on_suppress();

-- Hand out due emails. SKIP LOCKED means two orchestrators never take the same row; a row whose
-- lease ran out (the worker died mid-send) is handed out again.
create or replace function public.claim_due_funnel_steps(p_limit integer, p_lease_seconds integer)
returns setof public.funnel_state
language sql security invoker set search_path = '' as $$
  update public.funnel_state f
     set status = 'sending', attempts = f.attempts + 1,
         lease_until = now() + make_interval(secs => greatest(p_lease_seconds, 30))
   where f.id in (
     select s.id from public.funnel_state s
      where (s.status = 'pending' and s.due_at <= now())
         or (s.status = 'sending' and s.lease_until < now())
      order by s.due_at
      limit least(greatest(p_limit, 1), 200)
      for update skip locked)
  returning f.*
$$;
revoke all on function public.claim_due_funnel_steps(integer, integer) from public, anon, authenticated;
grant execute on function public.claim_due_funnel_steps(integer, integer) to service_role;

-- ── row level security ───────────────────────────────────────────────────────────────────────────
alter table public.leads               enable row level security;
alter table public.funnel_state        enable row level security;
alter table public.monetization_ledger enable row level security;
alter table public.syndicated_posts    enable row level security;
alter table public.email_events        enable row level security;

revoke all on public.leads, public.funnel_state, public.monetization_ledger, public.email_events from anon;
revoke insert, update, delete on public.syndicated_posts from anon, authenticated;
revoke insert, update, delete on public.leads, public.funnel_state, public.monetization_ledger, public.email_events from authenticated;

do $$ declare t text; begin
  foreach t in array array['leads','funnel_state','monetization_ledger','syndicated_posts','email_events'] loop
    execute format('drop policy if exists %I on public.%I', t || '_admin_read', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select public.growth_is_admin()))', t || '_admin_read', t);
  end loop;
end $$;

drop policy if exists syndicated_posts_public_read on public.syndicated_posts;
create policy syndicated_posts_public_read on public.syndicated_posts
  for select to anon, authenticated using (platform = 'sovereign' and status = 'published');

-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- Affiliate control panel: approvals, click counts and conversions. Safe to run twice.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

-- ── offer_approvals: which catalog offers a network has approved for which traffic ──────────────
-- Replaces the CPA_*_ALLOWLIST environment lists (those still work, on top of this table).
-- channel 'app' is the MoneyPlugHub app; tasks lists the app tasks the offer is shown on.
create table if not exists public.offer_approvals (
  network            text not null,
  offer_external_id  text not null,
  channel            text not null check (channel in ('email','content','app')),
  tasks              text[] not null default '{}',
  note               text check (char_length(note) <= 500),
  approved_at        timestamptz not null default now(),
  primary key (network, offer_external_id, channel)
);

-- ── monetization_ledger: clicks, and links handed out in the app ────────────────────────────────
alter table public.monetization_ledger add column if not exists click_count      integer not null default 0;
alter table public.monetization_ledger add column if not exists first_clicked_at timestamptz;
alter table public.monetization_ledger add column if not exists last_clicked_at  timestamptz;
alter table public.monetization_ledger add column if not exists app_task         text check (app_task ~ '^task_[a-z]+_[0-9]{3}$');
alter table public.monetization_ledger drop constraint if exists monetization_ledger_channel_check;
alter table public.monetization_ledger add constraint monetization_ledger_channel_check check (channel in ('email','content','app'));

-- ── conversions: what the networks report back, once per network reference ─────────────────────
create table if not exists public.conversions (
  id                 uuid primary key default gen_random_uuid(),
  ledger_id          uuid references public.monetization_ledger (id) on delete set null,
  click_token        text not null,
  network            text not null,
  network_ref        text not null check (char_length(network_ref) between 1 and 200),
  offer_external_id  text not null,
  channel            text not null,
  amount             numeric(12,2) not null default 0 check (amount >= 0),
  currency           text not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  status             text not null check (status in ('pending','approved','reversed')),
  source             text not null check (source in ('postback','import')),
  received_at        timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (network, network_ref)                                    -- postbacks are delivered at least once
);
create index if not exists conversions_ledger_idx on public.conversions (ledger_id);
create index if not exists conversions_received_idx on public.conversions (received_at);

drop trigger if exists conversions_touch on public.conversions;
create trigger conversions_touch before update on public.conversions for each row execute function public.growth_touch_updated_at();

-- Count a click and hand back where it goes, in one statement (two clicks at once both count).
create or replace function public.record_ledger_click(p_token text)
returns text
language sql security invoker set search_path = '' as $$
  update public.monetization_ledger
     set click_count = click_count + 1,
         first_clicked_at = coalesce(first_clicked_at, now()),
         last_clicked_at = now()
   where click_token = p_token
  returning tracking_url
$$;
revoke all on function public.record_ledger_click(text) from public, anon, authenticated;
grant execute on function public.record_ledger_click(text) to service_role;

alter table public.offer_approvals enable row level security;
alter table public.conversions     enable row level security;
revoke all on public.offer_approvals, public.conversions from anon;
revoke insert, update, delete on public.offer_approvals, public.conversions from authenticated;
do $$ declare t text; begin
  foreach t in array array['offer_approvals','conversions'] loop
    execute format('drop policy if exists %I on public.%I', t || '_admin_read', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select public.growth_is_admin()))', t || '_admin_read', t);
  end loop;
end $$;
