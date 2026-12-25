import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import {
  adjustScans,
  endTrial,
  giveFreeAccess,
  inTrial,
  PLANS,
  type PlanId,
  scanBalances,
  setStoreSubscriptionOverride,
  setSubscriptionMode,
  setTrialMode,
  subscriptionEnforced,
  TOPUPS,
} from "../services/billing";
import { readAll } from "../utils/page";

const settingsSchema = z
  .object({
    subscription_mode: z.boolean().optional(),
    trial_mode: z.boolean().optional(),
  })
  .refine((value) => value.subscription_mode !== undefined || value.trial_mode !== undefined, "Nothing to change.");

const overrideSchema = z.object({
  override: z.enum(["on", "off", "platform"]),
  /** A date gives free access until then. null ends free access now. */
  free_until: z.string().datetime().nullable().optional(),
});
const MAX_FREE_DAYS = 366;

const registersSchema = z.object({ enabled: z.boolean() });

const adjustSchema = z.object({
  delta: z.number().int().refine((value) => value !== 0, "Enter a number of scans to add or remove."),
  note: z.string().min(1, "Add a short note so the change has a reason."),
});

export async function getAdminOverview(_req: Request, res: Response) {
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);

  const [{ data: settings, error: settingsError }, { data: stores, error: storesError }, { count, error: scanError }] =
    await Promise.all([
      supabase.from("platform_settings").select("subscription_mode, trial_mode").eq("id", 1).single(),
      supabase.from("stores").select("id, account_id, subscription_status, subscription_plan, subscription_override, trial_ends_at"),
      supabase
        .from("scan_ledger")
        .select("id", { count: "exact", head: true })
        .eq("reason", "scan")
        .gte("created_at", monthStart.toISOString()),
    ]);
  const { data: topups, error: topupError } = await supabase
    .from("scan_lots")
    .select("scans_granted")
    .eq("source", "topup")
    .gte("created_at", new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());
  if (topupError) throw new ApiError(500, topupError.message);
  if (settingsError) throw new ApiError(500, settingsError.message);
  if (storesError) throw new ApiError(500, storesError.message);
  if (scanError) throw new ApiError(500, scanError.message);

  // Every store has its own plan.
  const rows = stores ?? [];
  const owners = rows.filter((store) => store.id === store.account_id).length;
  const people = await listPeople();
  const platformOn = Boolean(settings.subscription_mode);
  const paying = rows.filter((store) => store.subscription_status === "active" && store.subscription_plan);
  const plans = (Object.keys(PLANS) as PlanId[]).map((id) => ({
    id,
    name: PLANS[id].name,
    scans: PLANS[id].scans,
    price_cents: PLANS[id].amountCents,
    /** Stores on this plan. */
    accounts: paying.filter((store) => store.subscription_plan === id).length,
  }));
  const topupPrice = new Map<number, number>(Object.values(TOPUPS).map((pack) => [pack.scans, pack.amountCents]));
  res.json({
    data: {
      plans,
      // List prices. Discounts, refunds and Stripe's fee are not in here.
      monthly_revenue_cents: plans.reduce((sum, plan) => sum + plan.accounts * plan.price_cents, 0),
      topups_30_days: {
        count: (topups ?? []).length,
        cents: (topups ?? []).reduce((sum, lot) => sum + (topupPrice.get(Number(lot.scans_granted)) ?? 0), 0),
      },
      past_due: rows.filter((store) => store.subscription_status === "past_due").length,
      subscription_mode: platformOn,
      trial_mode: Boolean(settings.trial_mode),
      on_trial: rows.filter((store) => inTrial(store as Parameters<typeof inTrial>[0])).length,
      stores: rows.length,
      accounts: owners,
      paying: paying.length,
      scans_this_month: count ?? 0,
      users: people.length,
      users_without_store: people.filter((person) => !person.store_id).length,
      forced_on: rows.filter((store) => store.subscription_override === "on").length,
      forced_off: rows.filter((store) => store.subscription_override === "off").length,
    },
  });
}

export async function getAdminSettings(_req: Request, res: Response) {
  const { data, error } = await supabase.from("platform_settings").select("subscription_mode, trial_mode, updated_at").eq("id", 1).single();
  if (error) throw new ApiError(500, error.message);
  res.json({ data });
}

export async function patchAdminSettings(req: Request, res: Response) {
  const parsed = settingsSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid settings", parsed.error.flatten());
  const { subscription_mode: subscriptionMode, trial_mode: trialMode } = parsed.data;
  // The trial goes first: turning subscriptions on checks it to decide
  // whether stores get a trial or the grace window.
  let data = trialMode === undefined ? undefined : await setTrialMode(trialMode);
  if (subscriptionMode !== undefined) data = await setSubscriptionMode(subscriptionMode);
  res.json({ data });
}

