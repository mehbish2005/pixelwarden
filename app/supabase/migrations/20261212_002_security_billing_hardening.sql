-- =============================================================================
-- Migration 002: Security, Billing Idempotency, Leases & Strict Scans RLS
-- Safe to run repeatedly on any pre-existing PixelWarden Supabase deployment.
-- =============================================================================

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

alter table public.partner_referrals add column if not exists payment_id text;
create unique index if not exists idx_partner_referrals_payment_id
  on public.partner_referrals (payment_id) where payment_id is not null;

create index if not exists idx_scans_store_active
  on public.scans (store_id, status, lease_expires_at);

alter table public.billing_checkouts enable row level security;
alter table public.billing_events enable row level security;

-- Revoke overly broad PostgREST scans policies (P0 cloud security fix)
drop policy if exists "Shareable scans readable by ID" on public.scans;
drop policy if exists "Users insert own scans" on public.scans;
drop policy if exists "Users view own scans" on public.scans;
create policy "Users view own scans"
  on public.scans for select
  using (auth.uid() = user_id);

drop policy if exists "Anyone can create support ticket" on public.support_tickets;

drop policy if exists "Users view own checkouts" on public.billing_checkouts;
create policy "Users view own checkouts"
  on public.billing_checkouts for select
  using (auth.uid() = user_id);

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

insert into storage.buckets (id, name, public)
values ('pixelwarden-proofs', 'pixelwarden-proofs', true)
on conflict (id) do nothing;
