import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { comparableCost, type Cost, money, packOf, shelfPrice } from "../utils/cost";
import { loadMargins, type Margins } from "../utils/margins";
import { readAll } from "../utils/page";
import { vendorGroups } from "../utils/vendorNames";

/**
 * Everything known about an account's prices, read once and used for price
 * alerts, supplier comparison, store comparison and savings.
 */
export interface PriceRow {
  store_id: string;
  item_id: string;
  vendor_id: string;
  invoice_id: string;
  price: number;
  pack: number | null;
  date: string;
  cost: Cost;
}

interface Purchase {
  store_id: string;
  item_id: string;
  invoice_id: string;
  date: string;
  packages: number;
  units: number;
}

interface ItemInfo {
  name: string;
  category: string | null;
}

export interface Usage {
  /** Units (or packages, when the size is unknown) the amount is based on. */
  units: number;
  basis: "month" | "delivery";
}

export interface PriceBook {
  accountId: string;
  stores: Map<string, { name: string; archived: boolean }>;
  items: Map<string, ItemInfo>;
  vendors: Map<string, string>;
  /** Supplier folders that are the same company share one id (see vendorGroups). */
  vendorGroup: Map<string, string>;
  invoices: Map<string, string>;
  /** Newest first, one row per item per invoice. */
  rows: PriceRow[];
  purchases: Purchase[];
  firstInvoice: Map<string, string>;
  margins: Margins;
  decided: Set<string>;
  hidden: Map<string, number>;
  barcodes: Map<string, string[]>;
  descriptions: Map<string, string>;
}

const WINDOW_DAYS = 90;
const MONTH_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;
const STALE_DAYS = 60;
const TOO_OLD_DAYS = 180;
/** Half a cent. Smaller differences come from rounding case prices. */
const SAME_PRICE = 0.005;

export async function accountStores(accountId: string) {
  const { data, error } = await supabase
    .from("stores")
    .select("id, name, address, archived_at, created_at")
    .eq("account_id", accountId)
    .order("created_at", { ascending: true });
  if (error) throw new ApiError(500, error.message);
  return (data ?? []) as { id: string; name: string; address: string | null; archived_at: string | null; created_at: string }[];
}

