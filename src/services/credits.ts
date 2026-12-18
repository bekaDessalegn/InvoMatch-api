import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";

interface ShortLine {
  invoice_line_item_id: string;
  name: string;
  quantity: number;
  unit_price: number;
}

async function openCredit(invoiceId: string): Promise<string | null> {
  const { data, error } = await supabase.from("credits").select("id").eq("invoice_id", invoiceId).eq("status", "open").maybeSingle();
  if (error) throw new ApiError(500, error.message);
  return (data?.id as string | undefined) ?? null;
}

async function ensureCredit(invoice: { id: string; store_id: string; vendor_id: string; invoice_number: string }): Promise<string> {
  const existing = await openCredit(invoice.id);
  if (existing) return existing;
  const { data, error } = await supabase
    .from("credits")
    .insert({
      store_id: invoice.store_id,
      vendor_id: invoice.vendor_id,
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number,
    })
    .select("id")
    .single();
  // Two saves at the same moment: the other one created it.
  if (error?.code === "23505") return (await openCredit(invoice.id))!;
  if (error) throw new ApiError(500, error.message);
  return data.id as string;
}

async function dropIfEmpty(creditId: string): Promise<void> {
  const { count, error } = await supabase.from("credit_lines").select("id", { count: "exact", head: true }).eq("credit_id", creditId);
  if (error) throw new ApiError(500, error.message);
  if (count) return;
  const { error: deleteError } = await supabase.from("credits").delete().eq("id", creditId).eq("status", "open");
  if (deleteError) throw new ApiError(500, deleteError.message);
}

/**
 * Keeps what a supplier owes in step with the newest delivery check. Items
 * already in a credit that was requested, received or refused are left out,
 * so checking again never asks for the same thing twice.
 */
export async function syncMissingCredit(invoiceId: string): Promise<void> {
  const { data: invoice, error } = await supabase
    .from("invoices")
    .select("id, store_id, vendor_id, invoice_number")
    .eq("id", invoiceId)
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!invoice) return;

  const { data: deliveries, error: deliveryError } = await supabase
    .from("deliveries")
    .select("id, delivery_line_items(confirmed_quantity, invoice_line_items(id, raw_name, quantity, unit_price, items(canonical_name)))")
    .eq("invoice_id", invoiceId)
    .order("created_at", { ascending: false })
    .limit(1);
  if (deliveryError) throw new ApiError(500, deliveryError.message);

  type Line = {
    confirmed_quantity: number | null;
    invoice_line_items: { id: string; raw_name: string; quantity: number; unit_price: number; items: { canonical_name: string } | null } | null;
  };
  const lines = (deliveries?.[0]?.delivery_line_items ?? []) as unknown as Line[];

  const { data: claimed, error: claimedError } = await supabase
    .from("credit_lines")
    .select("invoice_line_item_id, credits!inner(invoice_id, status)")
    .eq("credits.invoice_id", invoiceId)
    .eq("reason", "missing")
    .neq("credits.status", "open");
  if (claimedError) throw new ApiError(500, claimedError.message);
  const done = new Set((claimed ?? []).map((row) => row.invoice_line_item_id as string | null));

  const short: ShortLine[] = [];
  for (const { confirmed_quantity: counted, invoice_line_items: line } of lines) {
    if (!line || counted == null || done.has(line.id)) continue;
    const missing = Number(line.quantity) - Number(counted);
    if (missing > 0.001 && Number(line.unit_price) > 0) {
      short.push({
        invoice_line_item_id: line.id,
        name: line.items?.canonical_name ?? line.raw_name,
        quantity: missing,
        unit_price: Number(line.unit_price),
      });
    }
  }

  const existing = await openCredit(invoiceId);
  if (!existing && short.length === 0) return;
  const creditId = existing ?? (await ensureCredit(invoice as Parameters<typeof ensureCredit>[0]));
  if (existing) {
    const { error: headError } = await supabase
      .from("credits")
      .update({ vendor_id: invoice.vendor_id, invoice_number: invoice.invoice_number })
      .eq("id", creditId);
    if (headError) throw new ApiError(500, headError.message);
    const { error: clearError } = await supabase.from("credit_lines").delete().eq("credit_id", creditId).eq("reason", "missing");
    if (clearError) throw new ApiError(500, clearError.message);
  }
  if (short.length > 0) {
    const { error: insertError } = await supabase
      .from("credit_lines")
      .insert(short.map((line) => ({ ...line, credit_id: creditId, reason: "missing" })));
    if (insertError) throw new ApiError(500, insertError.message);
  }
  await dropIfEmpty(creditId);
}

