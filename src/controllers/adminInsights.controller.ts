import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { accountStores } from "../services/priceBook";
import { creatorNameMap } from "../utils/access";
import { type DeliveryLineForStatus, rollupDeliveryStatus } from "../utils/deliveryStatus";
import { readAll } from "../utils/page";

/**
 * What a platform admin can look at across every store: who scanned an invoice
 * or checked a delivery and when, and how much the app is used. All of it is
 * read only, behind requirePlatformAdmin.
 *
 * Stores asked for their records to stay private, and the privacy policy says
 * they do. Never add suppliers, items, prices, totals, invoice numbers or
 * pictures here.
 */
const PAGE_SIZE = 25;

const listSchema = z.object({
  account: z.string().uuid().optional(),
  store: z.string().uuid().optional(),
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

export async function listAdminInvoices(req: Request, res: Response) {
  const filter = readList(req);
  const stores = await storeScope(filter);
  let query = supabase
    .from("invoices")
    .select(
      "id, status, source_type, created_at, created_by, store_id, stores!inner(name, account_id), deliveries(status, created_at, delivery_line_items(confirmed_quantity, invoice_line_items(quantity)))",
      { count: "exact" },
    )
    .order("created_at", { ascending: false })
    .order("id");
  if (stores) query = query.in("store_id", stores);
  if (filter.status === "draft" || filter.status === "confirmed") query = query.eq("status", filter.status);
  if (filter.status === "unchecked") query = query.eq("status", "confirmed").is("deliveries", null);

  const from = (filter.page - 1) * PAGE_SIZE;
  const { data, error, count } = await query.range(from, from + PAGE_SIZE - 1);
  // Past the last page is an empty page, not a failure.
  if (error && error.code !== "PGRST103") throw new ApiError(500, error.message);

  type Row = {
    id: string; status: string; source_type: string; created_at: string; created_by: string | null; store_id: string;
    stores: { name: string; account_id: string }; deliveries: { status: string; created_at: string; delivery_line_items: LineForCount[] }[];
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
          store_name: row.stores.name,
          store_id: row.store_id,
          account_id: row.stores.account_id,
          status: row.status,
          source_type: row.source_type,
          delivery_status: delivery ? rollupDeliveryStatus(delivery.delivery_line_items, delivery.status) : null,
          created_at: row.created_at,
          created_by_name: row.created_by ? (names.get(row.created_by) ?? null) : null,
        };
      }),
    },
  });
}

