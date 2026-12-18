-- Several stores per owner, margins by category, product matching, supplier
-- credits, price decisions and notifications.
--
-- Safe to run before the new server is deployed: the app that is already in
-- people's hands keeps working, because nothing it reads is removed.

-- ---------------------------------------------------------------------------
-- Stores. Every store belongs to an account, identified by the owner's first
-- store. The plan, scans, suppliers and catalog live on that first store and
-- are shared. Invoices, deliveries and prices stay with their own store.
-- ---------------------------------------------------------------------------
alter table stores add column if not exists account_id uuid references stores (id) on delete cascade;
alter table stores add column if not exists address text;
alter table stores add column if not exists archived_at timestamptz;
update stores set account_id = id where account_id is null;

create or replace function public.set_store_account()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.account_id := coalesce(new.account_id, new.id);
  return new;
end;
$$;

drop trigger if exists trg_set_store_account on stores;
create trigger trg_set_store_account before insert on stores
  for each row execute function public.set_store_account();

alter table stores alter column account_id set not null;
create index if not exists idx_stores_account_id on stores (account_id);

-- One person can now open several stores, but only inside one account.
drop index if exists uq_store_members_user_id;
create unique index if not exists uq_store_members_store_user on store_members (store_id, user_id);
create index if not exists idx_store_members_user_id on store_members (user_id);

create or replace function public.check_member_account()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtext(new.user_id::text));
  if exists (
    select 1
    from store_members m
    join stores theirs on theirs.id = m.store_id
    join stores target on target.id = new.store_id
    where m.user_id = new.user_id and theirs.account_id <> target.account_id
  ) then
    raise exception 'This person already belongs to another account' using errcode = '23505';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_check_member_account on store_members;
create trigger trg_check_member_account before insert on store_members
  for each row execute function public.check_member_account();

revoke all on function public.check_member_account() from public, anon, authenticated;

alter table store_invites add column if not exists store_ids uuid[] not null default '{}';

-- ---------------------------------------------------------------------------
-- Categories and margins. stores.target_margin_percent on the first store is
-- the default for every store. A row here overrides it: for one category
-- (store_id null = every store), or for one store (category '' = its default).
-- ---------------------------------------------------------------------------
create table if not exists margin_rules (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references stores (id) on delete cascade,
  store_id uuid references stores (id) on delete cascade,
  category text not null default '',
  margin_percent double precision not null check (margin_percent > 0 and margin_percent < 100),
  updated_at timestamptz not null default now()
);
create unique index if not exists uq_margin_rules
  on margin_rules (account_id, coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), category);

