import { createHash } from "node:crypto";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { notify } from "./notifications";

export const PLANS = {
  starter: { name: "Starter", scans: 90, amountCents: 1999 },
  standard: { name: "Standard", scans: 160, amountCents: 2999 },
  plus: { name: "Plus", scans: 250, amountCents: 3999 },
} as const;

export const TOPUPS = {
  scan_1: { scans: 1, amountCents: 299 },
  scan_5: { scans: 5, amountCents: 999 },
  scan_10: { scans: 10, amountCents: 1499 },
} as const;

export type PlanId = keyof typeof PLANS;
export type TopupId = keyof typeof TOPUPS;

const GRACE_DAYS = 14;
const TOPUP_DAYS = 90;

export const TRIAL = { days: 7, scans: 50 } as const;

export type ScanHold = { skipped: true } | { skipped: false; lotId: string };

export type SubscriptionOverride = "on" | "off" | null;

interface StoreBillingRow {
  id: string;
  /** The owner's first store. Every store has its own plan and scans. */
  account_id: string;
  name: string;
  subscription_status: string;
  subscription_plan: string | null;
  grace_until: string | null;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  subscription_override: SubscriptionOverride;
}

/** A store follows the platform switch unless an admin set it on or off. */
export function subscriptionEnforced(platformOn: boolean, override: SubscriptionOverride): boolean {
  if (override === "on") return true;
  if (override === "off") return false;
  return platformOn;
}

export function isPlanId(value: string): value is PlanId {
  return value in PLANS;
}

export function isTopupId(value: string): value is TopupId {
  return value in TOPUPS;
}

export interface PlatformSettings {
  subscription_mode: boolean;
  trial_mode: boolean;
}

export async function getSettings(): Promise<PlatformSettings> {
  const { data, error } = await supabase
    .from("platform_settings")
    .select("subscription_mode, trial_mode")
    .eq("id", 1)
    .single();
  if (error) throw new ApiError(500, error.message);
  return { subscription_mode: Boolean(data.subscription_mode), trial_mode: Boolean(data.trial_mode) };
}

/**
 * Stores get the free trial instead of the grace window while trial mode is
 * on. The trial is for an owner's first store, so their other stores still
 * get the grace window.
 */
export async function setSubscriptionMode(enabled: boolean): Promise<PlatformSettings> {
  const { error } = await supabase
    .from("platform_settings")
    .update({ subscription_mode: enabled, updated_at: new Date().toISOString() })
    .eq("id", 1);
  if (error) throw new ApiError(500, error.message);

  const settings = await getSettings();
  if (enabled) {
    const graceUntil = new Date(Date.now() + GRACE_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const { data: waiting, error: waitingError } = await supabase
      .from("stores")
      .select("id, account_id")
      .is("grace_until", null)
      .neq("subscription_status", "active");
    if (waitingError) throw new ApiError(500, waitingError.message);
    const ids = (waiting ?? []).filter((store) => !settings.trial_mode || store.id !== store.account_id).map((store) => store.id as string);
    for (let from = 0; from < ids.length; from += 100) {
      const { error: graceError } = await supabase.from("stores").update({ grace_until: graceUntil }).in("id", ids.slice(from, from + 100));
      if (graceError) throw new ApiError(500, graceError.message);
    }
  }

  return settings;
}

/** Off stops new trials. A trial that is already running finishes. */
export async function setTrialMode(enabled: boolean): Promise<PlatformSettings> {
  const { error } = await supabase
    .from("platform_settings")
    .update({ trial_mode: enabled, updated_at: new Date().toISOString() })
    .eq("id", 1);
  if (error) throw new ApiError(500, error.message);
  return getSettings();
}

async function loadStore(storeId: string): Promise<StoreBillingRow> {
  const { data, error } = await supabase
    .from("stores")
    .select("id, account_id, name, subscription_status, subscription_plan, grace_until, trial_started_at, trial_ends_at, stripe_customer_id, stripe_subscription_id, subscription_override")
    .eq("id", storeId)
    .single();
  if (error) throw new ApiError(500, error.message);
  const row = data as StoreBillingRow;
  row.subscription_override = row.subscription_override === "on" || row.subscription_override === "off" ? row.subscription_override : null;
  return row;
}

function inGrace(store: StoreBillingRow): boolean {
  return !!store.grace_until && new Date(store.grace_until).getTime() > Date.now();
}

function isPaying(store: StoreBillingRow): boolean {
  return store.subscription_status === "active" && !!store.subscription_plan;
}

/** A canceled plan ends the trial too: the store already moved on from it. */
export function inTrial(store: Pick<StoreBillingRow, "subscription_status" | "trial_ends_at">): boolean {
  return (
    store.subscription_status !== "active" &&
    store.subscription_status !== "canceled" &&
    !!store.trial_ends_at &&
    new Date(store.trial_ends_at).getTime() > Date.now()
  );
}

/** Identifies an owner across deleted accounts without keeping the email. */
async function ownerKey(storeId: string): Promise<string> {
  const { data: owner, error } = await supabase
    .from("store_members")
    .select("user_id")
    .eq("store_id", storeId)
    .eq("role", "owner")
    .limit(1)
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!owner) return hash(storeId);
  const { data: profile, error: profileError } = await supabase
    .from("user_profiles")
    .select("email")
    .eq("user_id", owner.user_id as string)
    .maybeSingle();
  if (profileError) throw new ApiError(500, profileError.message);
  const email = (profile?.email as string | undefined)?.trim().toLowerCase();
  return hash(email || (owner.user_id as string));
}

