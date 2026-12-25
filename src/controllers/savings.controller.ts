import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { creditAmount, loadCredits } from "../services/credits";
import { accountStores, cheaperOffers, loadPriceBook, priceAlerts, storeDifferences, storePrices, supplierPrices } from "../services/priceBook";
import { isPlanId, loadStore, PLANS, TOPUPS } from "../services/billing";
import { applyListedPrices } from "../services/stripeBilling";
import { money } from "../utils/cost";
import { readAll } from "../utils/page";

const MONTHS = 6;

/** "2026-12" in the given time zone, so a credit on the 31st lands in the right month. */
export function monthKey(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit" }).formatToParts(date);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${part("year")}-${part("month")}`;
}

export function validTimeZone(value: unknown): string {
  if (typeof value !== "string" || !value) return "America/Los_Angeles";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value;
  } catch {
    return "America/Los_Angeles";
  }
}

function lastMonths(now: Date, timeZone: string): string[] {
  const [year, month] = monthKey(now, timeZone).split("-").map(Number) as [number, number];
  return Array.from({ length: MONTHS }, (_, i) => {
    const date = new Date(Date.UTC(year, month - 1 - (MONTHS - 1 - i), 1));
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

/** Adds amounts, and says whether they cover a month, one delivery, or a mix. */
function total(rows: { amount: number; basis: "month" | "delivery" }[]) {
  const kinds = new Set(rows.map((row) => row.basis));
  return {
    amount: money(rows.reduce((sum, row) => sum + row.amount, 0)),
    basis: kinds.size > 1 ? "mixed" : (rows[0]?.basis ?? "month"),
    count: rows.length,
  };
}

/**
 * GET /savings
 *
 * "Recovered" is money suppliers paid back, typed in when it arrived.
 * "Protected" is cost increases followed by a new shelf price. Everything
 * under `possible` is an estimate and never part of the total.
 */
export async function getSavings(req: Request, res: Response) {
  const timeZone = validTimeZone(req.query.tz);
  const now = new Date();
  const months = lastMonths(now, timeZone);
  const from = new Date(`${months[0]}-01T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 1);
  const since = from.toISOString();
  const current = months.at(-1)!;

  const [book, credits, reviews, deliveries] = await Promise.all([
    loadPriceBook(req.accountId!, now),
    loadCredits(req.storeIds!),
    readAll<{ decision: string; protected_amount: number; created_at: string }>((a, b) =>
      supabase
        .from("price_reviews")
        .select("decision, protected_amount, created_at")
        .in("store_id", req.storeIds!)
        .gte("created_at", since)
        .order("id")
        .range(a, b)
    ),
    readAll<{ invoice_id: string; created_at: string }>((a, b) =>
      supabase
        .from("deliveries")
        .select("invoice_id, created_at")
        .in("store_id", req.storeIds!)
        .gte("created_at", new Date(now.getTime() - 32 * 24 * 60 * 60 * 1000).toISOString())
        .order("id")
        .range(a, b)
    ),
  ]);

  const recovered = new Map<string, number>();
  for (const credit of credits) {
    if (credit.status !== "received" || !credit.closed_at) continue;
    const key = monthKey(new Date(credit.closed_at), timeZone);
    recovered.set(key, (recovered.get(key) ?? 0) + Number(credit.amount_received ?? 0));
  }
  const protectedBy = new Map<string, number>();
  for (const review of reviews) {
    const key = monthKey(new Date(review.created_at), timeZone);
    protectedBy.set(key, (protectedBy.get(key) ?? 0) + Number(review.protected_amount));
  }

  const alerts = priceAlerts(book, req.storeIds!, { now }).filter((alert) => alert.new_price > alert.previous_price);
  const offers = cheaperOffers(book, req.storeIds!, now);
  const open = credits.filter((credit) => credit.status === "open" || credit.status === "requested");
  const thisMonth = (value: string) => monthKey(new Date(value), timeZone) === current;

  // What the stores in this report pay for their plans.
  let plan: { name: string; amount_cents: number; count: number } | null = null;
  if (req.storeRole === "owner") {
    const paid = (await Promise.all(req.storeIds!.map(loadStore))).flatMap((store) =>
      store.subscription_status === "active" && store.subscription_plan && isPlanId(store.subscription_plan) ? [store.subscription_plan] : []
    );
    if (paid.length > 0) {
      const listed = await applyListedPrices({ plans: PLANS, topups: TOPUPS });
      plan = {
        name: [...new Set(paid.map((id) => listed.plans[id].name))].join(" and "),
        amount_cents: paid.reduce((sum, id) => sum + listed.plans[id].amountCents, 0),
        count: paid.length,
      };
    }
  }

  res.json({
    data: {
      months: months.map((month) => ({
        month,
        recovered: money(recovered.get(month) ?? 0),
        protected: money(protectedBy.get(month) ?? 0),
      })),
      possible: {
        price_increases: total(alerts.map((alert) => ({ amount: alert.loss, basis: alert.loss_basis }))),
        credits: { amount: money(open.reduce((sum, credit) => sum + creditAmount(credit), 0)), count: open.length },
        cheaper: total(offers.map((offer) => ({ amount: offer.saving, basis: offer.basis }))),
      },
      month: {
        deliveries_checked: new Set(deliveries.filter((d) => thisMonth(d.created_at)).map((d) => d.invoice_id)).size,
        items_short: credits
          .filter((credit) => thisMonth(credit.created_at))
          .reduce((sum, credit) => sum + credit.credit_lines.reduce((n, line) => n + Number(line.quantity), 0), 0),
        price_increases: alerts.length + reviews.filter((review) => review.decision !== "seen" && thisMonth(review.created_at)).length,
      },
      plan,
    },
  });
}

/** GET /savings/suppliers */
export async function listCheaper(req: Request, res: Response) {
  const book = await loadPriceBook(req.accountId!);
  const offers = cheaperOffers(book, req.storeIds!);
  res.json({ data: { offers, total: total(offers.map((offer) => ({ amount: offer.saving, basis: offer.basis }))) } });
}

const hideSchema = z.object({ item_id: z.string().uuid(), store_id: z.string().uuid() });

/** POST /savings/suppliers/hide — comes back only if the price drops further. */
export async function hideCheaper(req: Request, res: Response) {
  const parsed = hideSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Choose an item to hide", parsed.error.flatten());
  if (!req.access!.some((store) => store.id === parsed.data.store_id)) throw new ApiError(404, "Store not found");
  const book = await loadPriceBook(req.accountId!);
  const offer = cheaperOffers(book, [parsed.data.store_id], new Date(), true).find((row) => row.item_id === parsed.data.item_id);
  if (offer) {
    const { error } = await supabase
      .from("hidden_offers")
      .upsert({ store_id: offer.store_id, item_id: offer.item_id, unit_cost: offer.best.unit_cost, created_at: new Date().toISOString() });
    if (error) throw new ApiError(500, error.message);
  }
  res.status(204).send();
}

/** GET /savings/stores — the same item at different costs in different stores. */
export async function compareStores(req: Request, res: Response) {
  const book = await loadPriceBook(req.accountId!);
  res.json({ data: storeDifferences(book, req.access!.map((store) => store.id)) });
}

/** GET /items/:id/compare — every supplier's price, and what each store pays. */
export async function compareItem(req: Request, res: Response) {
  const book = await loadPriceBook(req.accountId!);
  const itemId = req.params.id as string;
  const item = book.items.get(itemId);
  if (!item) throw new ApiError(404, "Item not found");
  const current = book.rows.find((row) => row.item_id === itemId && req.storeIds!.includes(row.store_id));
  res.json({
    data: {
      suppliers: supplierPrices(book, itemId).map((offer) => ({ ...offer, current: offer.vendor_id === current?.vendor_id })),
      stores: storePrices(book, itemId, req.access!.map((store) => store.id)),
    },
  });
}

/** GET /stores/overview — every store side by side for the "All stores" home. */
export async function storesOverview(req: Request, res: Response) {
  const timeZone = validTimeZone(req.query.tz);
  const ids = req.access!.map((store) => store.id);
  const monthStart = `${monthKey(new Date(), timeZone)}-01`;
  const [book, credits, stores, invoices, deliveries] = await Promise.all([
    loadPriceBook(req.accountId!),
    loadCredits(ids),
    accountStores(req.accountId!),
    readAll<{ id: string; store_id: string; total: number; invoice_date: string }>((a, b) =>
      supabase
        .from("invoices")
        .select("id, store_id, total, invoice_date")
        .in("store_id", ids)
        .eq("status", "confirmed")
        .order("id")
        .range(a, b)
    ),
    readAll<{ invoice_id: string }>((a, b) => supabase.from("deliveries").select("invoice_id").in("store_id", ids).order("id").range(a, b)),
  ]);
  const checked = new Set(deliveries.map((d) => d.invoice_id));
  const rises = priceAlerts(book, ids).filter((alert) => alert.new_price > alert.previous_price);
  const addresses = new Map(stores.map((store) => [store.id, store.address]));

  res.json({
    data: req.access!.map((store) => {
      const own = invoices.filter((invoice) => invoice.store_id === store.id);
      const open = credits.filter((c) => c.store_id === store.id && (c.status === "open" || c.status === "requested"));
      return {
        id: store.id,
        name: store.name,
        address: addresses.get(store.id) ?? null,
        spent_this_month: money(own.filter((i) => i.invoice_date >= monthStart).reduce((sum, i) => sum + Number(i.total), 0)),
        to_check: own.filter((i) => !checked.has(i.id)).length,
        price_increases: rises.filter((alert) => alert.store_id === store.id).length,
        owed: money(open.reduce((sum, credit) => sum + creditAmount(credit), 0)),
      };
    }),
  });
}
