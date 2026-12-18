import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { categorizeItems } from "../services/categorize";
import { CATEGORIES } from "../utils/categories";
import { loadMargins } from "../utils/margins";

export async function accountCategories(accountId: string): Promise<string[]> {
  const { data, error } = await supabase.from("custom_categories").select("name").eq("account_id", accountId).order("created_at");
  if (error) throw new ApiError(500, error.message);
  return [...CATEGORIES.filter((name) => name !== "Other"), ...(data ?? []).map((row) => row.name as string), "Other"];
}

/** GET /margins — the default, every rule, and the categories to show. */
export async function getMargins(req: Request, res: Response) {
  const [margins, categories, unsorted] = await Promise.all([
    loadMargins(req.accountId!),
    accountCategories(req.accountId!),
    supabase.from("items").select("id", { count: "exact", head: true }).eq("store_id", req.accountId!).is("category", null),
  ]);
  if (unsorted.error) throw new ApiError(500, unsorted.error.message);
  if (unsorted.count) void categorizeItems(req.accountId!);
  const mine = new Set(req.access!.map((store) => store.id));
  res.json({
    data: {
      default_percent: margins.shared,
      rules: margins.rules.filter((rule) => !rule.store_id || mine.has(rule.store_id)),
      categories,
      sorting_items: unsorted.count ?? 0,
    },
  });
}

const percent = z.number().gt(0, "Enter a margin above 0.").lt(100, "Margin has to stay under 100.");
const ruleSchema = z.object({
  store_id: z.string().uuid().nullable(),
  category: z.string(),
  margin_percent: percent.nullable(),
});

/**
 * PUT /margins — sets one margin, or clears it with null. `category` is empty
 * for the default and `store_id` is null for every store.
 */
export async function putMargin(req: Request, res: Response) {
  const parsed = ruleSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Enter a margin above 0 and below 100.", parsed.error.flatten());
  const { store_id: storeId, category, margin_percent: value } = parsed.data;
  const accountId = req.accountId!;

  if (storeId && !req.access!.some((store) => store.id === storeId)) throw new ApiError(404, "Store not found");
  if (!storeId) await assertEveryStore(req);
  if (category && !(await accountCategories(accountId)).includes(category)) throw new ApiError(400, "That category does not exist");

  if (!storeId && !category) {
    if (value == null) throw new ApiError(400, "Every store needs a default margin.");
    const { error } = await supabase.from("stores").update({ target_margin_percent: value }).eq("id", accountId);
    if (error) throw new ApiError(500, error.message);
  } else {
    let clear = supabase.from("margin_rules").delete().eq("account_id", accountId).eq("category", category);
    clear = storeId ? clear.eq("store_id", storeId) : clear.is("store_id", null);
    const { error } = await clear;
    if (error) throw new ApiError(500, error.message);
    if (value != null) {
      const { error: insertError } = await supabase
        .from("margin_rules")
        .insert({ account_id: accountId, store_id: storeId, category, margin_percent: value });
      if (insertError && insertError.code !== "23505") throw new ApiError(500, insertError.message);
    }
  }
  await getMargins(req, res);
}

/** Shared margins change every store, so an admin needs access to all of them. */
export async function assertEveryStore(req: Request): Promise<void> {
  const { count, error } = await supabase
    .from("stores")
    .select("id", { count: "exact", head: true })
    .eq("account_id", req.accountId!)
    .is("archived_at", null);
  if (error) throw new ApiError(500, error.message);
  if ((count ?? 0) > req.access!.length) {
    throw new ApiError(403, "You can only change margins for the stores you can open.");
  }
}

const categorySchema = z.object({ name: z.string().trim().min(1, "Name is required").max(40) });

/** POST /margins/categories */
export async function postCategory(req: Request, res: Response) {
  const parsed = categorySchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Name is required", parsed.error.flatten());
  const taken = (await accountCategories(req.accountId!)).some((name) => name.toLowerCase() === parsed.data.name.toLowerCase());
  if (taken) throw new ApiError(409, "You already have this category");
  const { error } = await supabase.from("custom_categories").insert({ account_id: req.accountId!, name: parsed.data.name });
  if (error?.code === "23505") throw new ApiError(409, "You already have this category");
  if (error) throw new ApiError(500, error.message);
  await getMargins(req, res);
}
