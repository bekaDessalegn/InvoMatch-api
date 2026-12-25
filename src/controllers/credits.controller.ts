import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { loadCredits, logDamage, presentCredits, removeDamage, reportDamaged } from "../services/credits";
import { removeFromStorage, uploadToStorage } from "../services/storage";
import { assertCanEdit } from "../utils/access";

function storeName(req: Request, id: string): string | null {
  return req.access?.find((store) => store.id === id)?.name ?? null;
}

/** GET /credits — what suppliers owe, and what they paid or refused. */
export async function listCredits(req: Request, res: Response) {
  res.json({ data: await presentCredits(await loadCredits(req.storeIds!), (id) => storeName(req, id)) });
}

async function one(req: Request) {
  const credit = (await loadCredits([req.storeId!])).find((row) => row.id === req.params.id);
  if (!credit) throw new ApiError(404, "Credit not found");
  return (await presentCredits([credit], (id) => storeName(req, id)))[0]!;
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
    if (credit.source === "manual" && credit.lines.some((line) => !(line.unit_price > 0))) {
      throw new ApiError(400, "Add a price to every item before you send this.");
    }
    await move(req, ["open"], { status: "requested", requested_at: new Date().toISOString() }, "This credit is already closed");
  }
  res.json({ data: await one(req) });
}

const receivedSchema = z.object({
  amount: z.number().positive("Enter the amount you received").max(1_000_000),
  /** The driver took the damaged items on the same visit. */
  picked_up: z.boolean().optional(),
});

/** POST /credits/:id/receive — counts toward the savings report. */
export async function receiveCredit(req: Request, res: Response) {
  const parsed = receivedSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Enter the amount you received", parsed.error.flatten());
  const now = new Date().toISOString();
  const credit = await one(req);
  await move(
    req,
    ["open", "requested", "refused"],
    {
      status: "received",
      amount_received: parsed.data.amount,
      closed_at: now,
      closed_by: req.userId!,
      ...(parsed.data.picked_up && !credit.picked_up_at && { picked_up_at: now, picked_up_by: req.userId! }),
    },
    "This credit was already marked as received"
  );
  res.json({ data: await one(req) });
}

/** POST /credits/:id/refuse */
export async function refuseCredit(req: Request, res: Response) {
  await move(req, ["open", "requested"], { status: "refused", closed_at: new Date().toISOString(), closed_by: req.userId! }, "This credit is already closed");
  res.json({ data: await one(req) });
}

/** POST /credits/:id/reopen — undoes "received" or "refused". */
export async function reopenCredit(req: Request, res: Response) {
  const credit = await one(req);
  await move(
    req,
    ["received", "refused"],
    {
      status: "requested",
      requested_at: credit.requested_at ?? new Date().toISOString(),
      amount_received: null,
      closed_at: null,
      closed_by: null,
      // Marked in the same tap as the credit, so it is undone with it.
      ...(credit.picked_up_at && credit.picked_up_at === credit.closed_at && { picked_up_at: null, picked_up_by: null }),
    },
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

const money = z.coerce.number().min(0).max(100_000);
const damageSchema = z.object({
  vendor_id: z.string().uuid("Choose a supplier"),
  invoice_id: z.string().uuid().optional(),
  name: z.string().trim().min(1, "Enter what was damaged").max(200),
  quantity: z.coerce.number().positive("Enter how many").max(100_000),
  /** 0 when the person does not know it. The claim can't be sent before it is filled in. */
  unit_price: money.default(0),
  note: z.string().trim().max(500).optional(),
});
const firstIssue = (error: z.ZodError) => error.issues[0]?.message ?? "Check what you entered";

/** POST /credits/damage: anyone in the store can log a damaged item with photos. */
export async function postDamage(req: Request, res: Response) {
  const parsed = damageSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, firstIssue(parsed.error), parsed.error.flatten());
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (files.length === 0) throw new ApiError(400, "Add a photo of the damage");
  if (files.some((file) => !file.mimetype.startsWith("image/"))) throw new ApiError(400, "Only photos can be added here");
  const storeId = req.storeId!;
  const { vendor_id, invoice_id, note, ...item } = parsed.data;

  const { data: vendor, error } = await supabase.from("vendors").select("id").eq("id", vendor_id).eq("store_id", req.accountId!).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!vendor) throw new ApiError(404, "Supplier not found");

  let invoiceNumber: string | null = null;
  if (invoice_id) {
    const { data: invoice, error: invoiceError } = await supabase
      .from("invoices")
      .select("invoice_number, created_by")
      .eq("id", invoice_id)
      .eq("store_id", storeId)
      .eq("vendor_id", vendor_id)
      .maybeSingle();
    if (invoiceError) throw new ApiError(500, invoiceError.message);
    if (!invoice) throw new ApiError(404, "That invoice is not from this supplier");
    assertCanEdit(req, invoice.created_by);
    invoiceNumber = invoice.invoice_number as string;
  }

  const photoPaths = await Promise.all(files.map((file) => uploadToStorage("delivery-photos", storeId, file)));
  let id: string;
  try {
    id = await logDamage(storeId, vendor_id, {
      ...item,
      note: note || null,
      invoice_id: invoice_id ?? null,
      invoice_number: invoiceNumber,
      photo_paths: photoPaths,
      created_by: req.userId!,
    });
  } catch (failure) {
    await removeFromStorage("delivery-photos", photoPaths);
    throw failure;
  }
  res.status(201).json({ data: { id } });
}

