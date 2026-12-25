import { Router } from "express";

import {
  deleteDamage,
  getCredit,
  listCredits,
  patchDamage,
  postDamage,
  postPickup,
  receiveCredit,
  refuseCredit,
  reopenCredit,
  requestCredit,
} from "../controllers/credits.controller";
import { asyncHandler } from "../middleware/asyncHandler";
import { authenticate, requireManager, requireStore, storeOf } from "../middleware/auth";
import { uploadDamage } from "../middleware/upload";

export const creditsRouter = Router();

creditsRouter.use(asyncHandler(authenticate), asyncHandler(requireStore));
creditsRouter.get("/", asyncHandler(requireManager), asyncHandler(listCredits));


// Workers too: they find the broken packs and meet the drivers.
creditsRouter.post("/damage", uploadDamage, asyncHandler(postDamage));
creditsRouter.post("/:id/pickup", asyncHandler(storeOf("credits", "Credit")), asyncHandler(postPickup));

creditsRouter.use("/:id", asyncHandler(storeOf("credits", "Credit")), asyncHandler(requireManager));
creditsRouter.get("/:id", asyncHandler(getCredit));
creditsRouter.patch("/:id/lines/:lineId", asyncHandler(patchDamage));
creditsRouter.delete("/:id/lines/:lineId", asyncHandler(deleteDamage));
creditsRouter.post("/:id/request", asyncHandler(requestCredit));
creditsRouter.post("/:id/receive", asyncHandler(receiveCredit));
creditsRouter.post("/:id/refuse", asyncHandler(refuseCredit));
creditsRouter.post("/:id/reopen", asyncHandler(reopenCredit));
