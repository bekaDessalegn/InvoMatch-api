import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { categorizeItems } from "../services/categorize";
import { syncMissingCredit } from "../services/credits";
import { knownItem, loadCatalog, matchLine } from "../services/matching";
import { notifyPrices } from "../services/notifications";
import { signStoragePath } from "../services/storage";
import { barcodeForms, barcodeKey } from "../utils/barcode";
import { nameKey } from "../utils/productNames";
import { sortByCreatedAt } from "../utils/order";
import { assertCanChangeInvoice, assertCanEdit, creatorScope, withCreatorNames } from "../utils/access";
import { type DeliveryLineForStatus, rollupDeliveryStatus } from "../utils/deliveryStatus";
import { inferPackQuantity } from "../utils/packQuantity";
import { sameVendor } from "../utils/vendorNames";

const lineItemSchema = z.object({
  id: z.string().uuid().optional(),
  vendor_item_id: z.string().uuid().nullable().optional(),
  raw_name: z.string().min(1),
  quantity: z.number(),
  unit_price: z.number(),
  pack_quantity: z.number().positive().nullable().optional(),
  // Older versions of the app send none of these.
  item_id: z.string().uuid().nullable().optional(),
  is_new_item: z.boolean().optional(),
  category: z.string().max(40).nullable().optional(),
  barcode: z.string().max(40).nullable().optional(),
});

const createInvoiceSchema = z.object({
  vendor_id: z.string().uuid(),
  invoice_number: z.string().min(1),
  invoice_date: z.string(), // ISO date
  source_type: z.enum(["photo", "pdf"]),
  status: z.enum(["draft", "confirmed"]).optional().default("draft"),
  subtotal: z.number(),
  tax: z.number(),
  total: z.number(),
  // Storage paths returned by POST /invoices/parse — not public URLs.
  photo_paths: z.array(z.string()).optional().default([]),
  line_items: z.array(lineItemSchema).optional().default([]),
});

const updateInvoiceSchema = z.object({
  vendor_id: z.string().uuid().optional(),
  invoice_number: z.string().min(1).optional(),
  invoice_date: z.string().optional(),
  subtotal: z.number().optional(),
  tax: z.number().optional(),
  total: z.number().optional(),
  line_items: z.array(lineItemSchema).min(1).optional(),
});

const INVOICE_SELECT = "*, vendors(name), invoice_line_items(*, items(canonical_name, category))";

/** Replaces each invoice's stored photo paths with short-lived signed URLs. */
async function signInvoicePhotos<T extends { photo_paths: string[] }>(
  invoices: T[]
): Promise<(T & { photo_urls: (string | null)[] })[]> {
  return Promise.all(
    invoices.map(async (inv) => ({
      ...inv,
      photo_urls: await Promise.all(inv.photo_paths.map((path) => signStoragePath("invoice-photos", path))),
    }))
  );
}

/**
 * Attaches each invoice's most recent delivery status, so the app can tell
 * "confirmed, nothing delivered/verified yet" apart from "confirmed and the
 * delivery was actually checked against it" — a confirmed invoice on its
 * own isn't a success state, a verified delivery is.
 */
async function attachDeliveryStatus<T extends { id: string }>(
  invoices: T[]
): Promise<(T & { delivery_status: string | null })[]> {
  if (invoices.length === 0) return [];

  type Row = { id: string; invoice_id: string; status: string; created_at: string; delivery_line_items: DeliveryLineForStatus[] | null };
  const deliveries: Row[] = [];
  // A long list of ids does not fit in one address, so ask in groups.
  for (let from = 0; from < invoices.length; from += 100) {
    const { data, error } = await supabase
      .from("deliveries")
      .select("id, invoice_id, status, created_at, delivery_line_items(confirmed_quantity, invoice_line_items(quantity))")
      .in("invoice_id", invoices.slice(from, from + 100).map((inv) => inv.id))
      .order("created_at", { ascending: false });
    if (error) throw new ApiError(500, error.message);
    deliveries.push(...((data ?? []) as unknown as Row[]));
  }

  const latestByInvoice = new Map<string, Row>();
  for (const delivery of deliveries) {
    if (!latestByInvoice.has(delivery.invoice_id)) latestByInvoice.set(delivery.invoice_id, delivery);
  }

  const statusByInvoice = new Map<string, string>();
  const stale: { id: string; status: string }[] = [];
  for (const [invoiceId, delivery] of latestByInvoice) {
    const status = rollupDeliveryStatus(delivery.delivery_line_items, delivery.status);
    statusByInvoice.set(invoiceId, status);
    if (status !== delivery.status) stale.push({ id: delivery.id, status });
  }

  await Promise.all(
    stale.map((row) =>
      supabase.from("deliveries").update({ status: row.status }).eq("id", row.id)
    )
  );

  return invoices.map((inv) => ({ ...inv, delivery_status: statusByInvoice.get(inv.id) ?? null }));
}