create table if not exists custom_categories (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references stores (id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now()
);
create unique index if not exists uq_custom_categories on custom_categories (account_id, lower(name));

-- ---------------------------------------------------------------------------
-- Product matching
-- ---------------------------------------------------------------------------
create table if not exists item_barcodes (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references stores (id) on delete cascade,
  item_id uuid not null references items (id) on delete cascade,
  barcode text not null,
  created_at timestamptz not null default now()
);
create unique index if not exists uq_item_barcodes on item_barcodes (account_id, barcode);
create index if not exists idx_item_barcodes_item_id on item_barcodes (item_id);

alter table invoice_line_items add column if not exists item_id uuid references items (id) on delete set null;
alter table invoice_line_items add column if not exists category text;
alter table invoice_line_items add column if not exists barcode text;
-- True once someone said "no, this is a new product", so we stop asking.
alter table invoice_line_items add column if not exists is_new_item boolean not null default false;
create index if not exists idx_invoice_line_items_item_id on invoice_line_items (item_id);

update invoice_line_items li
set item_id = vi.item_id
from vendor_items vi
where vi.id = li.vendor_item_id and li.item_id is null;

-- ---------------------------------------------------------------------------
-- Price decisions and suppliers the owner chose not to switch to
-- ---------------------------------------------------------------------------
create table if not exists price_reviews (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references stores (id) on delete cascade,
  item_id uuid not null references items (id) on delete cascade,
  vendor_id uuid not null references vendors (id) on delete cascade,
  invoice_id uuid not null references invoices (id) on delete cascade,
  decision text not null check (decision in ('changed', 'kept', 'seen')),
  protected_amount numeric(12, 2) not null default 0,
  basis text check (basis in ('month', 'delivery')),
  decided_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (store_id, item_id, vendor_id, invoice_id)
);
create index if not exists idx_price_reviews_store on price_reviews (store_id, created_at);

create table if not exists hidden_offers (
  store_id uuid not null references stores (id) on delete cascade,
  item_id uuid not null references items (id) on delete cascade,
  unit_cost numeric(12, 4) not null,
  created_at timestamptz not null default now(),
  primary key (store_id, item_id)
);

-- ---------------------------------------------------------------------------
-- Supplier credits
-- ---------------------------------------------------------------------------
create table if not exists credits (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references stores (id) on delete cascade,
  vendor_id uuid not null references vendors (id) on delete cascade,
  invoice_id uuid references invoices (id) on delete set null,
  invoice_number text not null,
  status text not null default 'open' check (status in ('open', 'requested', 'received', 'refused')),
  requested_at timestamptz,
  closed_at timestamptz,
  amount_received numeric(12, 2) check (amount_received >= 0),
  created_at timestamptz not null default now()
);
create unique index if not exists uq_credits_open_invoice on credits (invoice_id) where status = 'open';
create index if not exists idx_credits_store on credits (store_id, status);

create table if not exists credit_lines (
  id uuid primary key default gen_random_uuid(),
  credit_id uuid not null references credits (id) on delete cascade,
  invoice_line_item_id uuid references invoice_line_items (id) on delete set null,
  name text not null,
  quantity numeric(12, 3) not null check (quantity > 0),
  unit_price numeric(12, 2) not null,
  reason text not null check (reason in ('missing', 'damaged')),
  created_at timestamptz not null default now()
);
create index if not exists idx_credit_lines_credit on credit_lines (credit_id);

-- ---------------------------------------------------------------------------
-- Notifications
-- ---------------------------------------------------------------------------
create table if not exists push_devices (
  token text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  platform text not null check (platform in ('ios', 'android')),
  updated_at timestamptz not null default now()
);
create index if not exists idx_push_devices_user on push_devices (user_id);

create table if not exists notification_settings (
  user_id uuid primary key references auth.users (id) on delete cascade,
  off text[] not null default '{}',
  timezone text not null default 'America/Los_Angeles',
  updated_at timestamptz not null default now()
);

-- Messages written on the admin site.
create table if not exists announcements (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  body text not null,
  audience jsonb not null,
  screen text,
  recipients int not null default 0,
  pushed int not null default 0,
  sent_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  store_id uuid references stores (id) on delete cascade,
  announcement_id uuid references announcements (id) on delete cascade,
  kind text not null,
  title text not null,
  body text not null,
  -- Where a tap goes in the app, for example {"screen":"credit","id":"..."}.
  target jsonb not null default '{}',
  -- The same event is only ever told once.
  event_key text not null,
  read_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, event_key)
);
create index if not exists idx_notifications_user on notifications (user_id, created_at desc);
create index if not exists idx_notifications_announcement on notifications (announcement_id);

-- Only the server reads and writes these. No policies on purpose.
alter table margin_rules enable row level security;
alter table custom_categories enable row level security;
alter table item_barcodes enable row level security;
alter table price_reviews enable row level security;
alter table hidden_offers enable row level security;
alter table credits enable row level security;
alter table credit_lines enable row level security;
alter table push_devices enable row level security;
alter table notification_settings enable row level security;
alter table announcements enable row level security;
alter table notifications enable row level security;

-- ---------------------------------------------------------------------------
-- Joins two catalog items that turned out to be the same product.
-- ---------------------------------------------------------------------------
create or replace function public.merge_items(source uuid, target uuid, account uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if source = target then
    raise exception 'Pick two different items';
  end if;
  if (select count(*) from items where id in (source, target) and store_id = account) <> 2 then
    raise exception 'Item not found';
  end if;

  update price_history set item_id = target where item_id = source;
  update vendor_items set item_id = target where item_id = source;
  update invoice_line_items set item_id = target where item_id = source;
  update item_barcodes set item_id = target where item_id = source;

  delete from price_alert_dismissals d using price_alert_dismissals k
  where d.item_id = source and k.item_id = target
    and k.store_id = d.store_id and k.dismissed_by = d.dismissed_by
    and k.vendor_id = d.vendor_id and k.invoice_id = d.invoice_id;
  update price_alert_dismissals set item_id = target where item_id = source;

  delete from price_reviews d using price_reviews k
  where d.item_id = source and k.item_id = target
    and k.store_id = d.store_id and k.vendor_id = d.vendor_id and k.invoice_id = d.invoice_id;
  update price_reviews set item_id = target where item_id = source;

  update items t set category = coalesce(t.category, s.category)
  from items s where t.id = target and s.id = source;
  delete from items where id = source;
end;
$$;

revoke all on function public.merge_items(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.merge_items(uuid, uuid, uuid) to service_role;
