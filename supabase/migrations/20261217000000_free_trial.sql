-- Free trial: 7 days and 50 scans for a store that needs a plan and has never
-- had one. A platform admin turns it on or off (trial_mode). It starts with
-- the store's first scan. Turning it off stops new trials; trials that are
-- already running finish.

alter table platform_settings add column if not exists trial_mode boolean not null default false;

alter table stores add column if not exists trial_started_at timestamptz;
alter table stores add column if not exists trial_ends_at timestamptz;

alter table scan_lots drop constraint if exists scan_lots_source_check;
alter table scan_lots add constraint scan_lots_source_check
  check (source in ('plan', 'topup', 'adjustment', 'trial'));

-- One trial per owner, even if they delete the account and sign up again.
-- Holds a SHA-256 of the email, never the email itself.
create table if not exists trial_claims (
  owner_hash text primary key,
  created_at timestamptz not null default now()
);

alter table trial_claims enable row level security;

-- Starts the trial once. Returns false when this store or owner already had one.
create or replace function public.start_trial(target_store uuid, owner_key text, days int, scans int)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  ends timestamptz := now() + make_interval(days => days);
begin
  update stores
  set trial_started_at = now(), trial_ends_at = ends
  where id = target_store and trial_started_at is null;
  if not found then
    return false;
  end if;

  insert into trial_claims (owner_hash) values (owner_key) on conflict do nothing;
  if not found then
    update stores set trial_started_at = null, trial_ends_at = null where id = target_store;
    return false;
  end if;

  insert into scan_lots (store_id, source, scans_granted, scans_remaining, expires_at)
  values (target_store, 'trial', scans, scans, ends);

  insert into scan_ledger (store_id, delta, reason, note)
  values (target_store, scans, 'trial', days || ' day trial');

  return true;
end;
$$;

-- Same as before, with trial scans used in the same order as plan scans.
create or replace function public.consume_scan(target_store uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  lot uuid;
begin
  select id into lot
  from scan_lots
  where store_id = target_store
    and scans_remaining > 0
    and (expires_at is null or expires_at > now())
  order by case when source in ('plan', 'trial') then 0 else 1 end,
           expires_at nulls last,
           created_at
  limit 1
  for update;

  if lot is null then
    return null;
  end if;

  update scan_lots
  set scans_remaining = scans_remaining - 1
  where id = lot;

  insert into scan_ledger (store_id, delta, reason)
  values (target_store, -1, 'scan');

  return lot;
end;
$$;

revoke all on function public.start_trial(uuid, text, int, int) from public, anon, authenticated;
grant execute on function public.start_trial(uuid, text, int, int) to service_role;
revoke all on function public.consume_scan(uuid) from public, anon, authenticated;
grant execute on function public.consume_scan(uuid) to service_role;
