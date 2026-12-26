import { supabase } from "../db/supabase";
import { readAll } from "../utils/page";
import { inTrial } from "./billing";
import { creditAmount, loadCredits } from "./credits";
import { dollars, managersOf, notify, settingsOf, type Notice } from "./notifications";
import { loadPriceBook, priceAlerts } from "./priceBook";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MIN_GAP = 10 * 60 * 1000;
const DEFAULT_ZONE = "America/Los_Angeles";

let lastRun = 0;
let busy = false;

function localTime(now: Date, timeZone: string): { hour: number; weekday: string; date: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, hour: "2-digit", hourCycle: "h23", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return { hour: Number(part("hour")), weekday: part("weekday"), date: `${part("year")}-${part("month")}-${part("day")}` };
}

/**
 * How many days without an invoice is unusual for a store: one and a half
 * times its normal gap, or 7 days until it has shown a pattern.
 */
export function quietDays(days: string[]): number {
  const unique = [...new Set(days)].sort();
  if (unique.length < 4) return 7;
  const gaps = unique.slice(1).map((day, i) => (Date.parse(day) - Date.parse(unique[i]!)) / DAY).sort((a, b) => a - b);
  const middle = gaps[Math.floor(gaps.length / 2)]!;
  return Math.max(4, Math.ceil(middle * 1.5) + 1);
}

/**
 * Sends the notifications that depend on time. Runs every hour. People only
 * get them between 8 in the morning and 8 at night; anything later waits for
 * the next run. Running it more often is harmless: each event is told once.
 */
export async function runSchedule(now = new Date(), force = false): Promise<void> {
  if (busy || (!force && now.getTime() - lastRun < MIN_GAP)) return;
  busy = true;
  lastRun = now.getTime();
  try {
    for (const job of [uncheckedDeliveries, unpaidCredits, quietStores, firstInvoices, endingTrials, weeklySummary]) {
      try {
        await job(now);
      } catch (error) {
        console.error(`${job.name} failed`, error instanceof Error ? error.message : error);
      }
    }
  } finally {
    busy = false;
  }
}

async function notifyInDaytime(notice: Notice, now: Date): Promise<void> {
  const settings = await settingsOf(notice.userIds);
  const userIds = notice.userIds.filter((id) => {
    const { hour } = localTime(now, settings.get(id)?.timezone ?? DEFAULT_ZONE);
    return hour >= 8 && hour < 20;
  });
  await notify({ ...notice, userIds });
}

async function openStores() {
  return readAll<{ id: string; name: string; account_id: string }>((from, to) =>
    supabase.from("stores").select("id, name, account_id").is("archived_at", null).order("id").range(from, to)
  );
}

/** A day after an invoice is confirmed and nobody checked what arrived. */
async function uncheckedDeliveries(now: Date): Promise<void> {
  const invoices = await readAll<{
    id: string; store_id: string; invoice_number: string; created_by: string | null;
    vendors: { name: string } | null; stores: { archived_at: string | null }; deliveries: { id: string }[];
  }>((from, to) =>
    supabase
      .from("invoices")
      .select("id, store_id, invoice_number, created_by, vendors(name), stores!inner(archived_at), deliveries(id)")
      .eq("status", "confirmed")
      .lte("created_at", new Date(now.getTime() - DAY).toISOString())
      .gte("created_at", new Date(now.getTime() - 4 * DAY).toISOString())
      .order("id")
      .range(from, to)
  );
  for (const invoice of invoices) {
    if (invoice.deliveries.length > 0 || invoice.stores.archived_at) continue;
    const userIds = await managersOf(invoice.store_id);
    if (invoice.created_by && (await worksAt(invoice.created_by, invoice.store_id))) userIds.push(invoice.created_by);
    await notifyInDaytime(
      {
        kind: "unchecked",
        userIds,
        storeId: invoice.store_id,
        title: "Delivery not checked yet",
        body: `Count what arrived for ${invoice.vendors?.name ?? "your"} invoice ${invoice.invoice_number}.`,
        target: { screen: "invoice", id: invoice.id },
        key: `unchecked:${invoice.id}`,
      },
      now
    );
  }
}