export async function loadPriceBook(accountId: string, now = new Date()): Promise<PriceBook> {
  const stores = await accountStores(accountId);
  const storeIds = stores.map((store) => store.id);
  const since = new Date(now.getTime() - WINDOW_DAYS * DAY).toISOString().slice(0, 10);

  type HistoryRow = {
    store_id: string; item_id: string; vendor_id: string; invoice_id: string; price: number; pack_quantity: number | null; recorded_at: string;
    invoices: { invoice_number: string; created_at: string } | null;
  };
  type LineRow = {
    store_id: string; invoice_id: string; item_id: string | null; vendor_item_id: string | null; raw_name: string; quantity: number; pack_quantity: number | null;
    invoices: { invoice_date: string };
  };

  const [history, lines, items, vendors, vendorItems, barcodes, reviews, hidden, margins, firsts] = await Promise.all([
    readAll<HistoryRow>((from, to) =>
      supabase
        .from("price_history")
        .select("store_id, item_id, vendor_id, invoice_id, price, pack_quantity, recorded_at, invoices(invoice_number, created_at)")
        .in("store_id", storeIds)
        .order("recorded_at", { ascending: false })
        .order("id")
        .range(from, to)
    ),
    readAll<LineRow>((from, to) =>
      supabase
        .from("invoice_line_items")
        .select("store_id, invoice_id, item_id, vendor_item_id, raw_name, quantity, pack_quantity, invoices!inner(invoice_date, status)")
        .in("store_id", storeIds)
        .eq("invoices.status", "confirmed")
        .gte("invoices.invoice_date", since)
        .order("id")
        .range(from, to)
    ),
    readAll<{ id: string; canonical_name: string; category: string | null }>((from, to) =>
      supabase.from("items").select("id, canonical_name, category").eq("store_id", accountId).order("id").range(from, to)
    ),
    readAll<{ id: string; name: string }>((from, to) =>
      supabase.from("vendors").select("id, name").eq("store_id", accountId).order("created_at").order("id").range(from, to)
    ),
    readAll<{ id: string; item_id: string; vendor_id: string; vendor_description: string }>((from, to) =>
      supabase.from("vendor_items").select("id, item_id, vendor_id, vendor_description").eq("store_id", accountId).order("id").range(from, to)
    ),
    readAll<{ item_id: string; barcode: string }>((from, to) =>
      supabase.from("item_barcodes").select("item_id, barcode").eq("account_id", accountId).order("id").range(from, to)
    ),
    readAll<{ store_id: string; item_id: string; vendor_id: string; invoice_id: string }>((from, to) =>
      supabase.from("price_reviews").select("store_id, item_id, vendor_id, invoice_id").in("store_id", storeIds).order("id").range(from, to)
    ),
    readAll<{ store_id: string; item_id: string; unit_cost: number }>((from, to) =>
      supabase.from("hidden_offers").select("store_id, item_id, unit_cost").in("store_id", storeIds).order("item_id").order("store_id").range(from, to)
    ),
    loadMargins(accountId),
    Promise.all(
      storeIds.map(async (id) => {
        const { data, error } = await supabase
          .from("invoices")
          .select("invoice_date")
          .eq("store_id", id)
          .eq("status", "confirmed")
          .order("invoice_date", { ascending: true })
          .limit(1);
        if (error) throw new ApiError(500, error.message);
        return [id, data?.[0]?.invoice_date as string | undefined] as const;
      })
    ),
  ]);

  const itemMap = new Map(items.map((i) => [i.id, { name: i.canonical_name, category: i.category }]));
  const itemOfVendorItem = new Map(vendorItems.map((vi) => [vi.id, vi.item_id]));

  history.sort(
    (a, b) =>
      b.recorded_at.localeCompare(a.recorded_at) || (b.invoices?.created_at ?? "").localeCompare(a.invoices?.created_at ?? "")
  );
  // One invoice can list the same product at several quantity-break prices.
  // Only the first counts, so a price never "changes" within one invoice.
  const seen = new Set<string>();
  const rows: PriceRow[] = [];
  const invoices = new Map<string, string>();
  for (const row of history) {
    const key = `${row.invoice_id}:${row.item_id}`;
    if (seen.has(key)) continue;
    // Credits, returns and free goods are not what the item costs.
    if (!(Number(row.price) > 0)) continue;
    seen.add(key);
    if (row.invoices) invoices.set(row.invoice_id, row.invoices.invoice_number);
    rows.push({
      store_id: row.store_id,
      item_id: row.item_id,
      vendor_id: row.vendor_id,
      invoice_id: row.invoice_id,
      price: Number(row.price),
      pack: packOf(row.pack_quantity, itemMap.get(row.item_id)?.name ?? ""),
      date: row.recorded_at.slice(0, 10),
      cost: comparableCost(row.price, row.pack_quantity, itemMap.get(row.item_id)?.name ?? ""),
    });
  }

  const purchases: Purchase[] = [];
  for (const line of lines) {
    const itemId = line.item_id ?? (line.vendor_item_id ? itemOfVendorItem.get(line.vendor_item_id) : undefined);
    if (!itemId) continue;
    const packages = Number(line.quantity);
    purchases.push({
      store_id: line.store_id,
      item_id: itemId,
      invoice_id: line.invoice_id,
      date: line.invoices.invoice_date,
      packages,
      units: packages * (packOf(line.pack_quantity, itemMap.get(itemId)?.name ?? line.raw_name) ?? 1),
    });
  }

  const barcodeMap = new Map<string, string[]>();
  for (const row of barcodes) barcodeMap.set(row.item_id, [...(barcodeMap.get(row.item_id) ?? []), row.barcode]);

  return {
    accountId,
    stores: new Map(stores.map((s) => [s.id, { name: s.name, archived: !!s.archived_at }])),
    items: itemMap,
    vendors: new Map(vendors.map((v) => [v.id, v.name])),
    vendorGroup: vendorGroups(vendors),
    invoices,
    rows,
    purchases,
    firstInvoice: new Map(firsts.filter((f): f is readonly [string, string] => !!f[1])),
    margins,
    decided: new Set(reviews.map((r) => `${r.store_id}:${r.item_id}:${r.vendor_id}:${r.invoice_id}`)),
    hidden: new Map(hidden.map((h) => [`${h.store_id}:${h.item_id}`, Number(h.unit_cost)])),
    barcodes: barcodeMap,
    descriptions: new Map(vendorItems.map((vi) => [`${vi.item_id}:${vi.vendor_id}`, vi.vendor_description])),
  };
}