function hash(value: string): string {
  return createHash("sha256").update(`invomatch-trial:${value}`).digest("hex");
}

async function trialAvailable(settings: PlatformSettings, store: StoreBillingRow): Promise<boolean> {
  if (!settings.trial_mode) return false;
  if (!subscriptionEnforced(settings.subscription_mode, store.subscription_override)) return false;
  // One trial for each owner, on their first store. A store added later needs a plan.
  if (store.id !== store.account_id) return false;
  if (store.trial_started_at || store.subscription_status !== "trial" || store.subscription_plan) return false;
  const { data, error } = await supabase
    .from("trial_claims")
    .select("owner_hash")
    .eq("owner_hash", await ownerKey(store.id))
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  return !data;
}

export async function scanBalances(storeId: string): Promise<{ plan: number; topup: number; trial: number }> {
  const { data, error } = await supabase
    .from("scan_lots")
    .select("source, scans_remaining, expires_at")
    .eq("store_id", storeId);
  if (error) throw new ApiError(500, error.message);

  const now = Date.now();
  let plan = 0;
  let topup = 0;
  let trial = 0;
  for (const lot of data ?? []) {
    if (lot.scans_remaining <= 0) continue;
    if (lot.expires_at && new Date(lot.expires_at as string).getTime() <= now) continue;
    if (lot.source === "plan") plan += lot.scans_remaining as number;
    else if (lot.source === "trial") trial += lot.scans_remaining as number;
    else topup += lot.scans_remaining as number;
  }
  return { plan, topup, trial };
}

export async function billingSnapshot(storeId: string) {
  const [settings, store, balances] = await Promise.all([getSettings(), loadStore(storeId), scanBalances(storeId)]);
  const trialing = inTrial(store);
  const available = !isPaying(store) && !inGrace(store) && (await trialAvailable(settings, store));
  return {
    subscription_mode: subscriptionEnforced(settings.subscription_mode, store.subscription_override),
    plan: store.subscription_plan,
    status: store.subscription_status,
    grace_until: store.grace_until,
    in_grace: inGrace(store) && !isPaying(store),
    plan_scans_remaining: balances.plan,
    topup_scans_remaining: balances.topup,
    scans_remaining: balances.plan + balances.topup + balances.trial,
    trial: {
      available,
      active: trialing,
      ended: !trialing && !!store.trial_ends_at && !isPaying(store),
      ends_at: store.trial_ends_at,
      scans_remaining: trialing ? balances.trial : 0,
      days: TRIAL.days,
      scans: TRIAL.scans,
    },
    plans: PLANS,
    topups: TOPUPS,
  };
}