export async function listInvoices(req: Request, res: Response) {
  let query = supabase
    .from("invoices")
    .select("*, vendors(name)")
    .in("store_id", req.storeIds!)
    .order("created_at", { ascending: false });

  if (req.query.vendor_id) {
    query = query.eq("vendor_id", req.query.vendor_id as string);
  }
  if (req.query.status) {
    query = query.eq("status", req.query.status as string);
  }
  const ownerId = creatorScope(req);
  if (ownerId) query = query.eq("created_by", ownerId);

  const { data, error } = await query;
  if (error) throw new ApiError(500, error.message);
  const withPhotos = await signInvoicePhotos(data ?? []);
  res.json({ data: await attachDeliveryStatus(await withCreatorNames(withPhotos)) });
}

export async function getInvoice(req: Request, res: Response) {
  const { data, error } = await supabase
    .from("invoices")
    .select(INVOICE_SELECT)
    .eq("id", req.params.id)
    .eq("store_id", req.storeId!)
    .maybeSingle();

  if (error) throw new ApiError(500, error.message);
  if (!data) throw new ApiError(404, "Invoice not found");
  const ownerId = creatorScope(req);
  if (ownerId && data.created_by !== ownerId) throw new ApiError(404, "Invoice not found");
  const ordered = {
    ...data,
    invoice_line_items: sortByCreatedAt(data.invoice_line_items),
  };
  const [withSignedPhoto] = await signInvoicePhotos([ordered]);
  const [withDeliveryStatus] = await attachDeliveryStatus([withSignedPhoto]);
  const [named] = await withCreatorNames([withDeliveryStatus]);
  res.json({ data: { ...named, invoice_line_items: await withBarcodes(ordered.invoice_line_items) } });
}

/** Every barcode known for each line's product, for checking a delivery by scanning. */
async function withBarcodes<T extends { item_id: string | null; barcode: string | null }>(lines: T[]) {
  const itemIds = [...new Set(lines.flatMap((line) => (line.item_id ? [line.item_id] : [])))];
  const { data, error } =
    itemIds.length === 0
      ? { data: [], error: null }
      : await supabase.from("item_barcodes").select("item_id, barcode").in("item_id", itemIds);
  if (error) throw new ApiError(500, error.message);
  return lines.map((line) => ({
    ...line,
    barcodes: [
      ...new Set([
        ...(data ?? []).filter((row) => row.item_id === line.item_id).map((row) => row.barcode as string),
        ...(line.barcode ? [line.barcode] : []),
      ]),
    ],
  }));
}

const matchSchema = z.object({
  vendor_id: z.string().uuid().nullable().optional(),
  lines: z.array(lineItemSchema.pick({ raw_name: true, barcode: true, item_id: true, is_new_item: true })).max(500),
});

/** POST /invoices/match — which catalog item each line is, or might be. */
export async function matchInvoiceLines(req: Request, res: Response) {
  const parsed = matchSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid lines", parsed.error.flatten());
  const catalog = await loadCatalog(req.accountId!);
  res.json({ data: parsed.data.lines.map((line) => matchLine(catalog, parsed.data.vendor_id ?? null, line)) });
}

const barcodeSchema = z.object({ invoice_line_item_id: z.string().uuid(), barcode: z.string() });

/**
 * POST /invoices/:id/barcodes — remembers which product a scanned barcode is,
 * so the next delivery recognizes it.
 */
export async function learnBarcode(req: Request, res: Response) {
  const parsed = barcodeSchema.safeParse(req.body);
  const key = parsed.success ? barcodeKey(parsed.data.barcode) : null;
  if (!parsed.success || !key) throw new ApiError(400, "That barcode can't be read. Try again.");
  const { data: line, error } = await supabase
    .from("invoice_line_items")
    .select("item_id, invoices!inner(created_by)")
    .eq("id", parsed.data.invoice_line_item_id)
    .eq("invoice_id", req.params.id)
    .eq("store_id", req.storeId!)
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!line) throw new ApiError(404, "That item is not on this invoice");
  assertCanEdit(req, (line.invoices as unknown as { created_by: string | null }).created_by);
  // Drafts have no catalog item yet. The count still works, it is just not remembered.
  if (line.item_id) await saveBarcode(req.accountId!, line.item_id as string, key);
  res.status(204).send();
}

