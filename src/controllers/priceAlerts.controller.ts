import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { loadPriceBook, priceAlerts } from "../services/priceBook";
import { creatorScope, isManager, ownedInvoiceIds } from "../utils/access";
import { readAll } from "../utils/page";

/**
 * GET /price-alerts
 *
 * There's no dedicated `price_alerts` table — an alert is simply "the two
 * most recent prices this store paid for the same item disagree". Alerts go
 * away once someone decides what to do, or per person when an older version
 * of the app dismisses them.
 */
export async function listPriceAlerts(req: Request, res: Response) {
  const ownerId = creatorScope(req);
  const onlyInvoices = ownerId ? new Set(await ownedInvoiceIds(req.storeIds!, ownerId)) : undefined;
  if (onlyInvoices && onlyInvoices.size === 0) {
    res.json({ data: [] });
    return;
  }

  const [book, dismissals] = await Promise.all([
    loadPriceBook(req.accountId!),
    readAll<{ store_id: string; item_id: string; vendor_id: string; invoice_id: string }>((from, to) =>
      supabase
        .from("price_alert_dismissals")
        .select("store_id, item_id, vendor_id, invoice_id")
        .in("store_id", req.storeIds!)
        .eq("dismissed_by", req.userId!)
        .order("id")
        .range(from, to)
    ),
  ]);
  const alerts = priceAlerts(book, req.storeIds!, {
    onlyInvoices,
    dismissed: new Set(dismissals.map((d) => `${d.store_id}:${d.item_id}:${d.vendor_id}:${d.invoice_id}`)),
  });
  res.json({ data: ownerId ? alerts.map((alert) => ({ ...alert, loss: 0, cheaper: null })) : alerts });
}

const decisionSchema = z.object({
  item_id: z.string().uuid(),
  vendor_id: z.string().uuid(),
  source_invoice_id: z.string().uuid(),
  store_id: z.string().uuid().optional(),
  /** Missing from older versions of the app, which only hide the alert. */
  decision: z.enum(["changed", "kept", "seen"]).optional(),
});

/**
 * POST /price-alerts/dismiss
 *
 * "changed" means the shelf price went up with the cost. That protects the
 * profit the store would have lost, so it counts in the savings report, once
 * per price change. "kept" and "seen" only clear the alert. The decision is
 * for the whole store and only covers this invoice: a later price change
 * shows up again.
 */
export async function dismissPriceAlert(req: Request, res: Response) {
  const parsed = decisionSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid dismiss payload", parsed.error.flatten());
  const { item_id, vendor_id, source_invoice_id, decision } = parsed.data;

  const storeId = parsed.data.store_id ?? (await storeOfInvoice(source_invoice_id)) ?? req.storeId!;
  const store = req.access!.find((entry) => entry.id === storeId);
  if (!store) throw new ApiError(404, "Price alert not found");

  if (!isManager(store.role)) {
    const invoiceIds = await ownedInvoiceIds([storeId], req.userId!);
    if (!invoiceIds.includes(source_invoice_id)) throw new ApiError(404, "Price alert not found");
  }

  if (!decision || !isManager(store.role)) {
    const { error } = await supabase.from("price_alert_dismissals").upsert(
      { store_id: storeId, dismissed_by: req.userId!, item_id, vendor_id, invoice_id: source_invoice_id },
      { onConflict: "store_id,dismissed_by,item_id,vendor_id,invoice_id", ignoreDuplicates: true }
    );
    if (error) throw new ApiError(500, error.message);
    res.status(204).send();
    return;
  }

  const book = await loadPriceBook(req.accountId!);
  const alert = priceAlerts(book, [storeId], { withDecided: true }).find(
    (entry) => entry.item_id === item_id && entry.vendor_id === vendor_id && entry.source_invoice_id === source_invoice_id
  );
  if (!alert) throw new ApiError(404, "This price changed again. Pull to refresh.");
  const amount = decision === "changed" ? alert.loss : 0;
  const { error } = await supabase.from("price_reviews").upsert(
    {
      store_id: storeId,
      item_id,
      vendor_id,
      invoice_id: source_invoice_id,
      decision,
      protected_amount: amount,
      basis: alert.loss_basis,
      decided_by: req.userId!,
    },
    { onConflict: "store_id,item_id,vendor_id,invoice_id", ignoreDuplicates: true }
  );
  if (error) throw new ApiError(500, error.message);
  res.json({ data: { protected_amount: amount, basis: alert.loss_basis } });
}

async function storeOfInvoice(invoiceId: string): Promise<string | null> {
  const { data, error } = await supabase.from("invoices").select("store_id").eq("id", invoiceId).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  return (data?.store_id as string | undefined) ?? null;
}
