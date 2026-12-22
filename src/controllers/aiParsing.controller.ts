import type { Request, Response } from "express";

import { supabase } from "../db/supabase";
import { analyzeDeliveryPhoto } from "../services/deliveryAnalysis";
import { parseInvoiceDocument } from "../services/invoiceParsing";
import { signStoragePath, uploadToStorage } from "../services/storage";
import { packShape } from "../utils/packQuantity";
import { readAll } from "../utils/page";
import { findVendor } from "../utils/vendorNames";
import { ApiError } from "../middleware/errorHandler";
import { sortByCreatedAt } from "../utils/order";
import { assertCanEdit } from "../utils/access";
import { useStore } from "../middleware/auth";
import { loadCatalog, matchLine } from "../services/matching";
import { beginScan, refundScan } from "../services/billing";

/**
 * POST /invoices/parse
 *
 * Accepts one or more invoice photos, or a single PDF (`multipart/form-data`,
 * field name "files"), sends them to Claude in one call for structured
 * extraction, and — if it's a genuine invoice — stores every file and
 * returns everything the Invoice Review screen needs to let the user
 * confirm/edit before saving.
 *
 * Returns 422 (not 500) when the upload clearly isn't a usable invoice, so
 * the app can prompt the user to retake/reselect it instead of showing a
 * generic error.
 */
export async function parseInvoice(req: Request, res: Response) {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (files.length === 0) {
    throw new ApiError(400, "Expected a multipart/form-data upload with field name 'files'.");
  }
  if (files.length > 1 && files.some((f) => f.mimetype === "application/pdf")) {
    throw new ApiError(400, "Only one PDF can be uploaded at a time — a PDF can already hold multiple pages.");
  }
  const firstFile = files[0]!;

  const storeId = req.storeId!;
  const hold = await beginScan(req.accountId!);
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await refundScan(hold);
  };
  let result;
  try {
    result = await parseInvoiceDocument(files.map((f) => ({ buffer: f.buffer, mimetype: f.mimetype })));
    if (!result.isInvoice || result.lineItems.length === 0) await release();
  } catch (error) {
    await release();
    throw error;
  }

  if (!result.isInvoice) {
    throw new ApiError(422, result.rejectionReason ?? "This doesn't look like a valid invoice. Please retake it.");
  }
  if (result.lineItems.length === 0) {
    throw new ApiError(
      422,
      "We recognized this as an invoice but couldn't read any line items. Try a clearer PDF, or photograph each page."
    );
  }

  const photoPaths = await Promise.all(
    files.map((f) => uploadToStorage("invoice-photos", storeId, { buffer: f.buffer, mimetype: f.mimetype }))
  );
  const photoUrls = await Promise.all(photoPaths.map((path) => signStoragePath("invoice-photos", path)));

  let matchedVendor: { id: string; name: string } | null = null;
  if (result.vendorName) {
    const { data: vendors, error } = await supabase
      .from("vendors")
      .select("id, name")
      .eq("store_id", req.accountId!)
      .order("created_at", { ascending: true });
    if (error) throw new ApiError(500, error.message);
    // "BURKE'S (Distributors …)" is the Burke's folder that already exists.
    matchedVendor = findVendor(result.vendorName, vendors ?? []);
  }

  const catalog = await loadCatalog(req.accountId!);
  const matches = result.lineItems.map((li) =>
    matchLine(catalog, matchedVendor?.id ?? null, { raw_name: li.name, barcode: li.barcode })
  );
  const singles = await soldAsSingles(
    req.storeIds!,
    result.lineItems.flatMap((li, i) => (packShape(li.name) && matches[i]!.item ? [matches[i]!.item!.id] : []))
  );

  res.json({
    data: {
      photo_paths: photoPaths,
      photo_urls: photoUrls,
      source_type: firstFile.mimetype === "application/pdf" ? "pdf" : "photo",
      vendor: {
        matched_id: matchedVendor?.id ?? null,
        matched_name: matchedVendor?.name ?? null,
        parsed_name: result.vendorName,
      },
      invoice_number: result.invoiceNumber,
      invoice_date: result.invoiceDate,
      line_items: result.lineItems.map((li, i) => {
        const match = matches[i]!;
        const packed = packShape(li.name);
        const cans = packed ? packed.sell * packed.inner : null;
        return {
          raw_name: li.name,
          quantity: li.quantity,
          unit_price: li.unit_price,
          // Someone changed this item to single cans before, so keep doing that.
          pack_quantity: cans !== null && match.item && singles.get(match.item.id) === cans ? cans : li.units_in_package,
          barcode: li.barcode,
          category: match.item?.category ?? li.category,
          item_id: match.item?.id ?? null,
          items: match.item ? { canonical_name: match.item.canonical_name, category: match.item.category } : null,
          suggestion: match.suggestion,
        };
      }),
      subtotal: result.subtotal,
      tax: result.tax,
      total: result.total,
    },
  });
}

