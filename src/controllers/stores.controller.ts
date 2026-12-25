import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { accountStores } from "../services/priceBook";
import { planRenews } from "../services/stripeBilling";
import { recordTerms, termsVersionField, upsertProfile } from "../utils/access";
import { assertEveryStore } from "./margins.controller";

const marginField = z
  .number()
  .gt(0, "Enter a margin above 0.")
  .lt(100, "Margin has to stay under 100, or the shelf price cannot be calculated.");

const createStoreSchema = z.object({
  name: z.string().min(1, "Store name is required"),
  full_name: z.string().min(1, "Your name is required"),
  target_margin_percent: marginField,
  terms_version: termsVersionField,
});

/**
 * POST /api/stores
 *
 * Creates a store for the authenticated user and makes them its owner.
 * Requires only `authenticate` (not `requireStore`) since this is exactly
 * how a brand-new user gets their first store. That store is also their
 * account. More stores are added with POST /api/stores/add. The database
 * refuses a person in two accounts, as a backstop against double taps.
 */
export async function createStore(req: Request, res: Response) {
  const parsed = createStoreSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid store payload", parsed.error.flatten());

  const { data: existingMembership, error: membershipLookupError } = await supabase
    .from("store_members")
    .select("id")
    .eq("user_id", req.userId!)
    .limit(1)
    .maybeSingle();

  if (membershipLookupError) throw new ApiError(500, membershipLookupError.message);
  if (existingMembership) throw new ApiError(409, "You already belong to a store");

  const { data: store, error: storeError } = await supabase
    .from("stores")
    .insert({ name: parsed.data.name, target_margin_percent: parsed.data.target_margin_percent })
    .select("*")
    .single();

  if (storeError) throw new ApiError(500, storeError.message);

  const { error: memberError } = await supabase
    .from("store_members")
    .insert({ store_id: store.id, user_id: req.userId!, role: "owner" });

  if (memberError) {
    // Roll back the orphaned store so a failed signup doesn't leave debris.
    await supabase.from("stores").delete().eq("id", store.id);
    throw new ApiError(500, memberError.message);
  }

  await upsertProfile(req.userId!, req.userEmail ?? "", parsed.data.full_name);
  await recordTerms(req.userId!, parsed.data.terms_version);

  res.status(201).json({ data: { ...store, role: "owner" } });
}

const updateMarginSchema = z.object({
  target_margin_percent: marginField,
});

/** PATCH /stores/margin — the default margin for every store. Older versions of the app use this. */
export async function updateStoreMargin(req: Request, res: Response) {
  const parsed = updateMarginSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Enter a margin between 0 and 100.", parsed.error.flatten());

  await assertEveryStore(req);

  const { data, error } = await supabase
    .from("stores")
    .update({ target_margin_percent: parsed.data.target_margin_percent })
    .eq("id", req.accountId!)
    .select("id, name, subscription_status, subscription_plan, target_margin_percent")
    .single();
  if (error) throw new ApiError(500, error.message);
  res.json({ data: { ...data, role: req.storeRole } });
}

const newStoreSchema = z.object({
  name: z.string().trim().min(1, "Store name is required").max(80),
  address: z.string().trim().max(160).optional(),
});

async function assertFreeName(accountId: string, name: string, exceptId?: string): Promise<void> {
  const taken = (await accountStores(accountId)).some((store) => store.id !== exceptId && store.name.toLowerCase() === name.toLowerCase());
  if (taken) throw new ApiError(409, "You already have a store with this name");
}

/**
 * POST /stores/add — another store on the same account. It shares the
 * suppliers, catalog and margins, and has its own plan and scans. The owner can always open it, and
 * so can the admin who added it.
 */
export async function addStore(req: Request, res: Response) {
  const parsed = newStoreSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Store name is required", parsed.error.flatten());
  const accountId = req.accountId!;
  await assertFreeName(accountId, parsed.data.name);

  const { data: owner, error: ownerError } = await supabase
    .from("store_members")
    .select("user_id")
    .eq("store_id", accountId)
    .eq("role", "owner")
    .single();
  if (ownerError) throw new ApiError(500, ownerError.message);

  const { data: store, error } = await supabase
    .from("stores")
    .insert({ name: parsed.data.name, address: parsed.data.address || null, account_id: accountId })
    .select("id, name, address")
    .single();
  if (error) throw new ApiError(500, error.message);

  const members = [{ store_id: store.id, user_id: owner.user_id as string, role: "owner" }];
  if (req.userId !== owner.user_id) members.push({ store_id: store.id, user_id: req.userId!, role: req.storeRole! });
  const { error: memberError } = await supabase.from("store_members").insert(members);
  if (memberError) {
    await supabase.from("stores").delete().eq("id", store.id);
    throw new ApiError(500, memberError.message);
  }
  res.status(201).json({ data: { ...store, role: req.storeRole } });
}

/** Stores this person manages. The owner also gets the archived ones. */
export async function listStores(req: Request, res: Response) {
  const [stores, members] = await Promise.all([
    accountStores(req.accountId!),
    supabase.from("store_members").select("store_id, role, stores!inner(account_id)").eq("stores.account_id", req.accountId!),
  ]);
  if (members.error) throw new ApiError(500, members.error.message);
  const mine = new Set(req.access!.map((store) => store.id));
  res.json({
    data: stores
      .filter((store) => mine.has(store.id) || (store.archived_at && req.storeRole === "owner"))
      .map((store) => ({
        id: store.id,
        name: store.name,
        address: store.address,
        archived: !!store.archived_at,
        people: (members.data ?? []).filter((member) => member.store_id === store.id && member.role !== "owner").length,
      })),
  });
}

/** PATCH /stores/:id — name and address. */
export async function updateStore(req: Request, res: Response) {
  const parsed = newStoreSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Store name is required", parsed.error.flatten());
  const id = req.params.id as string;
  if (!req.access!.some((store) => store.id === id)) throw new ApiError(404, "Store not found");
  await assertFreeName(req.accountId!, parsed.data.name, id);
  const { data, error } = await supabase
    .from("stores")
    .update({ name: parsed.data.name, address: parsed.data.address || null })
    .eq("id", id)
    .select("id, name, address")
    .single();
  if (error) throw new ApiError(500, error.message);
  res.json({ data });
}

/** POST /stores/:id/archive — closes a store and keeps all of its history. */
export async function archiveStore(req: Request, res: Response) {
  const open = (await accountStores(req.accountId!)).filter((store) => !store.archived_at);
  if (!open.some((store) => store.id === req.params.id)) throw new ApiError(404, "Store not found");
  if (open.length === 1) throw new ApiError(409, "You need at least one open store.");
  // A closed store leaves the app, and the owner could no longer reach its plan.
  if (await planRenews(req.params.id as string)) {
    throw new ApiError(409, "This store has a plan that renews every month. Cancel it on the Plan page first, then archive the store.");
  }
  const { error } = await supabase.from("stores").update({ archived_at: new Date().toISOString() }).eq("id", req.params.id);
  if (error) throw new ApiError(500, error.message);
  res.status(204).send();
}

/** POST /stores/:id/restore — the same people can open it again. */
export async function restoreStore(req: Request, res: Response) {
  const { data, error } = await supabase
    .from("stores")
    .update({ archived_at: null })
    .eq("id", req.params.id)
    .eq("account_id", req.accountId!)
    .select("id");
  if (error) throw new ApiError(500, error.message);
  if (!data || data.length === 0) throw new ApiError(404, "Store not found");
  res.status(204).send();
}
