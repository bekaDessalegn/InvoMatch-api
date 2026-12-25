import type { Request, Response } from "express";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { loadAccess } from "../middleware/auth";
import { billingSnapshot } from "../services/billing";
import { accountStores } from "../services/priceBook";
import { deleteStoreFiles } from "../services/storage";
import { applyListedPrices, stripeReady } from "../services/stripeBilling";
import { termsDue } from "../utils/access";
import { loadMargins } from "../utils/margins";

/**
 * GET /api/me
 *
 * Returns the authenticated user plus their store membership, if any. The
 * Flutter app calls this right after sign-in/sign-up to decide whether to
 * show the main app or the Create Store flow.
 */
export async function getMe(req: Request, res: Response) {
  const [{ accountId, access }, { data: profile, error: profileError }, askTerms] = await Promise.all([
    loadAccess(req.userId!),
    supabase.from("user_profiles").select("full_name").eq("user_id", req.userId!).maybeSingle(),
    termsDue(req.userId!),
  ]);
  if (profileError) throw new ApiError(500, profileError.message);

  let store: Record<string, unknown> | undefined;
  let stores: Record<string, unknown>[] = [];
  let billing = null;
  if (accountId && access.length > 0) {
    const [{ data: rows, error }, margins, plans] = await Promise.all([
      supabase
        .from("stores")
        .select("id, name, address, subscription_status, subscription_plan, created_at, register_features")
        .in("id", access.map((entry) => entry.id)),
      loadMargins(accountId),
      // Every store has its own plan and scans.
      Promise.all(access.map((entry) => billingSnapshot(entry.id).then(applyListedPrices))),
    ]);
    if (error) throw new ApiError(500, error.message);
    const byId = new Map((rows ?? []).map((row) => [row.id as string, row]));
    stores = access.map((entry, index) => ({
      ...byId.get(entry.id),
      target_margin_percent: margins.defaultFor(entry.id),
      role: entry.role,
      billing: { ...plans[index], stripe_ready: stripeReady() },
    }));
    // The store the app has open. One it can no longer use falls back to the first.
    store = stores.find((entry) => entry.id === req.headers["x-store-id"]) ?? stores[0];
    // Versions of the app from before each store had its own plan read it here.
    billing = store?.billing ?? null;
  }

  res.json({
    data: {
      user: { id: req.userId, email: req.userEmail, full_name: profile?.full_name ?? null },
      store: store ?? null,
      stores,
      // Newer terms are waiting for an answer.
      terms_due: askTerms,
      // Belongs to an account, but every store they could open was closed.
      locked_out: !!accountId && access.length === 0,
      billing,
    },
  });
}

/**
 * DELETE /api/me
 *
 * Removes the login. Invoices a staff member created stay on the store.
 * The owner can delete the account only when nobody else is on the team;
 * that also deletes all of their stores and pictures. A Stripe subscription is not canceled here.
 */
export async function deleteAccount(req: Request, res: Response) {
  const userId = req.userId!;
  const { data: memberships, error: memberError } = await supabase
    .from("store_members")
    .select("store_id, role, stores!inner(account_id)")
    .eq("user_id", userId);
  if (memberError) throw new ApiError(500, memberError.message);

  let closedStores: string[] = [];
  const owned = (memberships ?? []).find((row) => row.role === "owner");
  if (owned) {
    const accountId = (owned.stores as unknown as { account_id: string }).account_id;
    const storeIds = (await accountStores(accountId)).map((store) => store.id);
    const { count, error: countError } = await supabase
      .from("store_members")
      .select("user_id", { count: "exact", head: true })
      .in("store_id", storeIds)
      .neq("user_id", userId);
    if (countError) throw new ApiError(500, countError.message);
    if ((count ?? 0) > 0) {
      throw new ApiError(
        409,
        "Remove everyone else from the team first. The store needs an owner, so this account can't be deleted while other people still have access.",
      );
    }
    const { error: invoiceError } = await supabase.from("invoices").delete().in("store_id", storeIds);
    if (invoiceError) throw new ApiError(500, invoiceError.message);
    const { error: vendorError } = await supabase.from("vendors").delete().in("store_id", storeIds);
    if (vendorError) throw new ApiError(500, vendorError.message);
    // The other stores belong to the first one and go with it.
    const { error: storeError } = await supabase.from("stores").delete().eq("id", accountId);
    if (storeError) throw new ApiError(500, storeError.message);
    closedStores = storeIds;
  }

  const { error: inviteError } = await supabase.from("store_invites").delete().eq("invited_by", userId);
  if (inviteError) throw new ApiError(500, inviteError.message);

  const { error: deleteError } = await supabase.auth.admin.deleteUser(userId);
  if (deleteError) throw new ApiError(500, deleteError.message);
  await deleteStoreFiles(closedStores);
  res.status(204).send();
}