/** The pack size last saved for each item, to notice the ones a store sells one by one. */
async function soldAsSingles(storeIds: string[], itemIds: string[]): Promise<Map<string, number>> {
  const last = new Map<string, number>();
  const ids = [...new Set(itemIds)];
  for (let from = 0; from < ids.length; from += 100) {
    const rows = await readAll<{ item_id: string; pack_quantity: number | null }>((a, b) =>
      supabase
        .from("price_history")
        .select("item_id, pack_quantity")
        .in("store_id", storeIds)
        .in("item_id", ids.slice(from, from + 100))
        .order("recorded_at", { ascending: false })
        .order("id")
        .range(a, b)
    );
    for (const row of rows) if (!last.has(row.item_id)) last.set(row.item_id, Number(row.pack_quantity));
  }
  return last;
}

/**
 * POST /deliveries/analyze
 *
 * Accepts one or more delivery photos (`multipart/form-data`, field name
 * "files") plus an `invoice_id` field, fetches that invoice's expected line
 * items, and asks Claude to compare all the photos together against them.
 *
 * Returns 422 when none of the photos are usable shots of the delivered
 * goods, so the app can ask the user to retake them.
 */
export async function analyzeDelivery(req: Request, res: Response) {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (files.length === 0) {
    throw new ApiError(400, "Expected a multipart/form-data upload with field name 'files'.");
  }
  const invoiceId = req.body.invoice_id as string | undefined;
  if (!invoiceId) throw new ApiError(400, "Expected an 'invoice_id' field identifying which invoice to match against.");

  const { data: invoice, error: invoiceError } = await supabase
    .from("invoices")
    .select("id, store_id, created_by, invoice_line_items(id, raw_name, quantity, created_at)")
    .eq("id", invoiceId)
    .maybeSingle();

  if (invoiceError) throw new ApiError(500, invoiceError.message);
  if (!invoice) throw new ApiError(404, "Invoice not found");
  useStore(req, invoice.store_id as string, "Invoice not found");
  const storeId = req.storeId!;
  assertCanEdit(req, invoice.created_by);

  const lineItems = sortByCreatedAt(
    (invoice.invoice_line_items ?? []) as { id: string; raw_name: string; quantity: number; created_at?: string | null }[]
  );
  if (lineItems.length === 0) {
    throw new ApiError(400, "This invoice has no line items to match a delivery against.");
  }

  const hold = await beginScan(req.accountId!);
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await refundScan(hold);
  };
  let result;
  try {
    const expectedItems = lineItems.map((li, index) => ({ index, name: li.raw_name, expectedQuantity: li.quantity }));
    result = await analyzeDeliveryPhoto(
      files.map((f) => ({ buffer: f.buffer, mimetype: f.mimetype })),
      expectedItems
    );
    if (!result.isDeliveryPhoto) await release();
  } catch (error) {
    await release();
    throw error;
  }

  if (!result.isDeliveryPhoto) {
    throw new ApiError(422, result.rejectionReason ?? "This doesn't look like a photo of the delivery. Please retake it.");
  }

  const photoPaths = await Promise.all(
    files.map((f) => uploadToStorage("delivery-photos", storeId, { buffer: f.buffer, mimetype: f.mimetype }))
  );
  const photoUrls = await Promise.all(photoPaths.map((path) => signStoragePath("delivery-photos", path)));

  const matchByIndex = new Map(result.matches.map((m) => [m.index, m]));

  res.json({
    data: {
      photo_paths: photoPaths,
      photo_urls: photoUrls,
      line_items: lineItems.map((li, index) => {
        const match = matchByIndex.get(index);
        return {
          invoice_line_item_id: li.id,
          raw_name: li.raw_name,
          expected_quantity: li.quantity,
          detected_quantity: match?.detectedQuantity ?? null,
          match_status: match?.matchStatus ?? "needs_review",
          note: match?.note ?? null,
        };
      }),
    },
  });
}
