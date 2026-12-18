import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";

export interface MarginRule {
  store_id: string | null;
  category: string;
  margin_percent: number;
}

/**
 * Margins of an account. The most specific one wins: this store's category,
 * the category for every store, this store's default, the shared default.
 */
export class Margins {
  constructor(
    readonly shared: number | null,
    readonly rules: MarginRule[]
  ) {}

  rule(storeId: string | null, category: string): number | null {
    return this.rules.find((r) => r.store_id === storeId && r.category === category)?.margin_percent ?? null;
  }

  defaultFor(storeId: string | null): number | null {
    return (storeId ? this.rule(storeId, "") : null) ?? this.shared;
  }

  for(storeId: string | null, category: string | null): { percent: number | null; category: string | null } {
    if (category) {
      const own = (storeId ? this.rule(storeId, category) : null) ?? this.rule(null, category);
      if (own != null) return { percent: own, category };
    }
    return { percent: this.defaultFor(storeId), category: null };
  }
}

export async function loadMargins(accountId: string): Promise<Margins> {
  const [store, rules] = await Promise.all([
    supabase.from("stores").select("target_margin_percent").eq("id", accountId).single(),
    supabase.from("margin_rules").select("store_id, category, margin_percent").eq("account_id", accountId),
  ]);
  if (store.error) throw new ApiError(500, store.error.message);
  if (rules.error) throw new ApiError(500, rules.error.message);
  const shared = store.data.target_margin_percent;
  return new Margins(
    shared == null ? null : Number(shared),
    (rules.data ?? []).map((r) => ({ ...r, margin_percent: Number(r.margin_percent) })) as MarginRule[]
  );
}