/**
 * How much of an item a store buys. A month needs 30 days of invoices and at
 * least three purchases. Before that, only what is on the given invoice
 * counts, so a new store never sees a guess.
 */
export function usageOf(book: PriceBook, storeId: string, itemId: string, invoiceId: string, perUnit: boolean, now = new Date()): Usage {
  const bought = book.purchases.filter((p) => p.store_id === storeId && p.item_id === itemId);
  const amount = (list: Purchase[]) => list.reduce((sum, p) => sum + (perUnit ? p.units : p.packages), 0);
  const first = book.firstInvoice.get(storeId);
  const days = first ? Math.min(WINDOW_DAYS, Math.floor((now.getTime() - new Date(first).getTime()) / DAY)) : 0;
  if (days >= MONTH_DAYS && new Set(bought.map((p) => p.invoice_id)).size >= 3) {
    return { units: (amount(bought) / days) * MONTH_DAYS, basis: "month" };
  }
  return { units: amount(bought.filter((p) => p.invoice_id === invoiceId)), basis: "delivery" };
}

function groupByItem(rows: PriceRow[]): Map<string, PriceRow[]> {
  const groups = new Map<string, PriceRow[]>();
  for (const row of rows) {
    const list = groups.get(row.item_id);
    if (list) list.push(row);
    else groups.set(row.item_id, [row]);
  }
  return groups;
}

/** The supplier a folder belongs to, so "BURKE'S" and "Burke's Distributors" are one. */
export function supplierOf(book: PriceBook, vendorId: string): string {
  return book.vendorGroup.get(vendorId) ?? vendorId;
}

/** Newest price from each supplier, cheapest first. Both sides must be priced the same way. */
export function supplierPrices(book: PriceBook, itemId: string, now = new Date()) {
  const latest = new Map<string, PriceRow>();
  for (const row of book.rows) {
    const supplier = supplierOf(book, row.vendor_id);
    if (row.item_id === itemId && !latest.has(supplier)) latest.set(supplier, row);
  }
  return [...latest.values()]
    .map((row) => ({
      vendor_id: row.vendor_id,
      supplier_id: supplierOf(book, row.vendor_id),
      vendor_name: book.vendors.get(row.vendor_id) ?? "Unknown supplier",
      description: book.descriptions.get(`${itemId}:${row.vendor_id}`) ?? null,
      price: row.price,
      pack_quantity: row.pack,
      unit_cost: row.cost.amount,
      per_unit: row.cost.perUnit,
      date: row.date,
      stale: now.getTime() - new Date(row.date).getTime() > STALE_DAYS * DAY,
    }))
    .sort((a, b) => Number(b.per_unit) - Number(a.per_unit) || a.unit_cost - b.unit_cost);
}

export interface CheaperOffer {
  store_id: string;
  store_name: string;
  item_id: string;
  item_name: string;
  current: { vendor_id: string; vendor_name: string; unit_cost: number };
  best: { vendor_id: string; vendor_name: string; unit_cost: number; date: string; stale: boolean };
  per_unit: boolean;
  saving: number;
  saving_percent: number;
  basis: "month" | "delivery";
}

/**
 * Another supplier's price is comparable only when it is a different company
 * and the same package: per item on both sides, and the same count per pack.
 */
function comparable(book: PriceBook, current: PriceRow, offer: ReturnType<typeof supplierPrices>[number]): boolean {
  if (offer.supplier_id === supplierOf(book, current.vendor_id)) return false;
  if (offer.per_unit !== current.cost.perUnit) return false;
  return offer.pack_quantity === current.pack;
}