/** Replaces the damaged items reported on an invoice. Zero removes one. */
export async function reportDamaged(invoiceId: string, damaged: { invoice_line_item_id: string; quantity: number }[]): Promise<string | null> {
  const { data: invoice, error } = await supabase
    .from("invoices")
    .select("id, store_id, vendor_id, invoice_number, invoice_line_items(id, raw_name, quantity, unit_price, items(canonical_name))")
    .eq("id", invoiceId)
    .single();
  if (error) throw new ApiError(500, error.message);

  type Line = { id: string; raw_name: string; quantity: number; unit_price: number; items: { canonical_name: string } | null };
  const lines = new Map(((invoice.invoice_line_items ?? []) as unknown as Line[]).map((line) => [line.id, line]));
  const rows = damaged.map((entry) => {
    const line = lines.get(entry.invoice_line_item_id);
    if (!line) throw new ApiError(400, "That item is not on this invoice");
    if (entry.quantity > Number(line.quantity)) throw new ApiError(400, "That is more than the invoice lists");
    return {
      invoice_line_item_id: line.id,
      name: line.items?.canonical_name ?? line.raw_name,
      quantity: entry.quantity,
      unit_price: Number(line.unit_price),
      reason: "damaged",
    };
  });

  const wanted = rows.filter((row) => row.quantity > 0);
  const existing = await openCredit(invoiceId);
  if (!existing && wanted.length === 0) return null;
  const creditId = existing ?? (await ensureCredit(invoice as unknown as Parameters<typeof ensureCredit>[0]));
  const { error: clearError } = await supabase
    .from("credit_lines")
    .delete()
    .eq("credit_id", creditId)
    .eq("reason", "damaged")
    .in("invoice_line_item_id", rows.map((row) => row.invoice_line_item_id));
  if (clearError) throw new ApiError(500, clearError.message);
  if (wanted.length > 0) {
    const { error: insertError } = await supabase.from("credit_lines").insert(wanted.map((row) => ({ ...row, credit_id: creditId })));
    if (insertError) throw new ApiError(500, insertError.message);
  }
  await dropIfEmpty(creditId);
  return creditId;
}

export interface CreditRow {
  id: string;
  store_id: string;
  invoice_id: string | null;
  invoice_number: string;
  status: "open" | "requested" | "received" | "refused";
  requested_at: string | null;
  closed_at: string | null;
  amount_received: number | null;
  created_at: string;
  vendors: { name: string; contact_info: string | null } | null;
  credit_lines: { id: string; invoice_line_item_id: string | null; name: string; quantity: number; unit_price: number; reason: "missing" | "damaged" }[];
}

const SELECT =
  "id, store_id, invoice_id, invoice_number, status, requested_at, closed_at, amount_received, created_at, vendors(name, contact_info), credit_lines(id, invoice_line_item_id, name, quantity, unit_price, reason)";

export function creditAmount(credit: Pick<CreditRow, "credit_lines">): number {
  return Math.round(credit.credit_lines.reduce((sum, line) => sum + Number(line.quantity) * Number(line.unit_price), 0) * 100) / 100;
}

export async function loadCredits(storeIds: string[]): Promise<CreditRow[]> {
  const { data, error } = await supabase.from("credits").select(SELECT).in("store_id", storeIds).order("created_at", { ascending: false });
  if (error) throw new ApiError(500, error.message);
  return (data ?? []) as unknown as CreditRow[];
}

export function presentCredit(credit: CreditRow, storeName: string | null) {
  return {
    id: credit.id,
    store_id: credit.store_id,
    store_name: storeName,
    vendor_name: credit.vendors?.name ?? "Unknown supplier",
    vendor_contact: credit.vendors?.contact_info ?? null,
    invoice_id: credit.invoice_id,
    invoice_number: credit.invoice_number,
    status: credit.status,
    amount: creditAmount(credit),
    amount_received: credit.amount_received == null ? null : Number(credit.amount_received),
    requested_at: credit.requested_at,
    closed_at: credit.closed_at,
    created_at: credit.created_at,
    lines: credit.credit_lines.map((line) => ({ ...line, quantity: Number(line.quantity), unit_price: Number(line.unit_price) })),
  };
}