/**
 * Call before a Claude scan. When this store is not required to subscribe,
 * or it is inside the grace window and has not subscribed, nothing is reserved.
 * A store that has not used its free trial starts it here, with its first scan.
 * A reserved scan must be refunded if the scan fails.
 */
export async function beginScan(storeId: string): Promise<ScanHold> {
  const [settings, store] = await Promise.all([getSettings(), loadStore(storeId)]);
  if (!subscriptionEnforced(settings.subscription_mode, store.subscription_override)) return { skipped: true };

  if (!isPaying(store)) {
    if (inGrace(store)) return { skipped: true };

    if (!inTrial(store)) {
      if (store.trial_ends_at) {
        throw new ApiError(
          402,
          "Your free trial has ended. Choose a plan to keep scanning.",
          { store_id: storeId },
          "subscription_required",
        );
      }
      if (!(await trialAvailable(settings, store)) || !(await startTrial(storeId))) {
        throw new ApiError(
          402,
          "This store needs a plan before it can scan invoices or check deliveries.",
          { store_id: storeId },
          "subscription_required",
        );
      }
    }

    const trialLot = await consumeScan(storeId);
    if (!trialLot) {
      throw new ApiError(
        402,
        `You have used all ${TRIAL.scans} scans in your free trial. Choose a plan to keep scanning.`,
        { store_id: storeId },
        "scans_exhausted",
      );
    }
    return { skipped: false, lotId: trialLot };
  }

  const lotId = await consumeScan(storeId);
  if (lotId) void warnLowScans(storeId);
  if (!lotId) {
    throw new ApiError(
      402,
      "This store is out of scans. The owner can buy more or move to a larger plan.",
      { store_id: storeId },
      "scans_exhausted",
    );
  }
  return { skipped: false, lotId };
}

const LOW_SCANS = 10;

/** Once, when the last 10 scans are reached. Never holds up or breaks a scan. */
async function warnLowScans(storeId: string): Promise<void> {
  try {
    const balances = await scanBalances(storeId);
    if (balances.plan + balances.topup !== LOW_SCANS) return;
    const store = await loadStore(storeId);
    const [{ data, error }, { count, error: countError }] = await Promise.all([
      supabase.from("store_members").select("user_id").eq("store_id", storeId).eq("role", "owner"),
      supabase.from("stores").select("id", { count: "exact", head: true }).eq("account_id", store.account_id).is("archived_at", null),
    ]);
    if (error ?? countError) throw new Error((error ?? countError)!.message);
    await notify({
      kind: "low_scans",
      userIds: (data ?? []).map((row) => row.user_id as string),
      storeId,
      title: (count ?? 0) > 1 ? `${LOW_SCANS} scans left at ${store.name}` : `${LOW_SCANS} scans left`,
      body: "Add scans or move to a larger plan so nobody gets stuck during a delivery.",
      target: { screen: "plan" },
      key: `low_scans:${storeId}:${new Date().toISOString().slice(0, 10)}`,
    });
  } catch (error) {
    console.error("Could not warn about low scans", error instanceof Error ? error.message : error);
  }
}

async function consumeScan(storeId: string): Promise<string | null> {
  const { data, error } = await supabase.rpc("consume_scan", { target_store: storeId });
  if (error) throw new ApiError(500, error.message);
  return (data as string | null) ?? null;
}

/** True also when another request from this store started the trial a moment ago. */
async function startTrial(storeId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("start_trial", {
    target_store: storeId,
    owner_key: await ownerKey(storeId),
    days: TRIAL.days,
    scans: TRIAL.scans,
  });
  if (error) throw new ApiError(500, error.message);
  return Boolean(data) || inTrial(await loadStore(storeId));
}

export async function refundScan(hold: ScanHold): Promise<void> {
  if (hold.skipped) return;
  const { error } = await supabase.rpc("refund_scan", { lot: hold.lotId });
  if (error) console.error("Failed to refund scan", error.message);
}

