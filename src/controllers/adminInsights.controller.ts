import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { creditAmount, type CreditRow } from "../services/credits";
import { accountStores } from "../services/priceBook";
import { signStoragePaths } from "../services/storage";
import { creatorNameMap } from "../utils/access";
import { type DeliveryLineForStatus, matchStatusForQuantity, rollupDeliveryStatus } from "../utils/deliveryStatus";
import { sortByCreatedAt } from "../utils/order";
import { readAll } from "../utils/page";
import { vendorKey } from "../utils/vendorNames";

/**
 * What a platform admin can look at across every store: invoices with their
 * photos, delivery checks, recent activity and analytics. All of it is read
 * only. Every route sits behind requirePlatformAdmin.
 */
const PAGE_SIZE = 25;
const PHOTO_PAGE_SIZE = 12;

const listSchema = z.object({
  account: z.string().uuid().optional(),
  store: z.string().uuid().optional(),
  q: z.string().max(80).optional(),
  status: z.string().max(20).optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});

function readList(req: Request) {
  const parsed = listSchema.safeParse(req.query);
  if (!parsed.success) throw new ApiError(400, "Invalid filter", parsed.error.flatten());
  return parsed.data;
}

/** The stores a filter covers, or null for all of them. */
async function storeScope(filter: { account?: string | undefined; store?: string | undefined }): Promise<string[] | null> {
  if (filter.store) return [filter.store];
  if (filter.account) return (await accountStores(filter.account)).map((store) => store.id);
  return null;
}

interface LineForCount extends DeliveryLineForStatus {
  invoice_line_items?: { quantity?: number | null } | null;
}

function countLines(lines: LineForCount[] | null | undefined) {
  const counts = { items: 0, matched: 0, short: 0 };
  for (const line of lines ?? []) {
    counts.items += 1;
    const status = matchStatusForQuantity(Number(line.invoice_line_items?.quantity ?? 0), line.confirmed_quantity);
    if (status === "matched") counts.matched += 1;
    else counts.short += 1;
  }
  return counts;
}

