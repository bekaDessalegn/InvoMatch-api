import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { assertCanEdit, creatorScope, ownedInvoiceIds, visibleItemIds } from "../utils/access";
import { readAll } from "../utils/page";

const createItemSchema = z.object({
  canonical_name: z.string().min(1),
  category: z.string().nullable().optional(),
});

const updateItemSchema = createItemSchema.partial();

interface PriceHistoryRow {
  item_id: string;
  vendor_id: string;
  invoice_id: string;
  price: number;
  pack_quantity: number | null;
  recorded_at: string;
  vendors: { name: string } | null;
}

interface VendorItemRow {
  item_id: string;
  vendor_id: string;
  vendor_sku: string | null;
}

/**
 * Computes each item's `current_cost`/`previous_cost` (latest two
 * price_history entries, most recent vendor wins ties), `vendor_name`, and
 * `sku` for display. Aggregated in JS from a couple of store-scoped queries
 * rather than a DB view, since catalog sizes here stay small.
 */
async function attachItemAggregates(
  accountId: string,
  storeIds: string[],
  items: Record<string, unknown>[],
  invoiceIds?: string[]
) {
  if (items.length === 0) return items;

  const only = invoiceIds ? new Set(invoiceIds) : undefined;
  const [history, vendorItems, barcodes] = await Promise.all([
    readAll<PriceHistoryRow>((from, to) =>
      supabase
        .from("price_history")
        .select("item_id, vendor_id, invoice_id, price, pack_quantity, recorded_at, vendors(name)")
        .in("store_id", storeIds)
        .order("recorded_at", { ascending: false })
        .order("id")
        .range(from, to)
    ),
    readAll<VendorItemRow>((from, to) =>
      supabase.from("vendor_items").select("item_id, vendor_id, vendor_sku").eq("store_id", accountId).order("id").range(from, to)
    ),
    readAll<{ item_id: string; barcode: string }>((from, to) =>
      supabase.from("item_barcodes").select("item_id, barcode").eq("account_id", accountId).order("id").range(from, to)
    ),
  ]);
  const barcodeByItem = new Map(barcodes.map((row) => [row.item_id, row.barcode]));

  // Same rule as priceBook.ts — collapse
  // multiple lines of the same invoice down to one row per invoice so
  // current/previous cost reflect two different invoices, not two lines of
  // the same one.
  const historyByItem = new Map<string, PriceHistoryRow[]>();
  const seenInvoicesByItem = new Map<string, Set<string>>();
  for (const row of history) {
    if (only && !only.has(row.invoice_id)) continue;
    const seenInvoices = seenInvoicesByItem.get(row.item_id) ?? new Set<string>();
    if (seenInvoices.has(row.invoice_id)) continue;
    seenInvoices.add(row.invoice_id);
    seenInvoicesByItem.set(row.item_id, seenInvoices);

    const list = historyByItem.get(row.item_id) ?? [];
    list.push(row);
    historyByItem.set(row.item_id, list);
  }

  const skuByItemVendor = new Map<string, string | null>();
  for (const vi of vendorItems) {
    skuByItemVendor.set(`${vi.item_id}:${vi.vendor_id}`, vi.vendor_sku);
  }

  return items.map((item) => {
    const rows = historyByItem.get(item.id as string) ?? [];
    const [latest, previous] = rows; // already sorted most-recent-first
    return {
      ...item,
      current_cost: latest ? latest.price : null,
      previous_cost: previous ? previous.price : null,
      vendor_name: latest?.vendors?.name ?? null,
      current_pack_quantity: latest?.pack_quantity ?? null,
      previous_pack_quantity: previous?.pack_quantity ?? null,
      vendor_id: latest?.vendor_id ?? null,
      sku: (latest ? skuByItemVendor.get(`${item.id}:${latest.vendor_id}`) : null) ?? barcodeByItem.get(item.id as string) ?? null,
      last_invoice_date: latest ? latest.recorded_at : null,
    };
  });
}

export async function listItems(req: Request, res: Response) {
  const ownerId = creatorScope(req);
  let query = supabase.from("items").select("*").eq("store_id", req.accountId!).order("canonical_name", { ascending: true });
  if (ownerId) {
    const ids = await visibleItemIds(req.accountId!, req.storeIds!, ownerId);
    if (ids.length === 0) {
      res.json({ data: [] });
      return;
    }
    query = query.in("id", ids);
  }

  const { data, error } = await query;
  if (error) throw new ApiError(500, error.message);
  const invoiceIds = ownerId ? await ownedInvoiceIds(req.storeIds!, ownerId) : undefined;
  res.json({ data: await attachItemAggregates(req.accountId!, req.storeIds!, data ?? [], invoiceIds) });
}

