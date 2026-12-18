import { Router } from "express";

import {
  deleteDevice,
  getNotificationSettings,
  listNotifications,
  putDevice,
  putNotificationSettings,
  readNotifications,
} from "../controllers/notifications.controller";
import { asyncHandler } from "../middleware/asyncHandler";
import { authenticate } from "../middleware/auth";

export const notificationsRouter = Router();

notificationsRouter.use(asyncHandler(authenticate));
notificationsRouter.get("/", asyncHandler(listNotifications));
notificationsRouter.post("/read", asyncHandler(readNotifications));
notificationsRouter.get("/settings", asyncHandler(getNotificationSettings));
notificationsRouter.put("/settings", asyncHandler(putNotificationSettings));
notificationsRouter.put("/device", asyncHandler(putDevice));
notificationsRouter.delete("/device", asyncHandler(deleteDevice));