/** Letters PostgREST would read as syntax inside or=(…) are dropped. */
const searchText = (value: string) => value.replace(/[,()"'\\%*:]/g, " ").replace(/\s+/g, " ").trim();

export async function listAdminInvoices(req: Request, res: Response) {
  const filter = readList(req);
  const stores = await storeScope(filter);
  let query = supabase
    .from("invoices")
    .select(
      "id, store_id, invoice_number, invoice_date, status, source_type, total, created_at, created_by, photo_paths, vendors(name), stores!inner(name, account_id), deliveries(id, status, created_at, delivery_line_items(confirmed_quantity, invoice_line_items(quantity))), invoice_line_items(count)",
      { count: "exact" },
    )
    .order("created_at", { ascending: false })
    .order("id");
  if (stores) query = query.in("store_id", stores);
  if (filter.status === "draft" || filter.status === "confirmed") query = query.eq("status", filter.status);
  if (filter.status === "unchecked") query = query.eq("status", "confirmed").is("deliveries", null);

  const text = searchText(filter.q ?? "");
  if (text) {
    const { data: vendors, error } = await supabase.from("vendors").select("id").ilike("name", `%${text}%`).limit(100);
    if (error) throw new ApiError(500, error.message);
    const ids = (vendors ?? []).map((vendor) => vendor.id as string);
    query = query.or([`invoice_number.ilike.*${text}*`, ...(ids.length ? [`vendor_id.in.(${ids.join(",")})`] : [])].join(","));
  }

  const from = (filter.page - 1) * PAGE_SIZE;
  const { data, error, count } = await query.range(from, from + PAGE_SIZE - 1);
  // Past the last page is an empty page, not a failure.
  if (error && error.code !== "PGRST103") throw new ApiError(500, error.message);

  type Row = {
    id: string; store_id: string; invoice_number: string; invoice_date: string; status: string; source_type: string; total: number;
    created_at: string; created_by: string | null; photo_paths: string[] | null;
    vendors: { name: string } | null; stores: { name: string; account_id: string };
    deliveries: { id: string; status: string; created_at: string; delivery_line_items: LineForCount[] }[];
    invoice_line_items: { count: number }[];
  };
  const rows = (data ?? []) as unknown as Row[];
  const names = await creatorNameMap(rows.map((row) => row.created_by));
  res.json({
    data: {
      total: count ?? 0,
      page_size: PAGE_SIZE,
      rows: rows.map((row) => {
        const delivery = [...row.deliveries].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
        return {
          id: row.id,
          store_id: row.store_id,
          store_name: row.stores.name,
          account_id: row.stores.account_id,
          vendor_name: row.vendors?.name ?? "Unknown supplier",
          invoice_number: row.invoice_number,
          invoice_date: row.invoice_date,
          status: row.status,
          source_type: row.source_type,
          total: Number(row.total),
          items: row.invoice_line_items[0]?.count ?? 0,
          photos: row.photo_paths?.length ?? 0,
          delivery_status: delivery ? rollupDeliveryStatus(delivery.delivery_line_items, delivery.status) : null,
          created_at: row.created_at,
          created_by_name: row.created_by ? (names.get(row.created_by) ?? null) : null,
        };
      }),
    },
  });
}

export async function getAdminInvoice(req: Request, res: Response) {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) throw new ApiError(404, "Invoice not found");
  const { data, error } = await supabase
    .from("invoices")
    .select(
      "*, vendors(name, contact_info), stores(name, account_id), invoice_line_items(id, raw_name, quantity, unit_price, total_price, pack_quantity, category, barcode, is_new_item, created_at, items(canonical_name, category)), deliveries(id, status, photo_paths, created_at, created_by, delivery_line_items(invoice_line_item_id, detected_quantity, confirmed_quantity, invoice_line_items(quantity)))",
    )
    .eq("id", id.data)
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!data) throw new ApiError(404, "Invoice not found");

  type Line = {
    id: string; raw_name: string; quantity: number; unit_price: number; total_price: number; pack_quantity: number | null; category: string | null;
    barcode: string | null; is_new_item: boolean; created_at: string; items: { canonical_name: string; category: string | null } | null;
  };
  type Delivery = {
    id: string; status: string; photo_paths: string[] | null; created_at: string; created_by: string | null;
    delivery_line_items: (LineForCount & { invoice_line_item_id: string; detected_quantity: number | null })[];
  };
  const invoice = data as unknown as {
    id: string; store_id: string; invoice_number: string; invoice_date: string; status: string; source_type: string; subtotal: number; tax: number; total: number;
    photo_paths: string[] | null; created_at: string; created_by: string | null; vendors: { name: string; contact_info: string | null } | null;
    stores: { name: string; account_id: string }; invoice_line_items: Line[]; deliveries: Delivery[];
  };
  const deliveries = [...invoice.deliveries].sort((a, b) => b.created_at.localeCompare(a.created_at));

  const [names, invoicePhotos, deliveryPhotos, creditResult] = await Promise.all([
    creatorNameMap([invoice.created_by, ...deliveries.map((delivery) => delivery.created_by)]),
    signStoragePaths("invoice-photos", invoice.photo_paths ?? []),
    signStoragePaths("delivery-photos", deliveries.flatMap((delivery) => delivery.photo_paths ?? [])),
    supabase
      .from("credits")
      .select("id, status, amount_received, requested_at, closed_at, created_at, credit_lines(name, quantity, unit_price, reason)")
      .eq("invoice_id", invoice.id)
      .order("created_at", { ascending: false }),
  ]);
  if (creditResult.error) throw new ApiError(500, creditResult.error.message);
  const nameOf = (userId: string | null) => (userId ? (names.get(userId) ?? null) : null);

  res.json({
    data: {
      id: invoice.id,
      store_id: invoice.store_id,
      store_name: invoice.stores.name,
      account_id: invoice.stores.account_id,
      vendor_name: invoice.vendors?.name ?? "Unknown supplier",
      vendor_contact: invoice.vendors?.contact_info ?? null,
      invoice_number: invoice.invoice_number,
      invoice_date: invoice.invoice_date,
      status: invoice.status,
      source_type: invoice.source_type,
      subtotal: Number(invoice.subtotal),
      tax: Number(invoice.tax),
      total: Number(invoice.total),
      created_at: invoice.created_at,
      created_by_name: nameOf(invoice.created_by),
      photos: (invoice.photo_paths ?? []).map((path) => ({ url: invoicePhotos.get(path) ?? null, pdf: path.endsWith(".pdf") })),
      lines: sortByCreatedAt(invoice.invoice_line_items).map((line) => ({
        id: line.id,
        name: line.raw_name,
        matched_name: line.items?.canonical_name ?? null,
        quantity: Number(line.quantity),
        unit_price: Number(line.unit_price),
        total_price: Number(line.total_price),
        pack_quantity: line.pack_quantity == null ? null : Number(line.pack_quantity),
        category: line.items?.category ?? line.category,
        barcode: line.barcode,
        is_new_item: line.is_new_item,
      })),
      deliveries: deliveries.map((delivery) => ({
        id: delivery.id,
        status: rollupDeliveryStatus(delivery.delivery_line_items, delivery.status),
        created_at: delivery.created_at,
        created_by_name: nameOf(delivery.created_by),
        photos: (delivery.photo_paths ?? []).map((path) => ({ url: deliveryPhotos.get(path) ?? null, pdf: false })),
        ...countLines(delivery.delivery_line_items),
        counts: delivery.delivery_line_items.map((line) => ({
          line_id: line.invoice_line_item_id,
          detected: line.detected_quantity == null ? null : Number(line.detected_quantity),
          confirmed: line.confirmed_quantity == null ? null : Number(line.confirmed_quantity),
        })),
      })),
      credits: ((creditResult.data ?? []) as unknown as CreditRow[]).map((credit) => ({
        id: credit.id,
        status: credit.status,
        amount: creditAmount(credit),
        amount_received: credit.amount_received == null ? null : Number(credit.amount_received),
        lines: credit.credit_lines.map((line) => ({ name: line.name, quantity: Number(line.quantity), unit_price: Number(line.unit_price), reason: line.reason })),
      })),
    },
  });
}

