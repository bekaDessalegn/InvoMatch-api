import { Router } from "express";

import { storesOverview } from "../controllers/savings.controller";
import {
  addStore,
  archiveStore,
  createStore,
  listStores,
  restoreStore,
  updateStore,
  updateStoreMargin,
} from "../controllers/stores.controller";
import { asyncHandler } from "../middleware/asyncHandler";
import { authenticate, requireManager, requireOwner, requireStore } from "../middleware/auth";

export const storesRouter = Router();

storesRouter.use(asyncHandler(authenticate));

// Deliberately does NOT use requireStore — this is how a user without a
// store yet creates their first one.
storesRouter.post("/", asyncHandler(createStore));

storesRouter.use(asyncHandler(requireStore), asyncHandler(requireManager));
storesRouter.get("/", asyncHandler(listStores));
storesRouter.get("/overview", asyncHandler(storesOverview));
storesRouter.post("/add", asyncHandler(addStore));
storesRouter.patch("/margin", asyncHandler(updateStoreMargin));
storesRouter.patch("/:id", asyncHandler(updateStore));
storesRouter.post("/:id/archive", asyncHandler(requireOwner), asyncHandler(archiveStore));
storesRouter.post("/:id/restore", asyncHandler(requireOwner), asyncHandler(restoreStore));