async function worksAt(userId: string, storeId: string): Promise<boolean> {
  const { data, error } = await supabase.from("store_members").select("id").eq("user_id", userId).eq("store_id", storeId).maybeSingle();
  if (error) throw new Error(error.message);
  return !!data;
}

/** Two weeks after a credit was requested. */
async function unpaidCredits(now: Date): Promise<void> {
  const { data, error } = await supabase
    .from("credits")
    .select("id, store_id, requested_at, stores!inner(archived_at)")
    .eq("status", "requested")
    .lte("requested_at", new Date(now.getTime() - 14 * DAY).toISOString())
    .gte("requested_at", new Date(now.getTime() - 60 * DAY).toISOString());
  if (error) throw new Error(error.message);
  for (const row of data ?? []) {
    if ((row.stores as unknown as { archived_at: string | null }).archived_at) continue;
    const credit = (await loadCredits([row.store_id as string])).find((c) => c.id === row.id);
    if (!credit) continue;
    const days = Math.floor((now.getTime() - Date.parse(credit.requested_at!)) / DAY);
    await notifyInDaytime(
      {
        kind: "credit_unpaid",
        userIds: await managersOf(credit.store_id),
        storeId: credit.store_id,
        title: `Credit unpaid for ${days} days`,
        body: `${credit.vendors?.name ?? "A supplier"} still owes you ${
          credit.source !== "manual"
            ? `${dollars(creditAmount(credit))} from invoice ${credit.invoice_number}`
            : creditAmount(credit) > 0
              ? `${dollars(creditAmount(credit))} for damaged products`
              : "a credit for damaged products"
        }.`,
        target: { screen: "credit", id: credit.id },
        key: `credit_unpaid:${credit.id}:${credit.requested_at}`,
      },
      now
    );
  }
}

/** A store that went longer than usual without an invoice. */
async function quietStores(now: Date): Promise<void> {
  for (const store of await openStores()) {
    const { data, error } = await supabase
      .from("invoices")
      .select("created_at")
      .eq("store_id", store.id)
      .gte("created_at", new Date(now.getTime() - 120 * DAY).toISOString())
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw new Error(error.message);
    const last = data?.[0]?.created_at as string | undefined;
    if (!last) continue;
    const quiet = Math.floor((now.getTime() - Date.parse(last)) / DAY);
    // After a month the store has likely stopped, and a reminder is noise.
    if (quiet > 30 || quiet < quietDays((data ?? []).map((row) => (row.created_at as string).slice(0, 10)))) continue;
    await notifyInDaytime(
      {
        kind: "idle",
        userIds: await managersOf(store.id),
        storeId: store.id,
        title: `No invoices at ${store.name}`,
        body: `Nothing scanned for ${quiet} days, which is longer than usual. Scan the latest delivery so your prices stay up to date.`,
        target: { screen: "scan" },
        key: `idle:${store.id}:${last}`,
      },
      now
    );
  }
}

/**
 * An owner who signed up and never scanned anything: after 2 days, and once
 * more after 5. After 10 days it stops, so old accounts are left alone.
 */
async function firstInvoices(now: Date): Promise<void> {
  const { data, error } = await supabase
    .from("stores")
    .select("id, name, account_id, created_at")
    .is("archived_at", null)
    .lte("created_at", new Date(now.getTime() - 2 * DAY).toISOString())
    .gte("created_at", new Date(now.getTime() - 10 * DAY).toISOString());
  if (error) throw new Error(error.message);
  for (const store of data ?? []) {
    // An extra store of an owner who already scans is not a new user.
    if (store.id !== store.account_id) continue;
    const { data: scanned, error: scanError } = await supabase
      .from("invoices")
      .select("id, stores!inner(account_id)")
      .eq("stores.account_id", store.account_id)
      .limit(1);
    if (scanError) throw new Error(scanError.message);
    if (scanned && scanned.length > 0) continue;
    const second = now.getTime() - Date.parse(store.created_at as string) >= 5 * DAY;
    await notifyInDaytime(
      {
        kind: "idle",
        userIds: await ownersOf(store.id as string),
        storeId: store.id as string,
        title: second ? "Your first invoice is still waiting" : "Scan your first invoice",
        body: second
          ? "Take a photo of any supplier invoice. InvoMatch reads the items and prices, and tells you when one goes up."
          : `Take a photo of the latest invoice at ${store.name}. InvoMatch reads the items and prices for you.`,
        target: { screen: "scan" },
        key: `first_invoice:${store.id}:${second ? 2 : 1}`,
      },
      now
    );
  }
}