export async function listAdminDeliveries(req: Request, res: Response) {
  const filter = readList(req);
  const stores = await storeScope(filter);
  let query = supabase
    .from("deliveries")
    .select(
      "id, store_id, invoice_id, status, photo_paths, created_at, created_by, stores!inner(name, account_id), invoices(invoice_number, vendors(name)), delivery_line_items(confirmed_quantity, invoice_line_items(quantity))",
      { count: "exact" },
    )
    .order("created_at", { ascending: false })
    .order("id");
  if (stores) query = query.in("store_id", stores);
  if (filter.status === "verified" || filter.status === "discrepancy") query = query.eq("status", filter.status);
  if (filter.status === "photos") query = query.neq("photo_paths", "{}");

  const from = (filter.page - 1) * PHOTO_PAGE_SIZE;
  const { data, error, count } = await query.range(from, from + PHOTO_PAGE_SIZE - 1);
  if (error && error.code !== "PGRST103") throw new ApiError(500, error.message);
  type Row = {
    id: string; store_id: string; invoice_id: string; status: string; photo_paths: string[] | null; created_at: string; created_by: string | null;
    stores: { name: string; account_id: string }; invoices: { invoice_number: string; vendors: { name: string } | null } | null;
    delivery_line_items: LineForCount[];
  };
  const rows = (data ?? []) as unknown as Row[];
  const [names, urls] = await Promise.all([
    creatorNameMap(rows.map((row) => row.created_by)),
    signStoragePaths("delivery-photos", rows.flatMap((row) => row.photo_paths ?? [])),
  ]);
  res.json({
    data: {
      total: count ?? 0,
      page_size: PHOTO_PAGE_SIZE,
      rows: rows.map((row) => ({
        id: row.id,
        store_id: row.store_id,
        store_name: row.stores.name,
        account_id: row.stores.account_id,
        invoice_id: row.invoice_id,
        invoice_number: row.invoices?.invoice_number ?? "",
        vendor_name: row.invoices?.vendors?.name ?? "Unknown supplier",
        status: rollupDeliveryStatus(row.delivery_line_items, row.status),
        photos: (row.photo_paths ?? []).map((path) => ({ url: urls.get(path) ?? null, pdf: false })),
        ...countLines(row.delivery_line_items),
        created_at: row.created_at,
        created_by_name: row.created_by ? (names.get(row.created_by) ?? null) : null,
      })),
    },
  });
}