export async function getItem(req: Request, res: Response) {
  const { data, error } = await supabase
    .from("items")
    .select("*")
    .eq("id", req.params.id)
    .eq("store_id", req.accountId!)
    .maybeSingle();

  if (error) throw new ApiError(500, error.message);
  if (!data) throw new ApiError(404, "Item not found");
  const ownerId = creatorScope(req);
  if (ownerId && !(await visibleItemIds(req.accountId!, req.storeIds!, ownerId)).includes(data.id)) {
    throw new ApiError(404, "Item not found");
  }
  const invoiceIds = ownerId ? await ownedInvoiceIds(req.storeIds!, ownerId) : undefined;
  const [withAggregates] = await attachItemAggregates(req.accountId!, req.storeIds!, [data], invoiceIds);
  res.json({ data: withAggregates });
}

export async function getItemPriceHistory(req: Request, res: Response) {
  const itemId = req.params.id as string;
  const ownerId = creatorScope(req);
  if (ownerId && !(await visibleItemIds(req.accountId!, req.storeIds!, ownerId)).includes(itemId)) {
    throw new ApiError(404, "Item not found");
  }

  let historyQuery = supabase
    .from("price_history")
    .select("price, pack_quantity, recorded_at, invoice_id, store_id, invoices(invoice_number), vendors(name)")
    .eq("item_id", itemId)
    .in("store_id", req.storeIds!)
    .order("recorded_at", { ascending: true });
  if (ownerId) {
    const invoiceIds = await ownedInvoiceIds(req.storeIds!, ownerId);
    if (invoiceIds.length === 0) {
      res.json({ data: [] });
      return;
    }
    historyQuery = historyQuery.in("invoice_id", invoiceIds);
  }

  const { data, error } = await historyQuery;

  if (error) throw new ApiError(500, error.message);

  // Same collapse as attachItemAggregates: one chart point per invoice,
  // not one per matching line item within an invoice.
  const seenInvoices = new Set<string>();
  const deduped = (data ?? []).filter((row) => {
    if (seenInvoices.has(row.invoice_id as string)) return false;
    seenInvoices.add(row.invoice_id as string);
    return true;
  });

  res.json({ data: deduped });
}

export async function createItem(req: Request, res: Response) {
  const parsed = createItemSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid item payload", parsed.error.flatten());

  const { data, error } = await supabase
    .from("items")
    .insert({ ...parsed.data, store_id: req.accountId!, created_by: req.userId! })
    .select("*")
    .single();

  if (error) throw new ApiError(500, error.message);
  res.status(201).json({ data });
}

export async function updateItem(req: Request, res: Response) {
  const parsed = updateItemSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid item payload", parsed.error.flatten());

  const { data: existing, error: existingError } = await supabase
    .from("items")
    .select("created_by")
    .eq("id", req.params.id)
    .eq("store_id", req.accountId!)
    .maybeSingle();
  if (existingError) throw new ApiError(500, existingError.message);
  if (!existing) throw new ApiError(404, "Item not found");
  assertCanEdit(req, existing.created_by);

  const { data, error } = await supabase
    .from("items")
    .update(parsed.data)
    .eq("id", req.params.id)
    .eq("store_id", req.accountId!)
    .select("*")
    .maybeSingle();

  if (error) throw new ApiError(500, error.message);
  if (!data) throw new ApiError(404, "Item not found");
  res.json({ data });
}

export async function deleteItem(req: Request, res: Response) {
  const { data: existing, error: existingError } = await supabase
    .from("items")
    .select("created_by")
    .eq("id", req.params.id)
    .eq("store_id", req.accountId!)
    .maybeSingle();
  if (existingError) throw new ApiError(500, existingError.message);
  if (!existing) throw new ApiError(404, "Item not found");
  assertCanEdit(req, existing.created_by);

  const { error } = await supabase.from("items").delete().eq("id", req.params.id).eq("store_id", req.accountId!);

  if (error) throw new ApiError(500, error.message);
  res.status(204).send();
}

const mergeSchema = z.object({ into: z.string().uuid() });

/** POST /items/:id/merge — two names for one product become one item. */
export async function mergeItem(req: Request, res: Response) {
  const parsed = mergeSchema.safeParse(req.body);
  if (!parsed.success || parsed.data.into === req.params.id) throw new ApiError(400, "Pick another item to join with");
  const { error } = await supabase.rpc("merge_items", { source: req.params.id, target: parsed.data.into, account: req.accountId! });
  if (error) throw new ApiError(/not found/i.test(error.message) ? 404 : 500, error.message);
  req.params.id = parsed.data.into;
  await getItem(req, res);
}