async function endingTrials(now: Date): Promise<void> {
  const { data, error } = await supabase
    .from("stores")
    .select("id, subscription_status, trial_ends_at")
    .gt("trial_ends_at", now.toISOString())
    .lte("trial_ends_at", new Date(now.getTime() + 2 * DAY).toISOString());
  if (error) throw new Error(error.message);
  for (const store of data ?? []) {
    if (!inTrial(store as Parameters<typeof inTrial>[0])) continue;
    const userIds = await ownersOf(store.id as string);
    const zone = (await settingsOf(userIds)).get(userIds[0] ?? "")?.timezone ?? DEFAULT_ZONE;
    const ends = new Date(store.trial_ends_at as string);
    const today = localTime(ends, zone).date === localTime(now, zone).date;
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long" }).format(ends);
    await notifyInDaytime(
      {
        kind: "trial",
        userIds,
        storeId: store.id as string,
        title: today ? "Your free trial ends today" : `Your free trial ends ${weekday}`,
        body: "Choose a plan to keep scanning invoices and checking deliveries.",
        target: { screen: "plan" },
        key: `trial:${store.id}:${today ? "last" : "soon"}`,
      },
      now
    );
  }
}

export async function ownersOf(storeId: string): Promise<string[]> {
  const { data, error } = await supabase.from("store_members").select("user_id").eq("store_id", storeId).eq("role", "owner");
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => row.user_id as string);
}

/** Sunday evening, in each person's own time zone. */
async function weeklySummary(now: Date): Promise<void> {
  const members = await readAll<{ user_id: string; store_id: string; stores: { account_id: string; archived_at: string | null } }>((from, to) =>
    supabase
      .from("store_members")
      .select("user_id, store_id, stores!inner(account_id, archived_at)")
      .in("role", ["owner", "admin"])
      .is("stores.archived_at", null)
      .order("id")
      .range(from, to)
  );
  const settings = await settingsOf([...new Set(members.map((m) => m.user_id))]);
  const people = new Map<string, { accountId: string; storeIds: string[]; date: string }>();
  for (const member of members) {
    const local = localTime(now, settings.get(member.user_id)?.timezone ?? DEFAULT_ZONE);
    if (local.weekday !== "Sun" || local.hour < 17 || local.hour > 20) continue;
    const entry = people.get(member.user_id) ?? { accountId: member.stores.account_id, storeIds: [], date: local.date };
    entry.storeIds.push(member.store_id);
    people.set(member.user_id, entry);
  }

  const books = new Map<string, Awaited<ReturnType<typeof loadPriceBook>>>();
  const weekAgo = new Date(now.getTime() - 7 * DAY).toISOString();
  for (const [userId, person] of people) {
    const { data, error } = await supabase
      .from("invoices")
      .select("total")
      .in("store_id", person.storeIds)
      .eq("status", "confirmed")
      .gte("created_at", weekAgo)
      .limit(1000);
    if (error) throw new Error(error.message);
    if (!data || data.length === 0) continue;
    const book = books.get(person.accountId) ?? (await loadPriceBook(person.accountId, now));
    books.set(person.accountId, book);
    const rises = priceAlerts(book, person.storeIds, { now }).filter((a) => a.new_price > a.previous_price).length;
    const owed = (await loadCredits(person.storeIds))
      .filter((c) => c.status === "open" || c.status === "requested")
      .reduce((sum, c) => sum + creditAmount(c), 0);
    const spent = data.reduce((sum, row) => sum + Number(row.total), 0);
    const parts = [`${data.length} invoice${data.length === 1 ? "" : "s"} for ${dollars(spent)}.`];
    if (rises > 0) parts.push(`${rises} price increase${rises === 1 ? "" : "s"} to review.`);
    if (owed > 0) parts.push(`Suppliers owe you ${dollars(owed)}.`);
    await notify({
      kind: "weekly",
      userIds: [userId],
      title: "Your week in review",
      body: parts.join(" "),
      target: { screen: "savings" },
      key: `weekly:${person.date}`,
    });
  }
}