/** The newest things that happened, across every store. */
export async function getAdminActivity(_req: Request, res: Response) {
  const LIMIT = 15;
  const [invoices, deliveries, stores, credits] = await Promise.all([
    supabase.from("invoices").select("id, store_id, total, created_at, created_by, vendors(name), stores(name, account_id)").order("created_at", { ascending: false }).limit(LIMIT),
    supabase.from("deliveries").select("id, invoice_id, status, created_at, created_by, invoices(vendors(name)), stores(name, account_id), delivery_line_items(confirmed_quantity, invoice_line_items(quantity))").order("created_at", { ascending: false }).limit(LIMIT),
    supabase.from("stores").select("id, account_id, name, created_at").order("created_at", { ascending: false }).limit(LIMIT),
    supabase.from("credits").select("id, invoice_id, amount_received, closed_at, vendors(name), stores(name, account_id)").eq("status", "received").not("closed_at", "is", null).order("closed_at", { ascending: false }).limit(LIMIT),
  ]);
  const failed = invoices.error ?? deliveries.error ?? stores.error ?? credits.error;
  if (failed) throw new ApiError(500, failed.message);

  type Named = { name: string } | null;
  type InStore = { name: string; account_id: string } | null;
  const invoiceRows = (invoices.data ?? []) as unknown as { id: string; total: number; created_at: string; created_by: string | null; vendors: Named; stores: InStore }[];
  const deliveryRows = (deliveries.data ?? []) as unknown as {
    id: string; invoice_id: string; status: string; created_at: string; created_by: string | null; invoices: { vendors: Named } | null; stores: InStore; delivery_line_items: LineForCount[];
  }[];
  const storeRows = (stores.data ?? []) as { id: string; account_id: string; name: string; created_at: string }[];
  const creditRows = (credits.data ?? []) as unknown as { id: string; invoice_id: string | null; amount_received: number | null; closed_at: string; vendors: Named; stores: InStore }[];
  const names = await creatorNameMap([...invoiceRows, ...deliveryRows].map((row) => row.created_by));
  const nameOf = (userId: string | null) => (userId ? (names.get(userId) ?? null) : null);

  const events = [
    ...invoiceRows.map((row) => ({
      id: row.id, kind: "invoice", at: row.created_at, store_name: row.stores?.name ?? "", account_id: row.stores?.account_id ?? null,
      invoice_id: row.id as string | null, vendor_name: row.vendors?.name ?? null, person: nameOf(row.created_by), amount: Number(row.total) as number | null, status: null as string | null,
    })),
    ...deliveryRows.map((row) => ({
      id: row.id, kind: "delivery", at: row.created_at, store_name: row.stores?.name ?? "", account_id: row.stores?.account_id ?? null,
      invoice_id: row.invoice_id, vendor_name: row.invoices?.vendors?.name ?? null, person: nameOf(row.created_by), amount: null, status: rollupDeliveryStatus(row.delivery_line_items, row.status),
    })),
    ...storeRows.map((row) => ({
      id: row.id, kind: row.id === row.account_id ? "account" : "store", at: row.created_at, store_name: row.name, account_id: row.account_id,
      invoice_id: null, vendor_name: null, person: null, amount: null, status: null,
    })),
    ...creditRows.map((row) => ({
      id: row.id, kind: "credit", at: row.closed_at, store_name: row.stores?.name ?? "", account_id: row.stores?.account_id ?? null,
      invoice_id: row.invoice_id, vendor_name: row.vendors?.name ?? null, person: null, amount: row.amount_received == null ? null : Number(row.amount_received), status: null,
    })),
  ];
  res.json({ data: events.sort((a, b) => b.at.localeCompare(a.at)).slice(0, LIMIT) });
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------
const analyticsSchema = z.object({
  days: z.coerce.number().int().refine((value) => [7, 30, 90, 365].includes(value), "Choose 7, 30, 90 or 365 days."),
  account: z.string().uuid().optional(),
  tz: z.string().max(60).default("America/Los_Angeles"),
});
const DAY = 24 * 60 * 60 * 1000;
const CACHE_MS = 60 * 1000;
const cache = new Map<string, { at: number; data: unknown }>();

const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/** Days for a month, weeks (from Monday) for a quarter, months for a year. */
function bucketOf(day: string, days: number): string {
  if (days <= 31) return day;
  if (days <= 100) return addDays(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7));
  return `${day.slice(0, 7)}-01`;
}

