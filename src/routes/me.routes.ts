import { Router } from "express";

import { acceptTerms } from "../controllers/legal.controller";
import { deleteAccount, getMe } from "../controllers/me.controller";
import { asyncHandler } from "../middleware/asyncHandler";
import { authenticate } from "../middleware/auth";

export const meRouter = Router();

meRouter.get("/", asyncHandler(authenticate), asyncHandler(getMe));
meRouter.post("/terms", asyncHandler(authenticate), asyncHandler(acceptTerms));
meRouter.delete("/", asyncHandler(authenticate), asyncHandler(deleteAccount));
