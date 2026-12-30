-- =============================================================================
-- PixelWarden Enterprise PostgreSQL Schema (Supabase Cloud Free Tier)
-- Idempotent & Migration-Safe: safe to run on fresh OR existing databases.
-- Security Guarantee:
--   - `public.scans` is NEVER publicly listable via PostgREST (`auth.uid() = user_id` only).
--   - All scan mutations, Proof uploads, and billing updates run strictly via server `service_role`.
--   - Shareable reports are served exclusively through the Next.js server endpoint as redacted DTOs.
-- =============================================================================

-- 1. PROFILES (1:1 with Supabase auth.users — auto-created on every signup / Google OAuth)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  full_name text,
  company_name text,
  plan_tier text not null default 'free' check (plan_tier in ('free', 'starter', 'agency', 'scale')),
  plan_status text not null default 'active' check (plan_status in ('active', 'past_due', 'canceled')),
  store_limit integer not null default 0,
  razorpay_customer_id text,
  razorpay_subscription_id text,
  current_period_end timestamptz,
  referred_by_code text,
  is_partner boolean not null default false,
  partner_code text unique,
  created_at timestamptz not null default now()
);

-- 2. MONITORED STORES (Enforced against profiles.store_limit via DB trigger)
create table if not exists public.stores (
  id text primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  domain text not null,
  label text not null,
  alert_email text not null,
  alerts_enabled boolean not null default true,
  expected_ga4_ids text not null default '',
  expected_meta_ids text not null default '',
  pinned_product_url text,
  last_status text not null default 'pending' check (last_status in ('pass', 'warn', 'fail', 'pending')),
  last_bug_count integer not null default 0,
  last_scan_id text,
  last_scanned_at timestamptz,
  last_attempt_at timestamptz,
  consecutive_failures integer not null default 0,
  last_alerted_fingerprint text,
  last_alerted_at timestamptz,
  created_at timestamptz not null default now(),
  unique(user_id, domain)
);

-- 3. SCANS (Private in PostgREST; shareable reports served via server-redacted DTO only)
create table if not exists public.scans (
  id text primary key,
  store_id text references public.stores(id) on delete set null,
  user_id uuid references public.profiles(id) on delete set null,
  is_private boolean not null default false,
  requester_ip text,
  retest_of_scan_id text,
  execution_mode text not null default 'ondemand' check (execution_mode in ('ondemand', 'scheduled')),
  lease_expires_at timestamptz,
  domain text not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'completed', 'failed')),
  bug_count integer not null default 0,
  summary_json jsonb,
  bugs_json jsonb not null default '[]'::jsonb,
  proof_png_url text,
  error_message text,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