export async function getAdminAnalytics(req: Request, res: Response) {
  const parsed = analyticsSchema.safeParse(req.query);
  if (!parsed.success) throw new ApiError(400, "Choose a time range", parsed.error.flatten());
  const { days, account, tz } = parsed.data;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    throw new ApiError(400, "Unknown time zone");
  }

  const key = `${days}:${account ?? ""}:${tz}`;
  const kept = cache.get(key);
  if (kept && Date.now() - kept.at < CACHE_MS) {
    res.json({ data: kept.data });
    return;
  }

  const localDay = (iso: string) => format.format(new Date(iso));
  const today = format.format(new Date());
  const start = addDays(today, 1 - days);
  const before = addDays(start, -days);
  const since = new Date(Date.parse(`${before}T00:00:00Z`) - DAY).toISOString();
  const lineSince = new Date(Date.parse(`${start}T00:00:00Z`) - DAY).toISOString();
  const scope = await storeScope({ account });
  const own = scope ?? [];

  const [stores, invoices, deliveries, lines, members, credits, margins, devices] = await Promise.all([
    readAll<{ id: string; account_id: string; name: string; created_at: string }>((from, to) => {
      const query = supabase.from("stores").select("id, account_id, name, created_at");
      return (scope ? query.in("id", own) : query).order("id").range(from, to);
    }),
    readAll<{ store_id: string; status: string; total: number; created_at: string; created_by: string | null; vendors: { name: string } | null }>((from, to) => {
      const query = supabase.from("invoices").select("store_id, status, total, created_at, created_by, vendors(name)").gte("created_at", since);
      return (scope ? query.in("store_id", own) : query).order("id").range(from, to);
    }),
    readAll<{ store_id: string; status: string; created_at: string; created_by: string | null }>((from, to) => {
      const query = supabase.from("deliveries").select("store_id, status, created_at, created_by").gte("created_at", since);
      return (scope ? query.in("store_id", own) : query).order("id").range(from, to);
    }),
    readAll<{ total_price: number; category: string | null; created_at: string; items: { category: string | null } | null }>((from, to) => {
      const query = supabase
        .from("invoice_line_items")
        .select("total_price, category, created_at, items(category), invoices!inner(status)")
        .eq("invoices.status", "confirmed")
        .gte("created_at", lineSince);
      return (scope ? query.in("store_id", own) : query).order("id").range(from, to);
    }),
    readAll<{ user_id: string; store_id: string; role: string }>((from, to) => {
      const query = supabase.from("store_members").select("user_id, store_id, role");
      return (scope ? query.in("store_id", own) : query).order("id").range(from, to);
    }),
    readAll<{ store_id: string; status: string; amount_received: number | null; closed_at: string | null }>((from, to) => {
      const query = supabase.from("credits").select("store_id, status, amount_received, closed_at");
      return (scope ? query.in("store_id", own) : query).order("id").range(from, to);
    }),
    readAll<{ account_id: string }>((from, to) => {
      const query = supabase.from("margin_rules").select("account_id");
      return (account ? query.eq("account_id", account) : query).order("id").range(from, to);
    }),
    readAll<{ user_id: string }>((from, to) => supabase.from("push_devices").select("user_id").order("token").range(from, to)),
  ]);

  const accountOf = new Map(stores.map((store) => [store.id, store.account_id]));
  const nameOf = new Map(stores.map((store) => [store.id, store.name]));

  // Every bucket exists, so a quiet day shows as zero and not as a gap.
  const buckets = new Map<string, { start: string; invoices: number; deliveries: number; value: number; signups: number; active: Set<string> }>();
  for (let day = start; day <= today; day = addDays(day, 1)) {
    const bucket = bucketOf(day, days);
    if (!buckets.has(bucket)) buckets.set(bucket, { start: bucket, invoices: 0, deliveries: 0, value: 0, signups: 0, active: new Set() });
  }

  const empty = () => ({ invoices: 0, invoice_value: 0, deliveries: 0, discrepancies: 0, active: new Set<string>(), active_people: new Set<string>(), signups: 0, recovered: 0 });
  const now = empty();
  const then = empty();
  /** Which period a day is in, or null when it is older than both. */
  const period = (day: string) => (day >= start && day <= today ? now : day >= before && day < start ? then : null);

  const byStore = new Map<string, { invoices: number; deliveries: number; value: number }>();
  const byVendor = new Map<string, { name: string; invoices: number; value: number; stores: Set<string> }>();
  const storeRow = (id: string) => {
    const row = byStore.get(id) ?? { invoices: 0, deliveries: 0, value: 0 };
    byStore.set(id, row);
    return row;
  };

  for (const invoice of invoices) {
    const day = localDay(invoice.created_at);
    const target = period(day);
    if (!target) continue;
    // A draft is work someone did, but its total is not final yet.
    const value = invoice.status === "confirmed" ? Number(invoice.total) : 0;
    target.invoices += 1;
    target.invoice_value += value;
    target.active.add(invoice.store_id);
    if (invoice.created_by) target.active_people.add(invoice.created_by);
    if (target !== now) continue;
    const bucket = buckets.get(bucketOf(day, days))!;
    bucket.invoices += 1;
    bucket.value += value;
    bucket.active.add(invoice.store_id);
    const store = storeRow(invoice.store_id);
    store.invoices += 1;
    store.value += value;
    const name = invoice.vendors?.name;
    if (name) {
      const vendor = byVendor.get(vendorKey(name) || name) ?? { name, invoices: 0, value: 0, stores: new Set<string>() };
      vendor.invoices += 1;
      vendor.value += value;
      vendor.stores.add(invoice.store_id);
      byVendor.set(vendorKey(name) || name, vendor);
    }
  }

  const outcomes = { verified: 0, discrepancy: 0, pending: 0 };
  for (const delivery of deliveries) {
    const day = localDay(delivery.created_at);
    const target = period(day);
    if (!target) continue;
    target.deliveries += 1;
    if (delivery.status === "discrepancy") target.discrepancies += 1;
    target.active.add(delivery.store_id);
    if (delivery.created_by) target.active_people.add(delivery.created_by);
    if (target !== now) continue;
    const bucket = buckets.get(bucketOf(day, days))!;
    bucket.deliveries += 1;
    bucket.active.add(delivery.store_id);
    storeRow(delivery.store_id).deliveries += 1;
    if (delivery.status in outcomes) outcomes[delivery.status as keyof typeof outcomes] += 1;
  }

  for (const store of stores) {
    if (store.id !== store.account_id) continue;
    const day = localDay(store.created_at);
    const target = period(day);
    if (!target) continue;
    target.signups += 1;
    if (target === now) buckets.get(bucketOf(day, days))!.signups += 1;
  }
  for (const credit of credits) {
    if (credit.status !== "received" || !credit.closed_at) continue;
    const target = period(localDay(credit.closed_at));
    if (target) target.recovered += Number(credit.amount_received ?? 0);
  }

  const byCategory = new Map<string, number>();
  for (const line of lines) {
    if (localDay(line.created_at) < start) continue;
    const name = line.items?.category ?? line.category ?? "Not sorted yet";
    byCategory.set(name, (byCategory.get(name) ?? 0) + Number(line.total_price));
  }

  const accounts = new Set(stores.map((store) => store.account_id));
  const accountsWith = (ids: Iterable<string | undefined>) => new Set([...ids].filter((id): id is string => !!id && accounts.has(id))).size;
  const phones = new Set(devices.map((device) => device.user_id));
  const summary = (value: ReturnType<typeof empty>) => ({
    invoices: value.invoices,
    invoice_value: value.invoice_value,
    deliveries: value.deliveries,
    discrepancies: value.discrepancies,
    active_stores: value.active.size,
    active_people: value.active_people.size,
    signups: value.signups,
    recovered: value.recovered,
  });

  const data = {
    from: start,
    to: today,
    unit: days <= 31 ? "day" : days <= 100 ? "week" : "month",
    totals: summary(now),
    previous: summary(then),
    stores: stores.length,
    accounts: accounts.size,
    series: [...buckets.values()].map(({ active, ...bucket }) => ({ ...bucket, active: active.size })),
    outcomes,
    top_stores: [...byStore]
      .map(([id, row]) => ({ store_id: id, account_id: accountOf.get(id) ?? id, name: nameOf.get(id) ?? "Unknown store", ...row }))
      .sort((a, b) => b.invoices + b.deliveries - (a.invoices + a.deliveries) || b.value - a.value)
      .slice(0, 8),
    top_vendors: [...byVendor.values()]
      .map((vendor) => ({ name: vendor.name, invoices: vendor.invoices, value: vendor.value, stores: vendor.stores.size }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 8),
    categories: [...byCategory]
      .map(([name, value]) => ({ name, value }))
      .filter((row) => row.value > 0)
      .sort((a, b) => b.value - a.value),
    /** How many accounts have ever used each feature. */
    features: [
      { name: "Checked a delivery in this period", accounts: accountsWith([...byStore].filter(([, row]) => row.deliveries > 0).map(([id]) => accountOf.get(id))) },
      { name: "Invited their team", accounts: accountsWith(members.filter((member) => member.role !== "owner").map((member) => accountOf.get(member.store_id))) },
      { name: "Set their own margins", accounts: accountsWith(margins.map((rule) => rule.account_id)) },
      { name: "Tracked a supplier credit", accounts: accountsWith(credits.map((credit) => accountOf.get(credit.store_id))) },
      { name: "Added a second store", accounts: accountsWith(stores.filter((store) => store.id !== store.account_id).map((store) => store.account_id)) },
      { name: "Turned on phone notifications", accounts: accountsWith(members.filter((member) => phones.has(member.user_id)).map((member) => accountOf.get(member.store_id))) },
    ],
  };
  if (cache.size > 50) cache.clear();
  cache.set(key, { at: Date.now(), data });
  res.json({ data });
}