export async function listAdminDeliveries(req: Request, res: Response) {
  const filter = readList(req);
  const stores = await storeScope(filter);
  let query = supabase
    .from("deliveries")
    .select(
      "id, status, created_at, created_by, store_id, stores!inner(name, account_id), delivery_line_items(confirmed_quantity, invoice_line_items(quantity))",
      { count: "exact" },
    )
    .order("created_at", { ascending: false })
    .order("id");
  if (stores) query = query.in("store_id", stores);
  if (filter.status === "verified" || filter.status === "discrepancy") query = query.eq("status", filter.status);

  const from = (filter.page - 1) * PAGE_SIZE;
  const { data, error, count } = await query.range(from, from + PAGE_SIZE - 1);
  if (error && error.code !== "PGRST103") throw new ApiError(500, error.message);
  type Row = {
    id: string; status: string; created_at: string; created_by: string | null; store_id: string;
    stores: { name: string; account_id: string }; delivery_line_items: LineForCount[];
  };
  const rows = (data ?? []) as unknown as Row[];
  const names = await creatorNameMap(rows.map((row) => row.created_by));
  res.json({
    data: {
      total: count ?? 0,
      page_size: PAGE_SIZE,
      rows: rows.map((row) => ({
        id: row.id,
        store_name: row.stores.name,
        store_id: row.store_id,
        account_id: row.stores.account_id,
        status: rollupDeliveryStatus(row.delivery_line_items, row.status),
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
    supabase.from("invoices").select("id, created_at, created_by, stores(id, name, account_id)").order("created_at", { ascending: false }).limit(LIMIT),
    supabase.from("deliveries").select("id, status, created_at, created_by, stores(id, name, account_id), delivery_line_items(confirmed_quantity, invoice_line_items(quantity))").order("created_at", { ascending: false }).limit(LIMIT),
    supabase.from("stores").select("id, account_id, name, created_at").order("created_at", { ascending: false }).limit(LIMIT),
    supabase.from("credits").select("id, closed_at, stores(id, name, account_id)").eq("status", "received").not("closed_at", "is", null).order("closed_at", { ascending: false }).limit(LIMIT),
  ]);
  const failed = invoices.error ?? deliveries.error ?? stores.error ?? credits.error;
  if (failed) throw new ApiError(500, failed.message);

  type InStore = { id: string; name: string; account_id: string } | null;
  const invoiceRows = (invoices.data ?? []) as unknown as { id: string; created_at: string; created_by: string | null; stores: InStore }[];
  const deliveryRows = (deliveries.data ?? []) as unknown as {
    id: string; status: string; created_at: string; created_by: string | null; stores: InStore; delivery_line_items: LineForCount[];
  }[];
  const storeRows = (stores.data ?? []) as { id: string; account_id: string; name: string; created_at: string }[];
  const creditRows = (credits.data ?? []) as unknown as { id: string; closed_at: string; stores: InStore }[];
  const names = await creatorNameMap([...invoiceRows, ...deliveryRows].map((row) => row.created_by));
  const nameOf = (userId: string | null) => (userId ? (names.get(userId) ?? null) : null);
  const at = (store: InStore) => ({ store_name: store?.name ?? "", store_id: store?.id ?? null, account_id: store?.account_id ?? null });

  const events = [
    ...invoiceRows.map((row) => ({ id: row.id, kind: "invoice", at: row.created_at, ...at(row.stores), person: nameOf(row.created_by), status: null as string | null })),
    ...deliveryRows.map((row) => ({
      id: row.id, kind: "delivery", at: row.created_at, ...at(row.stores), person: nameOf(row.created_by), status: rollupDeliveryStatus(row.delivery_line_items, row.status),
    })),
    ...storeRows.map((row) => ({ id: row.id, kind: row.id === row.account_id ? "account" : "store", at: row.created_at, ...at(row), person: null, status: null })),
    ...creditRows.map((row) => ({ id: row.id, kind: "credit", at: row.closed_at, ...at(row.stores), person: null, status: null })),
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
  const scope = await storeScope({ account });
  const own = scope ?? [];

  const [stores, invoices, deliveries, members, credits, margins, devices] = await Promise.all([
    readAll<{ id: string; account_id: string; name: string; created_at: string }>((from, to) => {
      const query = supabase.from("stores").select("id, account_id, name, created_at");
      return (scope ? query.in("id", own) : query).order("id").range(from, to);
    }),
    readAll<{ store_id: string; created_at: string; created_by: string | null }>((from, to) => {
      const query = supabase.from("invoices").select("store_id, created_at, created_by").gte("created_at", since);
      return (scope ? query.in("store_id", own) : query).order("id").range(from, to);
    }),
    readAll<{ store_id: string; status: string; created_at: string; created_by: string | null }>((from, to) => {
      const query = supabase.from("deliveries").select("store_id, status, created_at, created_by").gte("created_at", since);
      return (scope ? query.in("store_id", own) : query).order("id").range(from, to);
    }),
    readAll<{ user_id: string; store_id: string; role: string }>((from, to) => {
      const query = supabase.from("store_members").select("user_id, store_id, role");
      return (scope ? query.in("store_id", own) : query).order("id").range(from, to);
    }),
    readAll<{ store_id: string }>((from, to) => {
      const query = supabase.from("credits").select("store_id");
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
  const buckets = new Map<string, { start: string; invoices: number; deliveries: number; signups: number; active: Set<string> }>();
  for (let day = start; day <= today; day = addDays(day, 1)) {
    const bucket = bucketOf(day, days);
    if (!buckets.has(bucket)) buckets.set(bucket, { start: bucket, invoices: 0, deliveries: 0, signups: 0, active: new Set() });
  }

  const empty = () => ({ invoices: 0, deliveries: 0, discrepancies: 0, active: new Set<string>(), active_people: new Set<string>(), signups: 0 });
  const now = empty();
  const then = empty();
  /** Which period a day is in, or null when it is older than both. */
  const period = (day: string) => (day >= start && day <= today ? now : day >= before && day < start ? then : null);

  const byStore = new Map<string, { invoices: number; deliveries: number }>();
  const storeRow = (id: string) => {
    const row = byStore.get(id) ?? { invoices: 0, deliveries: 0 };
    byStore.set(id, row);
    return row;
  };

  for (const invoice of invoices) {
    const day = localDay(invoice.created_at);
    const target = period(day);
    if (!target) continue;
    target.invoices += 1;
    target.active.add(invoice.store_id);
    if (invoice.created_by) target.active_people.add(invoice.created_by);
    if (target !== now) continue;
    const bucket = buckets.get(bucketOf(day, days))!;
    bucket.invoices += 1;
    bucket.active.add(invoice.store_id);
    storeRow(invoice.store_id).invoices += 1;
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
  const accounts = new Set(stores.map((store) => store.account_id));
  const accountsWith = (ids: Iterable<string | undefined>) => new Set([...ids].filter((id): id is string => !!id && accounts.has(id))).size;
  const phones = new Set(devices.map((device) => device.user_id));
  const summary = (value: ReturnType<typeof empty>) => ({
    invoices: value.invoices,
    deliveries: value.deliveries,
    discrepancies: value.discrepancies,
    active_stores: value.active.size,
    active_people: value.active_people.size,
    signups: value.signups,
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
      .sort((a, b) => b.invoices + b.deliveries - (a.invoices + a.deliveries))
      .slice(0, 8),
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
