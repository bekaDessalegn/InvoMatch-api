import type { Request } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { readAll } from "./page";

export type StoreRole = "owner" | "admin" | "worker";

export function isManager(role: string | undefined): boolean {
  return role === "owner" || role === "admin";
}

/** Workers are limited to rows they created. Owners and admins are not. */
export function creatorScope(req: Request): string | undefined {
  return isManager(req.storeRole) ? undefined : req.userId;
}

/** A delivery check has been finished, so only the store owner may change the invoice. */
export async function invoiceDeliveryLocked(storeId: string, invoiceId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("deliveries")
    .select("status")
    .eq("store_id", storeId)
    .eq("invoice_id", invoiceId)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw new ApiError(500, error.message);
  const status = data?.[0]?.status;
  return status === "verified" || status === "discrepancy";
}

/**
 * Owners can change any invoice. Other members can change only their own
 * invoices, and only before the delivery has been verified.
 */
export async function assertCanChangeInvoice(
  req: Request,
  invoice: { id: string; created_by: string | null }
): Promise<void> {
  if (req.storeRole === "owner") return;
  if (!invoice.created_by || invoice.created_by !== req.userId) {
    throw new ApiError(403, "You can only change invoices you created");
  }
  if (await invoiceDeliveryLocked(req.storeId!, invoice.id)) {
    throw new ApiError(403, "Only the store owner can change an invoice after the delivery has been verified");
  }
}

export function assertCanEdit(req: Request, createdBy: string | null | undefined): void {
  if (isManager(req.storeRole)) return;
  if (!createdBy || createdBy !== req.userId) {
    throw new ApiError(403, "You can only change records you created");
  }
}

export async function ownedInvoiceIds(storeIds: string[], userId: string): Promise<string[]> {
  const rows = await readAll<{ id: string }>((from, to) =>
    supabase.from("invoices").select("id").in("store_id", storeIds).eq("created_by", userId).order("id").range(from, to)
  );
  return rows.map((row) => row.id);
}

/** Suppliers this worker created, plus suppliers that appear on their invoices. */
export async function visibleVendorIds(accountId: string, storeIds: string[], userId: string): Promise<string[]> {
  const [{ data: own, error: ownError }, { data: invoices, error: invoiceError }] = await Promise.all([
    supabase.from("vendors").select("id").eq("store_id", accountId).eq("created_by", userId),
    supabase.from("invoices").select("vendor_id").in("store_id", storeIds).eq("created_by", userId),
  ]);
  if (ownError) throw new ApiError(500, ownError.message);
  if (invoiceError) throw new ApiError(500, invoiceError.message);
  return [
    ...new Set([
      ...(own ?? []).map((row) => row.id as string),
      ...(invoices ?? []).map((row) => row.vendor_id as string),
    ]),
  ];
}

/** Items this worker created, plus items that appear on their invoices. */
export async function visibleItemIds(accountId: string, storeIds: string[], userId: string): Promise<string[]> {
  const [own, lines] = await Promise.all([
    readAll<{ id: string }>((from, to) =>
      supabase.from("items").select("id").eq("store_id", accountId).eq("created_by", userId).order("id").range(from, to)
    ),
    readAll<{ item_id: string }>((from, to) =>
      supabase
        .from("price_history")
        .select("item_id, invoices!inner(created_by)")
        .in("store_id", storeIds)
        .eq("invoices.created_by", userId)
        .order("id")
        .range(from, to)
    ),
  ]);
  return [...new Set([...own.map((row) => row.id), ...lines.map((row) => row.item_id)])];
}

export async function creatorNameMap(userIds: (string | null | undefined)[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds.filter((id): id is string => !!id))];
  if (ids.length === 0) return new Map();

  const { data, error } = await supabase.from("user_profiles").select("user_id, full_name, email").in("user_id", ids);
  if (error) throw new ApiError(500, error.message);

  return new Map(
    (data ?? []).map((row) => [row.user_id as string, (row.full_name as string) || (row.email as string)])
  );
}

export async function withCreatorNames<T extends { created_by?: string | null }>(
  rows: T[]
): Promise<(T & { created_by_name: string | null })[]> {
  const names = await creatorNameMap(rows.map((row) => row.created_by));
  return rows.map((row) => ({
    ...row,
    created_by_name: row.created_by ? names.get(row.created_by) ?? null : null,
  }));
}

/** The version of the terms the app showed. Older versions of the app send none. */
export const termsVersionField = z.number().int().positive().optional();

/** Keeps which terms someone agreed to, and when. Returns false when it could not be saved. */
export async function recordTerms(userId: string, version: number | undefined): Promise<boolean> {
  if (!version) return false;
  const { error } = await supabase
    .from("legal_acceptances")
    .upsert({ user_id: userId, version_id: version }, { onConflict: "user_id,version_id", ignoreDuplicates: true });
  if (error) console.error(`Could not record terms ${version} for ${userId}:`, error.message);
  return !error;
}

/**
 * True when newer terms were published for everyone to agree to, and this
 * person has not yet. A failed look-up never keeps someone out of the app.
 */
export async function termsDue(userId: string): Promise<boolean> {
  const [asked, agreed] = await Promise.all([
    supabase.from("legal_versions").select("id").eq("ask_again", true).order("id", { ascending: false }).limit(1).maybeSingle(),
    supabase.from("legal_acceptances").select("version_id").eq("user_id", userId).order("version_id", { ascending: false }).limit(1).maybeSingle(),
  ]);
  const error = asked.error ?? agreed.error;
  if (error) {
    console.error("Could not check the terms:", error.message);
    return false;
  }
  return !!asked.data && (asked.data.id as number) > ((agreed.data?.version_id as number | undefined) ?? 0);
}

export async function upsertProfile(userId: string, email: string, fullName: string): Promise<void> {
  const { error } = await supabase.from("user_profiles").upsert(
    {
      user_id: userId,
      email: email.toLowerCase(),
      full_name: fullName.trim(),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );
  if (error) throw new ApiError(500, error.message);
}