async function saveBarcode(accountId: string, itemId: string, barcode: string): Promise<void> {
  const { error } = await supabase
    .from("item_barcodes")
    .upsert({ account_id: accountId, item_id: itemId, barcode }, { onConflict: "account_id,barcode" });
  if (error) throw new ApiError(500, error.message);
}

export async function createInvoice(req: Request, res: Response) {
  const parsed = createInvoiceSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid invoice payload", parsed.error.flatten());

  const { line_items, ...invoiceFields } = parsed.data;
  const storeId = req.storeId!;
  await assertOwnVendor(req, invoiceFields.vendor_id);
  await assertOwnItems(req, line_items);
  await assertNotSaved(storeId, invoiceFields.vendor_id, invoiceFields.invoice_number);

  const { data: invoice, error: invoiceError } = await supabase
    .from("invoices")
    .insert({ ...invoiceFields, store_id: storeId, created_by: req.userId! })
    .select("*")
    .single();

  if (invoiceError) throw new ApiError(500, invoiceError.message);

  if (line_items.length > 0) {
    const stamp = Date.now();
    const rows = line_items.map((li, index) => ({
      vendor_item_id: li.vendor_item_id,
      raw_name: li.raw_name,
      quantity: li.quantity,
      unit_price: li.unit_price,
      pack_quantity: li.pack_quantity === undefined ? inferPackQuantity(li.raw_name) : li.pack_quantity,
      ...matchFields(li),
      invoice_id: invoice.id,
      store_id: storeId,
      total_price: li.quantity * li.unit_price,
      // 1ms apart so a later read can restore top-to-bottom invoice order.
      created_at: new Date(stamp + index).toISOString(),
    }));

    const { error: lineItemsError } = await supabase.from("invoice_line_items").insert(rows);
    if (lineItemsError) throw new ApiError(500, lineItemsError.message);
  }

  res.status(201).json({ data: invoice });
}

export async function updateInvoice(req: Request, res: Response) {
  const parsed = updateInvoiceSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid invoice payload", parsed.error.flatten());

  const storeId = req.storeId!;
  const { data: existing, error: existingError } = await supabase
    .from("invoices")
    .select("id, created_by, status, vendor_id, invoice_date")
    .eq("id", req.params.id)
    .eq("store_id", storeId)
    .maybeSingle();
  if (existingError) throw new ApiError(500, existingError.message);
  if (!existing) throw new ApiError(404, "Invoice not found");
  await assertCanChangeInvoice(req, existing);

  const { line_items: lineItems, ...fields } = parsed.data;
  if (fields.vendor_id) await assertOwnVendor(req, fields.vendor_id);
  if (lineItems) await assertOwnItems(req, lineItems);
  if (Object.keys(fields).length > 0) {
    const { error } = await supabase.from("invoices").update(fields).eq("id", existing.id).eq("store_id", storeId);
    if (error) throw new ApiError(500, error.message);
  }
  if (lineItems) await replaceInvoiceLines(storeId, existing.id, lineItems);

  if (existing.status === "confirmed") {
    const { error: clearError } = await supabase
      .from("price_history")
      .delete()
      .eq("invoice_id", existing.id)
      .eq("store_id", storeId);
    if (clearError) throw new ApiError(500, clearError.message);

    const { data: fresh, error: freshError } = await supabase
      .from("invoices")
      .select("*, invoice_line_items(*)")
      .eq("id", existing.id)
      .eq("store_id", storeId)
      .single();
    if (freshError) throw new ApiError(500, freshError.message);
    await writePriceHistory(req, fresh);
    await syncMissingCredit(existing.id as string);
  }

  const { data, error } = await supabase
    .from("invoices")
    .select(INVOICE_SELECT)
    .eq("id", existing.id)
    .eq("store_id", storeId)
    .single();
  if (error) throw new ApiError(500, error.message);
  const [withSignedPhoto] = await signInvoicePhotos([
    { ...data, invoice_line_items: sortByCreatedAt(data.invoice_line_items) },
  ]);
  const [withDeliveryStatus] = await attachDeliveryStatus([withSignedPhoto]);
  res.json({ data: withDeliveryStatus });
}

