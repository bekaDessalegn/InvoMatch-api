import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { loadCredits, presentCredit, reportDamaged } from "../services/credits";
import { assertCanEdit } from "../utils/access";

function storeName(req: Request, id: string): string | null {
  return req.access?.find((store) => store.id === id)?.name ?? null;
}

/** GET /credits — what suppliers owe, and what they paid or refused. */
export async function listCredits(req: Request, res: Response) {
  const credits = await loadCredits(req.storeIds!);
  res.json({ data: credits.map((credit) => presentCredit(credit, storeName(req, credit.store_id))) });
}

async function one(req: Request) {
  const credit = (await loadCredits([req.storeId!])).find((row) => row.id === req.params.id);
  if (!credit) throw new ApiError(404, "Credit not found");
  return presentCredit(credit, storeName(req, credit.store_id));
}

export async function getCredit(req: Request, res: Response) {
  res.json({ data: await one(req) });
}

async function move(req: Request, from: string[], patch: Record<string, unknown>, refusal: string) {
  const { data, error } = await supabase
    .from("credits")
    .update(patch)
    .eq("id", req.params.id)
    .eq("store_id", req.storeId!)
    .in("status", from)
    .select("id");
  if (error) throw new ApiError(500, error.message);
  if (!data || data.length === 0) throw new ApiError(409, refusal);
}

/** POST /credits/:id/request — the owner opened the email to the supplier. */
export async function requestCredit(req: Request, res: Response) {
  const credit = await one(req);
  // A reminder keeps the first date: that is how long the supplier has had.
  if (credit.status !== "requested") {
    await move(req, ["open"], { status: "requested", requested_at: new Date().toISOString() }, "This credit is already closed");
  }
  res.json({ data: await one(req) });
}

const receivedSchema = z.object({ amount: z.number().positive("Enter the amount you received").max(1_000_000) });

/** POST /credits/:id/receive — counts toward the savings report. */
export async function receiveCredit(req: Request, res: Response) {
  const parsed = receivedSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Enter the amount you received", parsed.error.flatten());
  await move(
    req,
    ["open", "requested", "refused"],
    { status: "received", amount_received: parsed.data.amount, closed_at: new Date().toISOString() },
    "This credit was already marked as received"
  );
  res.json({ data: await one(req) });
}

/** POST /credits/:id/refuse */
export async function refuseCredit(req: Request, res: Response) {
  await move(req, ["open", "requested"], { status: "refused", closed_at: new Date().toISOString() }, "This credit is already closed");
  res.json({ data: await one(req) });
}

/** POST /credits/:id/reopen — undoes "received" or "refused". */
export async function reopenCredit(req: Request, res: Response) {
  const credit = await one(req);
  await move(
    req,
    ["received", "refused"],
    { status: "requested", requested_at: credit.requested_at ?? new Date().toISOString(), amount_received: null, closed_at: null },
    "This credit is still open"
  );
  res.json({ data: await one(req) });
}

const damagedSchema = z.object({
  lines: z.array(z.object({ invoice_line_item_id: z.string().uuid(), quantity: z.number().min(0) })).min(1),
});

/** POST /invoices/:id/damaged — anyone who can check the delivery can report it. */
export async function postDamaged(req: Request, res: Response) {
  const parsed = damagedSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Choose what was damaged", parsed.error.flatten());
  const { data: invoice, error } = await supabase
    .from("invoices")
    .select("created_by, status")
    .eq("id", req.params.id)
    .eq("store_id", req.storeId!)
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!invoice) throw new ApiError(404, "Invoice not found");
  assertCanEdit(req, invoice.created_by);
  await reportDamaged(req.params.id as string, parsed.data.lines);
  res.status(204).send();
}
