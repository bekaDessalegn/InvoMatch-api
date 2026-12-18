import { Router } from "express";

import { compareStores, getSavings, hideCheaper, listCheaper } from "../controllers/savings.controller";
import { asyncHandler } from "../middleware/asyncHandler";
import { authenticate, requireManager, requireStore } from "../middleware/auth";

export const savingsRouter = Router();

savingsRouter.use(asyncHandler(authenticate), asyncHandler(requireStore), asyncHandler(requireManager));
savingsRouter.get("/", asyncHandler(getSavings));
savingsRouter.get("/suppliers", asyncHandler(listCheaper));
savingsRouter.post("/suppliers/hide", asyncHandler(hideCheaper));
savingsRouter.get("/stores", asyncHandler(compareStores));