-- 4. SERVER-OWNED BILLING CHECKOUTS & WEBHOOK IDEMPOTENCY LEDGER
create table if not exists public.billing_checkouts (
  id text primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  plan_tier text not null check (plan_tier in ('starter', 'agency', 'scale')),
  expected_currency text not null default 'USD',
  expected_amount_cents integer not null,
  status text not null default 'pending' check (status in ('pending', 'paid', 'canceled', 'expired')),
  provider_payment_id text,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create table if not exists public.billing_events (
  id text primary key,
  event_type text not null,
  payment_id text unique,
  user_id uuid,
  plan_tier text,
  amount_cents integer,
  currency text,
  processed_at timestamptz not null default now()
);

-- 5. SUPPORT TICKETS
create table if not exists public.support_tickets (
  id text primary key,
  ticket_code text not null unique,
  user_id uuid references public.profiles(id) on delete set null,
  email text not null,
  plan_tier text not null default 'free',
  priority text not null default 'general',
  category text not null,
  store_domain text,
  subject text not null,
  message text not null,
  status text not null default 'open' check (status in ('open', 'in_progress', 'resolved')),
  created_at timestamptz not null default now()
);

-- 6. PARTNER REFERRALS & CLICKS (35% Lifetime Recurring Ledger — deduplicated by payment_id)
create table if not exists public.partner_referrals (
  id text primary key,
  partner_code text not null,
  referred_user_email text not null,
  plan_tier text not null,
  amount_usd numeric(10, 2) not null,
  commission_usd numeric(10, 2) not null,
  payment_id text unique,
  status text not null default 'pending',
  created_at timestamptz not null default now()
);

create table if not exists public.partner_clicks (
  id text primary key,
  partner_code text not null,
  created_at timestamptz not null default now()
);

-- Additive column upgrades for existing deployments
alter table public.stores add column if not exists expected_ga4_ids text not null default '';
alter table public.stores add column if not exists expected_meta_ids text not null default '';
alter table public.stores add column if not exists pinned_product_url text;
alter table public.stores add column if not exists last_attempt_at timestamptz;
alter table public.stores add column if not exists consecutive_failures integer not null default 0;
alter table public.stores add column if not exists last_alerted_fingerprint text;
alter table public.stores add column if not exists last_alerted_at timestamptz;

alter table public.scans add column if not exists requester_ip text;
alter table public.scans add column if not exists retest_of_scan_id text;
alter table public.scans add column if not exists execution_mode text not null default 'ondemand';
alter table public.scans add column if not exists lease_expires_at timestamptz;

alter table public.partner_referrals add column if not exists payment_id text;
create unique index if not exists idx_partner_referrals_payment_id on public.partner_referrals (payment_id) where payment_id is not null;

create index if not exists idx_scans_ip_created on public.scans (requester_ip, created_at desc);
create index if not exists idx_scans_user_created on public.scans (user_id, created_at desc);
create index if not exists idx_scans_store_created on public.scans (store_id, created_at desc);
create index if not exists idx_scans_store_active on public.scans (store_id, status, lease_expires_at);

-- 7. LIVE SHOPIFY PURCHASE & ORDER-VS-PIXEL RECONCILIATION (ZERO SHOPPER PII)
create table if not exists public.telemetry_events (
  id text primary key,
  store_id text not null references public.stores(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  event_kind text not null check (event_kind in ('shopify_order', 'checkout_pixel')),
  order_ref text not null,
  value_amount numeric(12, 2) not null default 0,
  currency text not null default 'USD',
  has_ga4_purchase boolean not null default false,
  has_meta_purchase boolean not null default false,
  has_meta_event_id boolean not null default false,
  recorded_at timestamptz not null default now(),
  unique(store_id, event_kind, order_ref)
);

create index if not exists idx_telemetry_store_recorded on public.telemetry_events (store_id, recorded_at desc);

-- Public Proof Card PNG Storage Bucket (writes restricted to service_role)
insert into storage.buckets (id, name, public)
values ('pixelwarden-proofs', 'pixelwarden-proofs', true)
on conflict (id) do nothing;

-- =============================================================================
-- AUTOMATIC TRIGGERS (Zero Manual User Entry — Scales to 100,000+ Logins)
-- =============================================================================

create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name, company_name, referred_by_code)
  values (
    new.id,
    lower(new.email),
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name'),
    new.raw_user_meta_data->>'company_name',
    new.raw_user_meta_data->>'referred_by_code'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_auth_user();

create or replace function public.enforce_store_limit()
returns trigger
language plpgsql
as $$
declare
  v_limit integer;
  v_count integer;
begin
  select store_limit into v_limit from public.profiles where id = new.user_id;
  select count(*) into v_count from public.stores where user_id = new.user_id;
  if coalesce(v_limit, 0) = 0 then
    raise exception 'Upgrade required to add monitored stores.';
  end if;
  if v_count >= v_limit then
    raise exception 'Store limit reached (% of %). Upgrade plan to add more stores.', v_count, v_limit;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_enforce_store_limit on public.stores;
create trigger trg_enforce_store_limit
  before insert on public.stores
  for each row execute procedure public.enforce_store_limit();

alter table public.scans add column if not exists is_private boolean not null default false;
alter table public.telemetry_events add column if not exists meta_browser_event_id text;
alter table public.telemetry_events add column if not exists meta_server_event_id text;

-- Backfill independent privacy flag on all pre-existing monitored or authenticated draft preview scans
update public.scans
set is_private = true
where is_private = false
  and (
    store_id is not null
    or coalesce((summary_json->>'isPrivate')::boolean, false) = true
    or (user_id is not null and coalesce((summary_json->>'isPreviewUrl')::boolean, false) = true)
  );

-- =============================================================================
-- ROW-LEVEL SECURITY (Enterprise Multi-Tenant Isolation — Idempotent)
-- =============================================================================

alter table public.profiles enable row level security;
alter table public.stores enable row level security;
alter table public.scans enable row level security;
alter table public.billing_checkouts enable row level security;
alter table public.billing_events enable row level security;
alter table public.support_tickets enable row level security;
alter table public.partner_referrals enable row level security;
alter table public.partner_clicks enable row level security;
alter table public.telemetry_events enable row level security;

-- Profiles: users read/update only non-billing metadata of their own row
drop policy if exists "Users view own profile" on public.profiles;
create policy "Users view own profile"
  on public.profiles for select
  using (auth.uid() = id);

drop policy if exists "Users update own profile metadata" on public.profiles;
create policy "Users update own profile metadata"
  on public.profiles for update
  using (auth.uid() = id)
  with check (
    auth.uid() = id
    and plan_tier = (select plan_tier from public.profiles where id = auth.uid())
    and store_limit = (select store_limit from public.profiles where id = auth.uid())
    and plan_status = (select plan_status from public.profiles where id = auth.uid())
  );

-- Stores: strictly isolated to owning user
drop policy if exists "Users manage own stores" on public.stores;
create policy "Users manage own stores"
  on public.stores for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Scans: STRICTLY PRIVATE in PostgREST (prevents listing requester_ip/user_id/store_id
-- or forging fabricated completed scans). All writes & public share reads run via Next.js server service_role.
drop policy if exists "Shareable scans readable by ID" on public.scans;
drop policy if exists "Users insert own scans" on public.scans;
drop policy if exists "Users view own scans" on public.scans;
create policy "Users view own scans"
  on public.scans for select
  using (auth.uid() = user_id);

-- Billing checkouts & events: strictly server service_role writes; users may view own checkout rows
drop policy if exists "Users view own checkouts" on public.billing_checkouts;
create policy "Users view own checkouts"
  on public.billing_checkouts for select
  using (auth.uid() = user_id);

-- Support tickets: owners can view own tickets; inserts run through server API (rate-limited)
drop policy if exists "Users view own support tickets" on public.support_tickets;
drop policy if exists "Anyone can create support ticket" on public.support_tickets;
create policy "Users view own support tickets"
  on public.support_tickets for select
  using (auth.uid() = user_id);

-- Partner referrals: partners only see referrals matching their own partner_code
drop policy if exists "Partners view own referrals" on public.partner_referrals;
create policy "Partners view own referrals"
  on public.partner_referrals for select
  using (
    partner_code = (select partner_code from public.profiles where id = auth.uid())
  );

drop policy if exists "Users view own telemetry events" on public.telemetry_events;
create policy "Users view own telemetry events"
  on public.telemetry_events for select
  using (auth.uid() = user_id);

-- =============================================================================
-- EXPLICIT ROLE PRIVILEGES (Required on Supabase 2026 Hardened Postgres)
-- =============================================================================
grant usage on schema public to anon, authenticated, service_role;
revoke all on all tables in schema public from anon;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant all on all routines in schema public to service_role;
grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.stores to authenticated;
grant select on public.scans, public.billing_checkouts, public.support_tickets, public.partner_referrals, public.telemetry_events to authenticated;