export async function grantScans(input: {
  storeId: string;
  source: "plan" | "topup" | "adjustment";
  scans: number;
  expiresAt: string | null;
  stripeId?: string | null;
  reason: string;
  note?: string | null;
}): Promise<boolean> {
  if (input.stripeId) {
    const { data: existing, error: existingError } = await supabase
      .from("scan_lots")
      .select("id")
      .eq("stripe_id", input.stripeId)
      .maybeSingle();
    if (existingError) throw new ApiError(500, existingError.message);
    if (existing) return false;
  }

  const { error } = await supabase.from("scan_lots").insert({
    store_id: input.storeId,
    source: input.source,
    scans_granted: input.scans,
    scans_remaining: input.scans,
    expires_at: input.expiresAt,
    stripe_id: input.stripeId ?? null,
  });
  if (error) {
    if (error.code === "23505") return false;
    throw new ApiError(500, error.message);
  }

  const { error: ledgerError } = await supabase.from("scan_ledger").insert({
    store_id: input.storeId,
    delta: input.scans,
    reason: input.reason,
    note: input.note ?? null,
  });
  if (ledgerError) throw new ApiError(500, ledgerError.message);
  return true;
}

export async function replacePlanScans(storeId: string, plan: PlanId, periodEnd: string | null, stripeId: string): Promise<void> {
  const created = await grantScans({
    storeId,
    source: "plan",
    scans: PLANS[plan].scans,
    expiresAt: periodEnd,
    stripeId,
    reason: "plan_grant",
    note: PLANS[plan].name,
  });
  // The checkout page and the webhook can both report the same payment.
  // A repeat must leave the scans that were already granted.
  if (!created) return;

  const { error } = await supabase
    .from("scan_lots")
    .update({ scans_remaining: 0 })
    .eq("store_id", storeId)
    .eq("source", "plan")
    .gt("scans_remaining", 0)
    .neq("stripe_id", stripeId);
  if (error) throw new ApiError(500, error.message);

  const { error: trialError } = await supabase
    .from("scan_lots")
    .update({ scans_remaining: 0 })
    .eq("store_id", storeId)
    .eq("source", "trial")
    .gt("scans_remaining", 0);
  if (trialError) throw new ApiError(500, trialError.message);
}

