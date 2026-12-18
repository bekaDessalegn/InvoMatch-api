import { Router } from "express";

import {
  createItem,
  deleteItem,
  getItem,
  getItemPriceHistory,
  listItems,
  mergeItem,
  updateItem,
} from "../controllers/items.controller";
import { compareItem } from "../controllers/savings.controller";
import { asyncHandler } from "../middleware/asyncHandler";
import { authenticate, requireManager, requireStore } from "../middleware/auth";

export const itemsRouter = Router();

itemsRouter.use(asyncHandler(authenticate), asyncHandler(requireStore));

itemsRouter.get("/", asyncHandler(listItems));
itemsRouter.get("/:id", asyncHandler(getItem));
itemsRouter.get("/:id/price-history", asyncHandler(getItemPriceHistory));
itemsRouter.get("/:id/compare", asyncHandler(requireManager), asyncHandler(compareItem));
itemsRouter.post("/:id/merge", asyncHandler(requireManager), asyncHandler(mergeItem));
itemsRouter.post("/", asyncHandler(createItem));
itemsRouter.patch("/:id", asyncHandler(updateItem));
itemsRouter.delete("/:id", asyncHandler(deleteItem));