/** An item can be changed until its claim is sent to the supplier. */
async function openManual(req: Request) {
  const credit = await one(req);
  if (credit.source !== "manual" || credit.status !== "open") throw new ApiError(409, "This was already sent to the supplier");
  if (!credit.lines.some((line) => line.id === req.params.lineId)) throw new ApiError(404, "Item not found");
}

const lineSchema = damageSchema.pick({ name: true, quantity: true }).extend({ unit_price: money });

/** PATCH /credits/:id/lines/:lineId */
export async function patchDamage(req: Request, res: Response) {
  const parsed = lineSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, firstIssue(parsed.error), parsed.error.flatten());
  await openManual(req);
  const { error } = await supabase.from("credit_lines").update(parsed.data).eq("id", req.params.lineId).eq("credit_id", req.params.id);
  if (error) throw new ApiError(500, error.message);
  res.json({ data: await one(req) });
}

/** DELETE /credits/:id/lines/:lineId. The claim goes with its last item. */
export async function deleteDamage(req: Request, res: Response) {
  await openManual(req);
  await removeDamage(req.params.id as string, req.params.lineId as string);
  res.status(204).send();
}

const pickupSchema = z.object({ picked_up: z.boolean().default(true) });

/** POST /credits/:id/pickup: whoever is there when the driver takes the items. The credit can come later. */
export async function postPickup(req: Request, res: Response) {
  const parsed = pickupSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw new ApiError(400, "Say if the items were picked up");
  const taken = parsed.data.picked_up;
  await move(
    req,
    ["requested"],
    { picked_up_at: taken ? new Date().toISOString() : null, picked_up_by: taken ? req.userId! : null },
    "This credit is not waiting for a pickup"
  );
  res.status(204).send();
}

/**
 * GET /invoices/:id/pickups: damaged items the driver of this supplier still
 * has to take, shown while the delivery is checked. No prices, since workers
 * see it too.
 */
export async function listPickups(req: Request, res: Response) {
  const { data: invoice, error } = await supabase.from("invoices").select("vendor_id").eq("id", req.params.id).eq("store_id", req.storeId!).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!invoice) throw new ApiError(404, "Invoice not found");
  const { data, error: creditError } = await supabase
    .from("credits")
    .select("id, credit_lines(name, quantity)")
    .eq("store_id", req.storeId!)
    .eq("vendor_id", invoice.vendor_id)
    .eq("source", "manual")
    .eq("status", "requested")
    .is("picked_up_at", null)
    .order("requested_at");
  if (creditError) throw new ApiError(500, creditError.message);
  res.json({
    data: (data ?? []).map((row) => ({
      id: row.id,
      items: row.credit_lines.map((line) => ({ name: line.name, quantity: Number(line.quantity) })),
    })),
  });
}
