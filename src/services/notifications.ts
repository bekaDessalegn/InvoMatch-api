import { supabase } from "../db/supabase";
import { cheaperOffers, loadPriceBook, priceAlerts } from "./priceBook";
import { sendPush, type PushMessage } from "./push";

/** Kinds people can turn off. Keep in step with the app's notification settings. */
export const KINDS = ["price_up", "cheaper", "unchecked", "credit_unpaid", "idle", "weekly", "low_scans", "trial", "news"] as const;
export type Kind = (typeof KINDS)[number];

/** Where a tap goes in the app. */
export interface Target {
  screen: string;
  id?: string;
}

export interface Notice {
  kind: Kind;
  userIds: string[];
  storeId?: string | null;
  title: string;
  body: string;
  target?: Target;
  /** The same key is only ever told once to each person. */
  key: string;
  announcementId?: string;
  /** Gets it in the inbox only: they just did this themselves. */
  quietFor?: string;
}

export interface Settings {
  off: string[];
  timezone: string;
}

export async function settingsOf(userIds: string[]): Promise<Map<string, Settings>> {
  const found = new Map<string, Settings>();
  for (let from = 0; from < userIds.length; from += 200) {
    const { data, error } = await supabase
      .from("notification_settings")
      .select("user_id, off, timezone")
      .in("user_id", userIds.slice(from, from + 200));
    if (error) throw new Error(error.message);
    for (const row of data ?? []) found.set(row.user_id as string, { off: row.off as string[], timezone: row.timezone as string });
  }
  return found;
}

/** Puts a notification in each inbox and on each phone. Returns who got it. */
export async function notify(notice: Notice): Promise<{ inbox: number; phones: number }> {
  const everyone = [...new Set(notice.userIds)];
  if (everyone.length === 0) return { inbox: 0, phones: 0 };
  const settings = await settingsOf(everyone);
  const isOff = (userId: string) => settings.get(userId)?.off.includes(notice.kind) ?? false;
  // News stays readable in the inbox even for people who turned it off.
  const userIds = notice.kind === "news" ? everyone : everyone.filter((id) => !isOff(id));

  const added: { id: string; user_id: string }[] = [];
  for (let from = 0; from < userIds.length; from += 200) {
    const { data, error } = await supabase
      .from("notifications")
      .upsert(
        userIds.slice(from, from + 200).map((user_id) => ({
          user_id,
          store_id: notice.storeId ?? null,
          announcement_id: notice.announcementId ?? null,
          kind: notice.kind,
          title: notice.title,
          body: notice.body,
          target: notice.target ?? {},
          event_key: notice.key,
        })),
        { onConflict: "user_id,event_key", ignoreDuplicates: true }
      )
      .select("id, user_id");
    if (error) throw new Error(error.message);
    added.push(...((data ?? []) as typeof added));
  }

  const messages = new Map<string, PushMessage>();
  for (const row of added) {
    if (row.user_id === notice.quietFor || isOff(row.user_id)) continue;
    messages.set(row.user_id, {
      title: notice.title,
      body: notice.body,
      data: {
        notification_id: row.id,
        store_id: notice.storeId ?? "",
        screen: notice.target?.screen ?? "",
        id: notice.target?.id ?? "",
      },
    });
  }
  return { inbox: added.length, phones: await sendPush(messages) };
}

export async function managersOf(storeId: string): Promise<string[]> {
  const { data, error } = await supabase.from("store_members").select("user_id").eq("store_id", storeId).in("role", ["owner", "admin"]);
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => row.user_id as string);
}

/** Ends a sentence with a name. "Cascade Beverage Co." already has its period. */
export function endName(name: string): string {
  return name.endsWith(".") ? name : `${name}.`;
}

export function dollars(amount: number): string {
  return amount.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

/** Right after an invoice is confirmed: what went up, and what is cheaper elsewhere. */
export async function notifyPrices(input: { accountId: string; storeId: string; invoiceId: string; actorId: string }): Promise<void> {
  const book = await loadPriceBook(input.accountId);
  const userIds = await managersOf(input.storeId);
  const rises = priceAlerts(book, [input.storeId])
    .filter((alert) => alert.source_invoice_id === input.invoiceId && alert.new_price > alert.previous_price)
    .sort((a, b) => b.loss - a.loss);
  const first = rises[0];
  if (first) {
    const percent = Math.max(1, Math.round(((first.new_price - first.previous_price) / first.previous_price) * 100));
    await notify({
      kind: "price_up",
      userIds,
      storeId: input.storeId,
      title: rises.length === 1 ? `${first.item_name} costs ${percent}% more` : `${rises.length} prices went up`,
      body:
        rises.length === 1
          ? `Now ${dollars(first.new_price)} from ${endName(first.vendor_name)} It was ${dollars(first.previous_price)} last time.`
          : `${first.item_name} went from ${dollars(first.previous_price)} to ${dollars(first.new_price)}. Check your shelf prices.`,
      target: { screen: "prices" },
      key: `price_up:${input.invoiceId}`,
      quietFor: input.actorId,
    });
  }

  const bought = new Set(book.rows.filter((row) => row.invoice_id === input.invoiceId).map((row) => row.item_id));
  const offers = cheaperOffers(book, [input.storeId]).filter((offer) => bought.has(offer.item_id) && !offer.best.stale);
  const best = offers[0];
  if (best) {
    await notify({
      kind: "cheaper",
      userIds,
      storeId: input.storeId,
      title: offers.length === 1 ? `${best.item_name} is cheaper at ${best.best.vendor_name}` : `${offers.length} items are cheaper elsewhere`,
      body:
        offers.length === 1
          ? `${dollars(best.best.unit_cost)} there. You pay ${dollars(best.current.unit_cost)} at ${endName(best.current.vendor_name)}`
          : `${best.item_name} is ${dollars(best.best.unit_cost)} at ${endName(best.best.vendor_name)} You pay ${dollars(best.current.unit_cost)}.`,
      target: offers.length === 1 ? { screen: "item", id: best.item_id } : { screen: "cheaper" },
      // Only tell again when the offer itself changes, not on every invoice.
      key: `cheaper:${input.storeId}:${offers.map((o) => `${o.item_id.slice(0, 8)}@${o.best.unit_cost.toFixed(2)}`).sort().join(",")}`,
      quietFor: input.actorId,
    });
  }
}