export async function deleteInvoice(req: Request, res: Response) {
  const storeId = req.storeId!;
  const { data: existing, error: existingError } = await supabase
    .from("invoices")
    .select("id, created_by")
    .eq("id", req.params.id)
    .eq("store_id", storeId)
    .maybeSingle();
  if (existingError) throw new ApiError(500, existingError.message);
  if (!existing) throw new ApiError(404, "Invoice not found");
  await assertCanChangeInvoice(req, existing);

  // Nothing left to ask the supplier about. Closed credits keep their record.
  const { error: creditError } = await supabase.from("credits").delete().eq("invoice_id", existing.id).eq("status", "open");
  if (creditError) throw new ApiError(500, creditError.message);
  const { error } = await supabase.from("invoices").delete().eq("id", existing.id).eq("store_id", storeId);
  if (error) throw new ApiError(500, error.message);
  res.status(204).send();
}

/** Only what the app sent, so an older version never clears a match by accident. */
function matchFields(line: z.infer<typeof lineItemSchema>) {
  return {
    ...(line.item_id !== undefined ? { item_id: line.item_id } : {}),
    ...(line.is_new_item !== undefined ? { is_new_item: line.is_new_item } : {}),
    ...(line.category !== undefined ? { category: line.category } : {}),
    ...(line.barcode !== undefined ? { barcode: barcodeKey(line.barcode) } : {}),
  };
}

async function assertOwnVendor(req: Request, vendorId: string): Promise<void> {
  const { data, error } = await supabase.from("vendors").select("id").eq("id", vendorId).eq("store_id", req.accountId!).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!data) throw new ApiError(400, "That supplier does not exist");
}

/**
 * The same invoice number from the same supplier (or another folder of the
 * same supplier) is almost always the same paper scanned twice. Saving it
 * again would count the delivery and its prices twice.
 */
async function assertNotSaved(storeId: string, vendorId: string, invoiceNumber: string): Promise<void> {
  const number = invoiceNumber.trim();
  if (!number) return;
  const { data, error } = await supabase
    .from("invoices")
    .select("id, vendor_id, invoice_date, vendors(name)")
    .eq("store_id", storeId)
    .ilike("invoice_number", number.replace(/[\\%_]/g, (c) => `\\${c}`));
  if (error) throw new ApiError(500, error.message);
  if (!data?.length) return;
  const { data: vendor } = await supabase.from("vendors").select("name").eq("id", vendorId).maybeSingle();
  const match = data.find((invoice) => {
    if (invoice.vendor_id === vendorId) return true;
    const other = invoice.vendors as unknown as { name: string } | null;
    return !!vendor?.name && !!other?.name && sameVendor(vendor.name, other.name);
  });
  if (match) {
    throw new ApiError(
      409,
      `Invoice ${number} from this supplier is already saved. Open it from Invoices instead of saving it again.`,
      { invoice_id: match.id },
      "duplicate_invoice"
    );
  }
}

async function assertOwnItems(req: Request, lines: z.infer<typeof lineItemSchema>[]): Promise<void> {
  const ids = [...new Set(lines.flatMap((line) => (line.item_id ? [line.item_id] : [])))];
  for (let from = 0; from < ids.length; from += 100) {
    const part = ids.slice(from, from + 100);
    const { data, error } = await supabase.from("items").select("id").in("id", part).eq("store_id", req.accountId!);
    if (error) throw new ApiError(500, error.message);
    if ((data ?? []).length !== part.length) throw new ApiError(400, "That item is not in your catalog");
  }
}