export async function grantTopup(storeId: string, topup: TopupId, stripeId: string): Promise<void> {
  const expires = new Date(Date.now() + TOPUP_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await grantScans({
    storeId,
    source: "topup",
    scans: TOPUPS[topup].scans,
    expiresAt: expires,
    stripeId,
    reason: "topup",
    note: `${TOPUPS[topup].scans} scans`,
  });
}

export async function adjustScans(storeId: string, delta: number, note: string): Promise<void> {
  if (delta > 0) {
    await grantScans({
      storeId,
      source: "adjustment",
      scans: delta,
      expiresAt: null,
      reason: "adjustment",
      note,
    });
    return;
  }

  let left = Math.abs(delta);
  const { data: lots, error: lotsError } = await supabase
    .from("scan_lots")
    .select("id, scans_remaining, expires_at, source")
    .eq("store_id", storeId)
    .gt("scans_remaining", 0);
  if (lotsError) throw new ApiError(500, lotsError.message);

  const now = Date.now();
  const usable = (lots ?? [])
    .filter((lot) => !lot.expires_at || new Date(lot.expires_at as string).getTime() > now)
    .sort((a, b) => (a.source === "plan" ? -1 : 1) - (b.source === "plan" ? -1 : 1));

  for (const lot of usable) {
    if (left <= 0) break;
    const take = Math.min(left, lot.scans_remaining as number);
    const { error } = await supabase
      .from("scan_lots")
      .update({ scans_remaining: (lot.scans_remaining as number) - take })
      .eq("id", lot.id as string);
    if (error) throw new ApiError(500, error.message);
    left -= take;
  }

  const removed = Math.abs(delta) - left;
  const { error } = await supabase.from("scan_ledger").insert({
    store_id: storeId,
    delta: -removed,
    reason: "adjustment",
    note,
  });
  if (error) throw new ApiError(500, error.message);
}

export async function markSubscribed(input: {
  storeId: string;
  plan: PlanId;
  customerId: string | null;
  subscriptionId: string | null;
}): Promise<void> {
  const { error } = await supabase
    .from("stores")
    .update({
      subscription_status: "active",
      subscription_plan: input.plan,
      stripe_customer_id: input.customerId,
      stripe_subscription_id: input.subscriptionId,
    })
    .eq("id", input.storeId);
  if (error) throw new ApiError(500, error.message);
}

/** Free access given by hand, and a trial, are one offer: having had one uses up the other. */
async function useUpTrial(storeId: string): Promise<void> {
  const store = await loadStore(storeId);
  // The trial belongs to the first store. Free days for another store leave it alone.
  if (store.id !== store.account_id) return;
  const { error } = await supabase
    .from("trial_claims")
    .upsert({ owner_hash: await ownerKey(storeId) }, { onConflict: "owner_hash", ignoreDuplicates: true });
  if (error) throw new ApiError(500, error.message);
}

/**
 * Free access with an end date. It uses the grace window, so nothing has to be
 * switched back: scans are free until that moment, the app shows the date, and
 * after it the store needs a plan.
 */
export async function giveFreeAccess(storeId: string, until: Date) {
  const settings = await getSettings();
  await useUpTrial(storeId);
  const { error } = await supabase
    .from("stores")
    // With subscriptions off for everyone, this store still has to end somewhere.
    .update({ subscription_override: settings.subscription_mode ? null : "on", grace_until: until.toISOString() })
    .eq("id", storeId);
  if (error) throw new ApiError(500, error.message);
  return accessOf(storeId);
}

/** Ends a running trial today. The owner chooses a plan to keep scanning. */
export async function endTrial(storeId: string) {
  const store = await loadStore(storeId);
  if (!inTrial(store)) throw new ApiError(409, "This store is not on a free trial.");
  const now = new Date().toISOString();
  const { error: lotError } = await supabase.from("scan_lots").update({ expires_at: now }).eq("store_id", storeId).eq("source", "trial");
  if (lotError) throw new ApiError(500, lotError.message);
  const { error } = await supabase.from("stores").update({ trial_ends_at: now }).eq("id", storeId);
  if (error) throw new ApiError(500, error.message);
  return accessOf(storeId);
}

async function accessOf(storeId: string) {
  const [settings, store] = await Promise.all([getSettings(), loadStore(storeId)]);
  return {
    subscription_override: store.subscription_override,
    grace_until: store.grace_until,
    subscription_enforced: subscriptionEnforced(settings.subscription_mode, store.subscription_override),
  };
}

export async function setStoreSubscriptionOverride(
  storeId: string,
  override: SubscriptionOverride,
  /** Ends free access now, and skips the 14 days a store would otherwise get. */
  endFree = false,
): Promise<{ subscription_override: SubscriptionOverride; grace_until: string | null; subscription_enforced: boolean }> {
  const [settings, store] = await Promise.all([getSettings(), loadStore(storeId)]);
  const patch: { subscription_override: SubscriptionOverride; grace_until?: string } = { subscription_override: override };
  if (endFree) {
    patch.grace_until = new Date().toISOString();
  } else if (override === "on" && !settings.trial_mode && !store.grace_until && !isPaying(store)) {
    patch.grace_until = new Date(Date.now() + GRACE_DAYS * 24 * 60 * 60 * 1000).toISOString();
  }
  const { error } = await supabase.from("stores").update(patch).eq("id", storeId);
  if (error) throw new ApiError(500, error.message);
  // Free access given by hand replaces the free trial: once it's switched
  // back on, the owner chooses a plan instead of starting a 7-day trial.
  // Also when free access stops, for stores that got it before this was recorded.
  const hadFree = store.subscription_override === "off" || (endFree && !!store.grace_until);
  if (override === "off" || hadFree) await useUpTrial(storeId);
  return accessOf(storeId);
}

/** Only when the subscription that ended is the store's own, not one it was switched away from. */
export async function markCanceled(storeId: string, subscriptionId: string): Promise<void> {
  const { error } = await supabase
    .from("stores")
    .update({ subscription_status: "canceled", stripe_subscription_id: null })
    .eq("id", storeId)
    .eq("stripe_subscription_id", subscriptionId);
  if (error) throw new ApiError(500, error.message);
}

export { loadStore };