/** Items a store could buy for less from another supplier it has invoices from. */
export function cheaperOffers(book: PriceBook, storeIds: string[], now = new Date(), withHidden = false): CheaperOffer[] {
  const offers: CheaperOffer[] = [];
  const all = groupByItem(book.rows);
  for (const storeId of storeIds) {
    for (const [itemId, rows] of all) {
      const current = rows.find((row) => row.store_id === storeId);
      if (!current) continue;
      const best = supplierPrices(book, itemId, now).find(
        (offer) =>
          comparable(book, current, offer) &&
          now.getTime() - new Date(offer.date).getTime() <= TOO_OLD_DAYS * DAY
      );
      if (!best || current.cost.amount - best.unit_cost < SAME_PRICE) continue;
      const hiddenAt = book.hidden.get(`${storeId}:${itemId}`);
      if (!withHidden && hiddenAt != null && best.unit_cost > hiddenAt - SAME_PRICE) continue;
      const usage = usageOf(book, storeId, itemId, current.invoice_id, current.cost.perUnit, now);
      offers.push({
        store_id: storeId,
        store_name: book.stores.get(storeId)?.name ?? "",
        item_id: itemId,
        item_name: book.items.get(itemId)?.name ?? "Unknown item",
        current: {
          vendor_id: current.vendor_id,
          vendor_name: book.vendors.get(current.vendor_id) ?? "Unknown supplier",
          unit_cost: current.cost.amount,
        },
        best: { vendor_id: best.vendor_id, vendor_name: best.vendor_name, unit_cost: best.unit_cost, date: best.date, stale: best.stale },
        per_unit: current.cost.perUnit,
        saving: money((current.cost.amount - best.unit_cost) * usage.units),
        saving_percent: ((current.cost.amount - best.unit_cost) / current.cost.amount) * 100,
        basis: usage.basis,
      });
    }
  }
  return offers.sort((a, b) => b.saving - a.saving);
}

export interface PriceAlert {
  store_id: string;
  store_name: string;
  item_id: string;
  item_name: string;
  category: string | null;
  sku: string | null;
  vendor_id: string;
  vendor_name: string;
  previous_vendor_name: string;
  price_basis: "each" | "package";
  margin_percent: number | null;
  margin_category: string | null;
  earlier_price: number | null;
  previous_price: number;
  new_price: number;
  suggested_price: number | null;
  source_invoice_id: string;
  source_invoice_number: string | null;
  changed_at: string;
  /** What an unchanged shelf price costs the store. Zero when the cost fell. */
  loss: number;
  loss_basis: "month" | "delivery";
  cheaper: { vendor_name: string; unit_cost: number } | null;
}

/**
 * The newest price change of one item, from its rows newest first. `latest` is
 * the first invoice with the price the store pays now, so an alert stays until
 * someone answers it, even when another invoice with the same price comes in.
 */
function lastChange(rows: PriceRow[], now: Date) {
  const newest = rows[0];
  if (!newest) return null;
  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i]!;
    // A can and a case are not the same price. Wait until both sides are
    // priced the same way instead of reporting $3 against $40. A different
    // pack size needs a person to check it before it counts as a new price.
    if (row.cost.perUnit !== newest.cost.perUnit || row.pack !== newest.pack) return null;
    if (money(row.cost.amount) === money(newest.cost.amount)) continue;
    const latest = rows[i - 1]!;
    // Old news: the price has been steady for a month since.
    if (i > 1 && now.getTime() - new Date(latest.date).getTime() > MONTH_DAYS * DAY) return null;
    return { latest, previous: row, earlier: rows[i + 1] };
  }
  return null;
}

/**
 * An alert is the two newest prices a store paid one supplier for an item
 * disagreeing. A different supplier's price is a comparison, not a price
 * change, and shows up in cheaperOffers instead.
 */