export async function listAdminStores(_req: Request, res: Response) {
  const [{ data: settings, error: settingsError }, { data: stores, error }, { data: members, error: membersError }, { data: profiles, error: profilesError }] =
    await Promise.all([
      supabase.from("platform_settings").select("subscription_mode").eq("id", 1).single(),
      supabase
        .from("stores")
        .select("id, account_id, name, archived_at, subscription_status, subscription_plan, subscription_override, grace_until, trial_ends_at, created_at, register_features")
        .order("created_at", { ascending: false }),
      supabase.from("store_members").select("store_id, user_id, role").eq("role", "owner"),
      supabase.from("user_profiles").select("user_id, email, full_name"),
    ]);
  if (settingsError) throw new ApiError(500, settingsError.message);
  if (error) throw new ApiError(500, error.message);
  if (membersError) throw new ApiError(500, membersError.message);
  if (profilesError) throw new ApiError(500, profilesError.message);
  const platformOn = Boolean(settings.subscription_mode);

  const profileByUser = new Map((profiles ?? []).map((profile) => [profile.user_id as string, profile]));
  const ownerByStore = new Map((members ?? []).map((member) => [member.store_id as string, member.user_id as string]));

  const [lots, activity] = await Promise.all([
    readAll<{ store_id: string; source: string; scans_remaining: number; expires_at: string | null }>((from, to) =>
      supabase.from("scan_lots").select("store_id, source, scans_remaining, expires_at").gt("scans_remaining", 0).order("id").range(from, to),
    ),
    readAll<{ store_id: string; created_at: string; status: string }>((from, to) =>
      supabase.from("invoices").select("store_id, created_at, status").order("id").range(from, to),
    ),
  ]);
  const usage = new Map<string, { invoices: number; last: string | null }>();
  for (const row of activity) {
    const seen = usage.get(row.store_id) ?? { invoices: 0, last: null };
    seen.invoices += 1;
    if (!seen.last || row.created_at > seen.last) seen.last = row.created_at;
    usage.set(row.store_id, seen);
  }

  const withBalances = (stores ?? []).map((store) => {
      const balances = balancesFrom(lots.filter((lot) => lot.store_id === store.id));
      const ownerId = ownerByStore.get(store.id as string);
      const owner = ownerId ? profileByUser.get(ownerId) : undefined;
      return {
        ...store,
        // Other stores of the same owner. Each has its own plan and scans.
        other_stores: (stores ?? [])
          .filter((other) => other.account_id === store.account_id && other.id !== store.id)
          .map((other) => ({ id: other.id, name: other.name, archived: !!other.archived_at })),
        in_trial: inTrial(store as Parameters<typeof inTrial>[0]),
        owner_name: (owner?.full_name as string | undefined) ?? null,
        owner_email: (owner?.email as string | undefined) ?? null,
        subscription_enforced: subscriptionEnforced(platformOn, normalizeOverride(store.subscription_override)),
        plan_scans_remaining: balances.plan,
        topup_scans_remaining: balances.topup,
        trial_scans_remaining: balances.trial,
        scans_remaining: balances.plan + balances.topup + balances.trial,
        invoices: usage.get(store.id as string)?.invoices ?? 0,
        last_invoice_at: usage.get(store.id as string)?.last ?? null,
      };
    });

  res.json({ data: withBalances });
}

