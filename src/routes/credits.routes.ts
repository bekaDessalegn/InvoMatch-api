import { Router } from "express";

import { getCredit, listCredits, receiveCredit, refuseCredit, reopenCredit, requestCredit } from "../controllers/credits.controller";
import { asyncHandler } from "../middleware/asyncHandler";
import { authenticate, requireManager, requireStore, storeOf } from "../middleware/auth";

export const creditsRouter = Router();

creditsRouter.use(asyncHandler(authenticate), asyncHandler(requireStore));
creditsRouter.get("/", asyncHandler(requireManager), asyncHandler(listCredits));

creditsRouter.use("/:id", asyncHandler(storeOf("credits", "Credit")), asyncHandler(requireManager));
creditsRouter.get("/:id", asyncHandler(getCredit));
creditsRouter.post("/:id/request", asyncHandler(requestCredit));
creditsRouter.post("/:id/receive", asyncHandler(receiveCredit));
creditsRouter.post("/:id/refuse", asyncHandler(refuseCredit));
creditsRouter.post("/:id/reopen", asyncHandler(reopenCredit));