async function replaceInvoiceLines(
  storeId: string,
  invoiceId: string,
  lineItems: z.infer<typeof lineItemSchema>[]
) {
  const { data: existing, error } = await supabase
    .from("invoice_line_items")
    .select("id, raw_name")
    .eq("invoice_id", invoiceId)
    .eq("store_id", storeId);
  if (error) throw new ApiError(500, error.message);
  const names = new Map((existing ?? []).map((row) => [row.id as string, row.raw_name as string]));

  const keep = new Set(lineItems.flatMap((line) => (line.id ? [line.id] : [])));
  const remove = (existing ?? []).map((row) => row.id as string).filter((id) => !keep.has(id));
  if (remove.length > 0) {
    const { error: deleteError } = await supabase.from("invoice_line_items").delete().in("id", remove);
    if (deleteError) throw new ApiError(500, deleteError.message);
  }

  const stamp = Date.now();
  for (const [index, line] of lineItems.entries()) {
    const row = {
      raw_name: line.raw_name,
      quantity: line.quantity,
      unit_price: line.unit_price,
      pack_quantity: line.pack_quantity === undefined ? inferPackQuantity(line.raw_name) : line.pack_quantity,
      total_price: line.quantity * line.unit_price,
      ...matchFields(line),
      // A renamed line is another product unless the app says which one.
      ...(line.item_id === undefined && line.id && names.get(line.id) !== line.raw_name ? { item_id: null, vendor_item_id: null } : {}),
    };
    if (line.id && keep.has(line.id)) {
      const { error: updateError } = await supabase
        .from("invoice_line_items")
        .update(row)
        .eq("id", line.id)
        .eq("invoice_id", invoiceId)
        .eq("store_id", storeId);
      if (updateError) throw new ApiError(500, updateError.message);
    } else {
      const { error: insertError } = await supabase.from("invoice_line_items").insert({
        ...row,
        invoice_id: invoiceId,
        store_id: storeId,
        created_at: new Date(stamp + index).toISOString(),
      });
      if (insertError) throw new ApiError(500, insertError.message);
    }
  }
}

/**
 * POST /invoices/:id/confirm
 *
 * Locks in a draft invoice: for every line item, finds or creates the
 * matching canonical `items` row and `vendor_items` link, then records a
 * `price_history` entry. This is what actually powers the catalog and price
 * alerts — nothing shows up there until an invoice is confirmed.
 */
export async function confirmInvoice(req: Request, res: Response) {
  const storeId = req.storeId!;

  const { data: invoice, error: invoiceError } = await supabase
    .from("invoices")
    .select("*, invoice_line_items(*)")
    .eq("id", req.params.id)
    .eq("store_id", storeId)
    .maybeSingle();

  if (invoiceError) throw new ApiError(500, invoiceError.message);
  if (!invoice) throw new ApiError(404, "Invoice not found");
  if (invoice.status === "confirmed") throw new ApiError(400, "Invoice is already confirmed");
  assertCanEdit(req, invoice.created_by);
  await writePriceHistory(req, invoice);

  const { data: confirmed, error: updateError } = await supabase
    .from("invoices")
    .update({ status: "confirmed" })
    .eq("id", invoice.id)
    .select(INVOICE_SELECT)
    .single();
  if (updateError) throw new ApiError(500, updateError.message);

  void afterConfirm(req, invoice.id as string);

  const [withSignedPhoto] = await signInvoicePhotos([
    { ...confirmed, invoice_line_items: sortByCreatedAt(confirmed.invoice_line_items) },
  ]);
  const [withDeliveryStatus] = await attachDeliveryStatus([withSignedPhoto]);
  res.json({ data: withDeliveryStatus });
}

/** The person is not kept waiting for these, and a failure here never loses the invoice. */
async function afterConfirm(req: Request, invoiceId: string): Promise<void> {
  try {
    await Promise.all([
      categorizeItems(req.accountId!),
      notifyPrices({ accountId: req.accountId!, storeId: req.storeId!, invoiceId, actorId: req.userId! }),
    ]);
  } catch (error) {
    console.error("After-confirm work failed", error instanceof Error ? error.message : error);
  }
}

interface SavedLine {
  id: string;
  raw_name: string;
  unit_price: number;
  vendor_item_id: string | null;
  pack_quantity: number | null;
  item_id: string | null;
  is_new_item: boolean;
  category: string | null;
  barcode: string | null;
}

/**
 * Links every line to a catalog item (finding or creating it), remembers what
 * this supplier calls it and its barcode, and records the prices. Reads and
 * writes in bulk: a wholesale invoice can have over 100 lines.
 */