export async function getAdminStore(req: Request, res: Response) {
  const storeId = req.params.id as string;
  const [{ data: store, error }, { data: members, error: membersError }, { data: ledger, error: ledgerError }] =
    await Promise.all([
      supabase
        .from("stores")
        .select("id, account_id, name, address, archived_at, subscription_status, subscription_plan, subscription_override, grace_until, trial_ends_at, created_at, stripe_customer_id, register_features")
        .eq("id", storeId)
        .maybeSingle(),
      supabase.from("store_members").select("user_id, role, created_at").eq("store_id", storeId),
      supabase
        .from("scan_ledger")
        .select("id, delta, reason, note, created_at")
        .eq("store_id", storeId)
        .order("created_at", { ascending: false })
        .limit(40),
    ]);
  if (error) throw new ApiError(500, error.message);
  if (!store) throw new ApiError(404, "Store not found");
  if (membersError) throw new ApiError(500, membersError.message);
  if (ledgerError) throw new ApiError(500, ledgerError.message);

  const userIds = (members ?? []).map((member) => member.user_id as string);
  const { data: profiles, error: profilesError } =
    userIds.length === 0
      ? { data: [], error: null }
      : await supabase.from("user_profiles").select("user_id, email, full_name").in("user_id", userIds);
  if (profilesError) throw new ApiError(500, profilesError.message);
  const profileByUser = new Map((profiles ?? []).map((profile) => [profile.user_id as string, profile]));
  const balances = await scanBalances(storeId);
  const { data: settings, error: settingsError } = await supabase
    .from("platform_settings")
    .select("subscription_mode")
    .eq("id", 1)
    .single();
  if (settingsError) throw new ApiError(500, settingsError.message);

  const { data: owned, error: ownedError } = await supabase
    .from("stores")
    .select("id, name, address, archived_at, created_at, subscription_status, subscription_plan, subscription_override, grace_until, trial_ends_at")
    .eq("account_id", store.account_id)
    .order("created_at", { ascending: true });
  if (ownedError) throw new ApiError(500, ownedError.message);
  const ids = (owned ?? []).map((row) => row.id as string);
  const counted = async (table: string, column: string, values: string[]) => {
    const { count, error: countError } = await supabase.from(table).select("id", { count: "exact", head: true }).in(column, values);
    if (countError) throw new ApiError(500, countError.message);
    return count ?? 0;
  };
  const [invoices, deliveries, vendors, items, scanned] = await Promise.all([
    counted("invoices", "store_id", [storeId]),
    counted("deliveries", "store_id", [storeId]),
    counted("vendors", "store_id", [store.account_id as string]),
    counted("items", "store_id", [store.account_id as string]),
    readAll<{ store_id: string; created_at: string }>((from, to) =>
      supabase.from("invoices").select("store_id, created_at").in("store_id", ids).order("id").range(from, to),
    ),
  ]);

  res.json({
    data: {
      ...store,
      owner_name: null,
      owner_email: null,
      ...ownerOf(members ?? [], profileByUser),
      stats: {
        invoices,
        deliveries,
        vendors,
        items,
        last_invoice_at: scanned.filter((row) => row.store_id === storeId).reduce<string | null>((last, row) => (!last || row.created_at > last ? row.created_at : last), null),
      },
      stores: (owned ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        address: row.address,
        archived: !!row.archived_at,
        created_at: row.created_at,
        invoices: scanned.filter((invoice) => invoice.store_id === row.id).length,
        subscription_status: row.subscription_status,
        subscription_plan: row.subscription_plan,
        subscription_override: normalizeOverride(row.subscription_override),
        subscription_enforced: subscriptionEnforced(Boolean(settings.subscription_mode), normalizeOverride(row.subscription_override)),
        grace_until: row.grace_until,
        trial_ends_at: row.trial_ends_at,
        in_trial: inTrial(row as Parameters<typeof inTrial>[0]),
      })),
      subscription_override: normalizeOverride(store.subscription_override),
      subscription_enforced: subscriptionEnforced(Boolean(settings.subscription_mode), normalizeOverride(store.subscription_override)),
      in_trial: inTrial(store as Parameters<typeof inTrial>[0]),
      has_stripe: Boolean(store.stripe_customer_id),
      ...{
        plan_scans_remaining: balances.plan,
        topup_scans_remaining: balances.topup,
        trial_scans_remaining: balances.trial,
        scans_remaining: balances.plan + balances.topup + balances.trial,
      },
      members: [...new Map((members ?? []).map((member) => [member.user_id as string, member])).values()].map((member) => {
        const profile = profileByUser.get(member.user_id as string);
        return {
          user_id: member.user_id,
          role: member.role,
          full_name: (profile?.full_name as string | undefined) ?? "Team member",
          email: (profile?.email as string | undefined) ?? "",
        };
      }),
      ledger: ledger ?? [],
    },
  });
}

export async function patchAdminStoreSubscription(req: Request, res: Response) {
  const parsed = overrideSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Choose on, off, or platform.", parsed.error.flatten());
  const storeId = req.params.id as string;
  const { override: choice, free_until: freeUntil } = parsed.data;
  if (freeUntil) {
    const until = new Date(freeUntil);
    const days = (until.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    if (days <= 0) throw new ApiError(400, "Choose a date in the future.");
    if (days > MAX_FREE_DAYS) throw new ApiError(400, "Free access can be at most one year.");
    res.json({ data: await giveFreeAccess(storeId, until) });
    return;
  }
  const override = choice === "platform" ? null : choice;
  const data = await setStoreSubscriptionOverride(storeId, override, freeUntil === null);
  res.json({ data });
}

/** Register features are off for a store until they are turned on here. */
export async function patchAdminStoreRegisters(req: Request, res: Response) {
  const parsed = registersSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Choose on or off.", parsed.error.flatten());
  const { data, error } = await supabase
    .from("stores")
    .update({ register_features: parsed.data.enabled })
    .eq("id", req.params.id as string)
    .select("register_features")
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!data) throw new ApiError(404, "Store not found");
  res.json({ data });
}

