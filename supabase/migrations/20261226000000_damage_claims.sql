-- Damaged items logged by hand: photo proof, the invoice they came on, and
-- when the driver picked them up.
--
-- Run this before the server that goes with it is deployed. The server that is
-- live before that keeps working, because nothing it reads is removed.

-- 'delivery': made by a delivery check, one for each invoice.
-- 'manual': logged with "Log damage", collected in one claim for each supplier
-- until it is sent.
alter table credits add column if not exists source text not null default 'delivery' check (source in ('delivery', 'manual'));
alter table credits add column if not exists picked_up_at timestamptz;
alter table credits add column if not exists picked_up_by uuid references auth.users (id) on delete set null;
alter table credits add column if not exists closed_by uuid references auth.users (id) on delete set null;

create unique index if not exists uq_credits_open_manual on credits (store_id, vendor_id) where status = 'open' and source = 'manual';

alter table credit_lines add column if not exists photo_paths text[] not null default '{}';
alter table credit_lines add column if not exists note text;
alter table credit_lines add column if not exists invoice_id uuid references invoices (id) on delete set null;
alter table credit_lines add column if not exists invoice_number text;
alter table credit_lines add column if not exists created_by uuid references auth.users (id) on delete set null;
create index if not exists idx_credit_lines_invoice on credit_lines (invoice_id) where invoice_id is not null;

-- The server reads these columns right away.
notify pgrst, 'reload schema';
