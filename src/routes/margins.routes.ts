import { Router } from "express";

import { getMargins, postCategory, putMargin } from "../controllers/margins.controller";
import { asyncHandler } from "../middleware/asyncHandler";
import { authenticate, requireManager, requireStore } from "../middleware/auth";

export const marginsRouter = Router();

marginsRouter.use(asyncHandler(authenticate), asyncHandler(requireStore));

// Workers pick a category on the review screen, so they can read the list.
marginsRouter.get("/", asyncHandler(getMargins));
marginsRouter.put("/", asyncHandler(requireManager), asyncHandler(putMargin));
marginsRouter.post("/categories", asyncHandler(requireManager), asyncHandler(postCategory));
