import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { assertCanEdit, creatorScope, visibleVendorIds } from "../utils/access";
import { readAll } from "../utils/page";

const createVendorSchema = z.object({
  name: z.string().min(1),
  contact_info: z.string().nullable().optional(),
  payment_terms: z.string().nullable().optional(),
  status: z.enum(["active", "inactive"]).optional().default("active"),
});

const updateVendorSchema = createVendorSchema.partial();

/**
 * Computes `total_spend_ytd` (sum of confirmed invoice totals since Jan 1 of
 * the current year) and `last_invoice_date` per vendor for this store. Small
 * businesses have a modest number of invoices, so a single query + in-memory
 * grouping is simpler and fast enough — no need for a DB view/RPC.
 */
async function attachVendorAggregates(
  storeIds: string[],
  vendors: Record<string, unknown>[],
  createdBy?: string
) {
  if (vendors.length === 0) return vendors;

  const invoices = await readAll<{ vendor_id: string; total: number; invoice_date: string; status: string }>((from, to) => {
    let query = supabase.from("invoices").select("vendor_id, total, invoice_date, status").in("store_id", storeIds);
    if (createdBy) query = query.eq("created_by", createdBy);
    return query.order("id").range(from, to);
  });

  const yearStart = `${new Date().getFullYear()}-01-01`;
  const totals = new Map<string, number>();
  const lastDates = new Map<string, string>();

  for (const inv of invoices) {
    if (inv.status !== "confirmed") continue;
    if (inv.invoice_date >= yearStart) {
      totals.set(inv.vendor_id, (totals.get(inv.vendor_id) ?? 0) + Number(inv.total));
    }
    const current = lastDates.get(inv.vendor_id);
    if (!current || inv.invoice_date > current) lastDates.set(inv.vendor_id, inv.invoice_date);
  }

  return vendors.map((v) => ({
    ...v,
    total_spend_ytd: totals.get(v.id as string) ?? 0,
    last_invoice_date: lastDates.get(v.id as string) ?? null,
  }));
}

export async function listVendors(req: Request, res: Response) {
  const ownerId = creatorScope(req);
  let query = supabase.from("vendors").select("*").eq("store_id", req.accountId!).order("created_at", { ascending: false });
  if (ownerId) {
    const ids = await visibleVendorIds(req.accountId!, req.storeIds!, ownerId);
    if (ids.length === 0) {
      res.json({ data: [] });
      return;
    }
    query = query.in("id", ids);
  }

  const { data, error } = await query;
  if (error) throw new ApiError(500, error.message);
  res.json({ data: await attachVendorAggregates(req.storeIds!, data ?? [], ownerId) });
}

export async function getVendor(req: Request, res: Response) {
  const { data, error } = await supabase
    .from("vendors")
    .select("*")
    .eq("id", req.params.id)
    .eq("store_id", req.accountId!)
    .maybeSingle();

  if (error) throw new ApiError(500, error.message);
  if (!data) throw new ApiError(404, "Supplier not found");
  const ownerId = creatorScope(req);
  if (ownerId && !(await visibleVendorIds(req.accountId!, req.storeIds!, ownerId)).includes(data.id)) {
    throw new ApiError(404, "Supplier not found");
  }
  const [withAggregates] = await attachVendorAggregates(req.storeIds!, [data], ownerId);
  res.json({ data: withAggregates });
}

export async function createVendor(req: Request, res: Response) {
  const parsed = createVendorSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid supplier details", parsed.error.flatten());

  const { data, error } = await supabase
    .from("vendors")
    .insert({ ...parsed.data, store_id: req.accountId!, created_by: req.userId! })
    .select("*")
    .single();

  if (error) throw new ApiError(500, error.message);
  res.status(201).json({ data });
}

export async function updateVendor(req: Request, res: Response) {
  const parsed = updateVendorSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid supplier details", parsed.error.flatten());

  const { data: existing, error: existingError } = await supabase
    .from("vendors")
    .select("created_by")
    .eq("id", req.params.id)
    .eq("store_id", req.accountId!)
    .maybeSingle();
  if (existingError) throw new ApiError(500, existingError.message);
  if (!existing) throw new ApiError(404, "Supplier not found");
  assertCanEdit(req, existing.created_by);

  const { data, error } = await supabase
    .from("vendors")
    .update(parsed.data)
    .eq("id", req.params.id)
    .eq("store_id", req.accountId!)
    .select("*")
    .maybeSingle();

  if (error) throw new ApiError(500, error.message);
  if (!data) throw new ApiError(404, "Supplier not found");
  res.json({ data });
}

export async function deleteVendor(req: Request, res: Response) {
  const { data: existing, error: existingError } = await supabase
    .from("vendors")
    .select("created_by")
    .eq("id", req.params.id)
    .eq("store_id", req.accountId!)
    .maybeSingle();
  if (existingError) throw new ApiError(500, existingError.message);
  if (!existing) throw new ApiError(404, "Supplier not found");
  assertCanEdit(req, existing.created_by);

  const { count, error: countError } = await supabase
    .from("invoices")
    .select("id", { count: "exact", head: true })
    .eq("vendor_id", req.params.id);
  if (countError) throw new ApiError(500, countError.message);
  if ((count ?? 0) > 0) {
    throw new ApiError(
      409,
      "This supplier has invoices, so it can't be deleted. Archive it instead. The invoices stay on the store."
    );
  }

  const { error } = await supabase
    .from("vendors")
    .delete()
    .eq("id", req.params.id)
    .eq("store_id", req.accountId!);

  if (error) throw new ApiError(500, error.message);
  res.status(204).send();
}
