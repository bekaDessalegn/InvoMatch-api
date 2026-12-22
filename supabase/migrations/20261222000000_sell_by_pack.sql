-- Costs are for what the store sells. 4/6/12 OZ is four six-packs, so the case
-- price is split by 4 and not by 24 cans. New invoices are saved that way by
-- the server (utils/packQuantity.ts). This changes the ones already saved.
-- Only the number a price is split by changes. Prices, totals and quantities stay.

create or replace function pg_temp.pack_shape(name text) returns int[]
language plpgsql immutable as $$
declare
  t text := lower(name);
  c text := '(?:king ?can|slim ?can|cans?|cn|slim|btls?|bt|gl|nr|lnnr|al|alum|suit|reseal|tet|pet)';
  m text[];
  size numeric;
begin
  m := regexp_match(t, '(\d{1,2})\s*-?\s*pk\s*x\s*(\d{1,2})(?!\d)');
  if m is not null then return array[m[2]::int, m[1]::int]; end if;

  m := regexp_match(t, '(?:^|[^\d./-])\d+(?:\.\d+)?\s*(?:oz|ml|ltr|l)\s+(?:cn|can|pl|gl|nr|al|btl?|slk)\s+(\d{1,2})/(\d{1,2})(?![\d./-])');
  if m is not null then
    if m[1]::int = 1 then return null; end if;
    if m[1]::int > m[2]::int and m[2]::int > 0 then return array[m[2]::int, m[1]::int]; end if;
  end if;

  m := regexp_match(t, '(?:^|[^\d./-])(\d{1,2})\s*/\s*(\d{1,2})(?:\s*/\s*\d+(?:\.\d+)?\s*(?:oz|ml|l|z|' || c || ')(?![a-z])|\s*-\s*\d)');
  if m is not null and m[1]::int > 0 and m[2]::int in (2, 3, 4, 5, 6, 8, 9, 10, 12, 15, 18, 20, 24) then
    return array[m[1]::int, m[2]::int];
  end if;

  m := regexp_match(t, '(?:^|[^\d./-])(\d{1,3})\s*/\s*(\d{1,3})\s*-?\s*(?:pk|pack|ct|count)(?![a-z])');
  if m is not null and m[1]::int > 0 and m[2]::int > 0 then return array[m[1]::int, m[2]::int]; end if;

  m := regexp_match(t, '(?:^|[^\d./-])([2-6])/(4|6|8|9|12|15)(?:\s*(?:can|cn|btl))?\s*$');
  if m is not null and m[1]::int * m[2]::int between 12 and 36 then return array[m[1]::int, m[2]::int]; end if;

  m := regexp_match(t, '(?:^|[^\d./-])(15|18|24|30|36)\s*([/-])\s*(\d+(?:\.\d+)?)\s*(?:oz)?\s*(' || c || '(?![a-z])|$)');
  if m is not null then
    size := m[3]::numeric;
    if (coalesce(m[4], '') <> '' or m[2] = '-') and size >= 10 and size <= (case when m[1] = '24' then 12.5 else 16.9 end) then
      return array[1, m[1]::int];
    end if;
  end if;
  return null;
end;
$$;

-- Each saved price takes the size from the line it came from, before the lines change.
update price_history p
set pack_quantity = x.sell
from (
  select distinct on (h.id) h.id, s.shape[1] as sell, s.shape[1] * s.shape[2] as cans, s.shape[2] as inner_pack
  from price_history h
  join items i on i.id = h.item_id
  left join invoice_line_items l on l.invoice_id = h.invoice_id and l.item_id = h.item_id and l.unit_price = h.price
  cross join lateral (select pg_temp.pack_shape(coalesce(l.raw_name, i.canonical_name)) as shape) s
  where s.shape is not null
  order by h.id, l.created_at
) x
where x.id = p.id and (p.pack_quantity is null or p.pack_quantity in (x.cans, x.inner_pack)) and p.pack_quantity is distinct from x.sell;

update invoice_line_items l
set pack_quantity = s.shape[1]
from (select id, pg_temp.pack_shape(raw_name) as shape from invoice_line_items) s
where s.id = l.id and s.shape is not null
  and (l.pack_quantity is null or l.pack_quantity in (s.shape[1] * s.shape[2], s.shape[2]))
  and l.pack_quantity is distinct from s.shape[1];
