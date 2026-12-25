import { Router } from "express";

import { parseInvoice } from "../controllers/aiParsing.controller";
import {
  confirmInvoice,
  createInvoice,
  deleteInvoice,
  getInvoice,
  learnBarcode,
  listInvoices,
  matchInvoiceLines,
  updateInvoice,
} from "../controllers/invoices.controller";
import { listPickups, postDamaged } from "../controllers/credits.controller";
import { asyncHandler } from "../middleware/asyncHandler";
import { authenticate, requireStore, storeOf } from "../middleware/auth";
import { uploadMultiple } from "../middleware/upload";

export const invoicesRouter = Router();

invoicesRouter.use(asyncHandler(authenticate), asyncHandler(requireStore));

invoicesRouter.use("/:id", (req, res, next) =>
  ["parse", "match"].includes(req.params.id!) ? next() : asyncHandler(storeOf("invoices", "Invoice"))(req, res, next),
);

invoicesRouter.get("/", asyncHandler(listInvoices));
invoicesRouter.get("/:id", asyncHandler(getInvoice));
invoicesRouter.post("/", asyncHandler(createInvoice));
invoicesRouter.patch("/:id", asyncHandler(updateInvoice));
invoicesRouter.delete("/:id", asyncHandler(deleteInvoice));
invoicesRouter.post("/:id/confirm", asyncHandler(confirmInvoice));
invoicesRouter.post("/:id/damaged", asyncHandler(postDamaged));
invoicesRouter.get("/:id/pickups", asyncHandler(listPickups));
invoicesRouter.post("/:id/barcodes", asyncHandler(learnBarcode));
invoicesRouter.post("/match", asyncHandler(matchInvoiceLines));

// AI-powered: accepts one or more invoice photos (or a single PDF) and
// returns structured line items.
invoicesRouter.post("/parse", uploadMultiple, asyncHandler(parseInvoice));