async function writePriceHistory(
  req: Request,
  invoice: { id: string; vendor_id: string; invoice_date: string; invoice_line_items?: SavedLine[] }
) {
  const accountId = req.accountId!;
  const lines = invoice.invoice_line_items ?? [];
  if (lines.length === 0) return;

  const catalog = await loadCatalog(accountId);
  const itemByLine = new Map<string, string>();
  const missing = new Map<string, { name: string; lines: SavedLine[] }>();
  for (const line of lines) {
    const item = knownItem(catalog, invoice.vendor_id, line);
    if (item) {
      itemByLine.set(line.id, item.id);
      continue;
    }
    const key = nameKey(line.raw_name);
    const entry = missing.get(key) ?? { name: line.raw_name.trim() || line.raw_name, lines: [] };
    entry.lines.push(line);
    missing.set(key, entry);
  }

  if (missing.size > 0) {
    const entries = [...missing.values()];
    const { data: created, error } = await supabase
      .from("items")
      .insert(
        entries.map((entry) => ({
          store_id: accountId,
          canonical_name: entry.name,
          category: entry.lines.find((line) => line.category)?.category ?? null,
          created_by: req.userId!,
        }))
      )
      .select("id, canonical_name");
    if (error) throw new ApiError(500, error.message);
    const idByName = new Map((created ?? []).map((row) => [row.canonical_name as string, row.id as string]));
    for (const entry of entries) {
      const id = idByName.get(entry.name);
      if (!id) throw new ApiError(500, `Couldn't add "${entry.name}" to the catalog.`);
      for (const line of entry.lines) itemByLine.set(line.id, id);
    }
  }

  // The category shown on the review screen is the person's choice.
  const moved = new Map<string, Set<string>>();
  for (const line of lines) {
    const itemId = itemByLine.get(line.id)!;
    const known = catalog.byId.get(itemId);
    if (!known || !line.category || line.category === known.category) continue;
    moved.set(line.category, (moved.get(line.category) ?? new Set()).add(itemId));
  }
  for (const [category, ids] of moved) {
    const { error } = await supabase.from("items").update({ category }).in("id", [...ids]).eq("store_id", accountId);
    if (error) throw new ApiError(500, error.message);
  }

  const vendorItemFor = new Map<string, string>();
  for (const row of catalog.vendorItems) {
    if (row.vendor_id === invoice.vendor_id) vendorItemFor.set(`${row.item_id}:${nameKey(row.vendor_description)}`, row.id);
  }
  const toLink = new Map<string, { store_id: string; vendor_id: string; item_id: string; vendor_description: string }>();
  for (const line of lines) {
    const itemId = itemByLine.get(line.id)!;
    const key = `${itemId}:${nameKey(line.raw_name)}`;
    if (!vendorItemFor.has(key)) {
      toLink.set(key, { store_id: accountId, vendor_id: invoice.vendor_id, item_id: itemId, vendor_description: line.raw_name });
    }
  }
  if (toLink.size > 0) {
    const { data, error } = await supabase
      .from("vendor_items")
      .insert([...toLink.values()])
      .select("id, item_id, vendor_description");
    if (error) throw new ApiError(500, error.message);
    for (const row of data ?? []) vendorItemFor.set(`${row.item_id}:${nameKey(row.vendor_description as string)}`, row.id as string);
  }

  const barcodes = new Map<string, string>();
  for (const line of lines) {
    const key = barcodeKey(line.barcode);
    if (key && !barcodeForms(key).some((form) => catalog.byBarcode.has(form))) barcodes.set(key, itemByLine.get(line.id)!);
  }
  if (barcodes.size > 0) {
    const { error } = await supabase
      .from("item_barcodes")
      .upsert([...barcodes].map(([barcode, item_id]) => ({ account_id: accountId, item_id, barcode })), {
        onConflict: "account_id,barcode",
        ignoreDuplicates: true,
      });
    if (error) throw new ApiError(500, error.message);
  }

  const linesByLink = new Map<string, { item_id: string; vendor_item_id: string; ids: string[] }>();
  for (const line of lines) {
    const itemId = itemByLine.get(line.id)!;
    const vendorItemId = vendorItemFor.get(`${itemId}:${nameKey(line.raw_name)}`);
    if (!vendorItemId) throw new ApiError(500, `Couldn't link "${line.raw_name}" to this supplier.`);
    const group = linesByLink.get(vendorItemId) ?? { item_id: itemId, vendor_item_id: vendorItemId, ids: [] };
    group.ids.push(line.id);
    linesByLink.set(vendorItemId, group);
  }
  const results = await Promise.all(
    [...linesByLink.values()].map(({ ids, ...link }) => supabase.from("invoice_line_items").update(link).in("id", ids))
  );
  const linkError = results.find((result) => result.error)?.error;
  if (linkError) throw new ApiError(500, linkError.message);

  const { error: priceError } = await supabase.from("price_history").insert(
    lines.map((line) => ({
      store_id: req.storeId!,
      item_id: itemByLine.get(line.id)!,
      vendor_id: invoice.vendor_id,
      invoice_id: invoice.id,
      price: line.unit_price,
      pack_quantity: line.pack_quantity == null ? null : Number(line.pack_quantity),
      recorded_at: invoice.invoice_date,
    }))
  );
  if (priceError) throw new ApiError(500, priceError.message);
}