export async function postAdminEndTrial(req: Request, res: Response) {
  res.json({ data: await endTrial(req.params.id as string) });
}

export async function listAdminUsers(_req: Request, res: Response) {
  res.json({ data: await listPeople() });
}

export async function postAdminScanAdjustment(req: Request, res: Response) {
  const parsed = adjustSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid scan adjustment", parsed.error.flatten());
  const storeId = req.params.id as string;
  await adjustScans(storeId, parsed.data.delta, parsed.data.note.trim());
  const balances = await scanBalances(storeId);
  res.json({ data: { scans_remaining: balances.plan + balances.topup + balances.trial, ...balances } });
}

/** Same sums as scanBalances, from lots that are already read. */
function balancesFrom(lots: { source: string; scans_remaining: number; expires_at: string | null }[]) {
  const totals = { plan: 0, topup: 0, trial: 0 };
  for (const lot of lots) {
    if (lot.expires_at && new Date(lot.expires_at).getTime() <= Date.now()) continue;
    totals[lot.source === "plan" ? "plan" : lot.source === "trial" ? "trial" : "topup"] += lot.scans_remaining;
  }
  return totals;
}

function normalizeOverride(value: unknown): "on" | "off" | null {
  return value === "on" || value === "off" ? value : null;
}

function ownerOf(members: { user_id: unknown; role: unknown }[], profiles: Map<string, { email?: unknown; full_name?: unknown }>) {
  const owner = members.find((member) => member.role === "owner");
  const profile = owner ? profiles.get(owner.user_id as string) : undefined;
  return profile ? { owner_name: (profile.full_name as string) || null, owner_email: (profile.email as string) || null } : {};
}

async function listAuthUsers() {
  const users = [];
  for (let page = 1; page <= 20; page += 1) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new ApiError(500, error.message);
    users.push(...data.users);
    if (data.users.length < 200) break;
  }
  return users;
}

async function listPeople() {
  const [authUsers, membersResult, profilesResult, storesResult] = await Promise.all([
    listAuthUsers(),
    supabase.from("store_members").select("user_id, store_id, role"),
    supabase.from("user_profiles").select("user_id, email, full_name"),
    supabase.from("stores").select("id, account_id, name"),
  ]);
  if (membersResult.error) throw new ApiError(500, membersResult.error.message);
  if (profilesResult.error) throw new ApiError(500, profilesResult.error.message);
  if (storesResult.error) throw new ApiError(500, storesResult.error.message);

  // Someone can open several stores of one owner. Show the owner's first.
  const accountOf = new Map((storesResult.data ?? []).map((store) => [store.id as string, store.account_id as string]));
  const memberByUser = new Map(
    (membersResult.data ?? []).map((member) => [
      member.user_id as string,
      { ...member, store_id: accountOf.get(member.store_id as string) ?? member.store_id },
    ]),
  );
  const profileByUser = new Map((profilesResult.data ?? []).map((profile) => [profile.user_id as string, profile]));
  const storeNameById = new Map((storesResult.data ?? []).map((store) => [store.id as string, store.name as string]));

  return authUsers
    .map((user) => {
      const member = memberByUser.get(user.id);
      const profile = profileByUser.get(user.id);
      const metaName = typeof user.user_metadata?.full_name === "string" ? user.user_metadata.full_name : "";
      const storeId = (member?.store_id as string | undefined) ?? null;
      return {
        id: user.id,
        email: (profile?.email as string | undefined) || user.email || "",
        full_name:
          (profile?.full_name as string | undefined) || metaName || (user.email ? user.email.split("@")[0] : "User"),
        created_at: user.created_at ?? null,
        last_sign_in_at: user.last_sign_in_at ?? null,
        store_id: storeId,
        store_name: storeId ? (storeNameById.get(storeId) ?? null) : null,
        role: (member?.role as string | undefined) ?? null,
      };
    })
    .sort((left, right) => (right.created_at ?? "").localeCompare(left.created_at ?? ""));
}