export function priceAlerts(
  book: PriceBook,
  storeIds: string[],
  options: { onlyInvoices?: Set<string>; dismissed?: Set<string>; withDecided?: boolean; now?: Date } = {}
): PriceAlert[] {
  const now = options.now ?? new Date();
  const alerts: PriceAlert[] = [];
  for (const storeId of storeIds) {
    const own = book.rows.filter(
      (row) => row.store_id === storeId && (!options.onlyInvoices || options.onlyInvoices.has(row.invoice_id))
    );
    for (const [itemId, all] of groupByItem(own)) {
      const supplier = supplierOf(book, all[0]!.vendor_id);
      const rows = all.filter((row) => supplierOf(book, row.vendor_id) === supplier);
      const change = lastChange(rows, now);
      if (!change) continue;
      const { latest, previous, earlier } = change;
      const key = `${storeId}:${itemId}:${latest.vendor_id}:${latest.invoice_id}`;
      if (!options.withDecided && book.decided.has(key)) continue;
      if (options.dismissed?.has(key)) continue;

      const item = book.items.get(itemId);
      const margin = book.margins.for(storeId, item?.category ?? null);
      const rise = latest.cost.amount - previous.cost.amount;
      const usage = usageOf(book, storeId, itemId, latest.invoice_id, latest.cost.perUnit, now);
      const cheaper = supplierPrices(book, itemId, now).find(
        (offer) =>
          comparable(book, latest, offer) &&
          latest.cost.amount - offer.unit_cost >= SAME_PRICE &&
          !offer.stale
      );
      alerts.push({
        store_id: storeId,
        store_name: book.stores.get(storeId)?.name ?? "",
        item_id: itemId,
        item_name: item?.name ?? "Unknown item",
        category: item?.category ?? null,
        sku: book.barcodes.get(itemId)?.[0] ?? null,
        vendor_id: latest.vendor_id,
        vendor_name: book.vendors.get(latest.vendor_id) ?? "Unknown vendor",
        previous_vendor_name: book.vendors.get(previous.vendor_id) ?? "Unknown vendor",
        price_basis: latest.cost.perUnit ? "each" : "package",
        margin_percent: margin.percent,
        margin_category: margin.category,
        earlier_price: earlier && earlier.cost.perUnit === latest.cost.perUnit ? money(earlier.cost.amount) : null,
        previous_price: money(previous.cost.amount),
        new_price: money(latest.cost.amount),
        suggested_price: shelfPrice(latest.cost.amount, margin.percent),
        source_invoice_id: latest.invoice_id,
        source_invoice_number: book.invoices.get(latest.invoice_id) ?? null,
        changed_at: latest.date,
        loss: rise > 0 ? money(rise * usage.units) : 0,
        loss_basis: usage.basis,
        cheaper: cheaper ? { vendor_name: cheaper.vendor_name, unit_cost: cheaper.unit_cost } : null,
      });
    }
  }
  return alerts.sort((a, b) => b.changed_at.localeCompare(a.changed_at) || a.item_name.localeCompare(b.item_name));
}

/** The newest cost of an item in each store that buys it, cheapest first. */
export function storePrices(book: PriceBook, itemId: string, storeIds: string[]) {
  return storeIds
    .map((storeId) => book.rows.find((row) => row.item_id === itemId && row.store_id === storeId))
    .filter((row): row is PriceRow => !!row)
    .map((row) => ({
      store_id: row.store_id,
      store_name: book.stores.get(row.store_id)?.name ?? "",
      vendor_name: book.vendors.get(row.vendor_id) ?? "Unknown supplier",
      unit_cost: row.cost.amount,
      per_unit: row.cost.perUnit,
      date: row.date,
    }))
    .sort((a, b) => a.unit_cost - b.unit_cost);
}

/** Items that at least two stores buy at different costs. */
export function storeDifferences(book: PriceBook, storeIds: string[]) {
  return [...new Set(book.rows.map((row) => row.item_id))]
    .map((itemId) => ({
      item_id: itemId,
      item_name: book.items.get(itemId)?.name ?? "Unknown item",
      stores: storePrices(book, itemId, storeIds),
    }))
    .filter(({ stores }) => {
      const same = stores.every((s) => s.per_unit === stores[0]!.per_unit);
      return stores.length > 1 && same && stores.at(-1)!.unit_cost - stores[0]!.unit_cost >= SAME_PRICE;
    })
    .map((row) => ({
      ...row,
      difference_percent: ((row.stores.at(-1)!.unit_cost - row.stores[0]!.unit_cost) / row.stores[0]!.unit_cost) * 100,
    }))
    .sort((a, b) => b.difference_percent - a.difference_percent);
}
