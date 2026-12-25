import { Router } from "express";

import {
  getAdminOverview,
  getAdminSettings,
  getAdminStore,
  listAdminStores,
  listAdminUsers,
  patchAdminSettings,
  patchAdminStoreRegisters,
  patchAdminStoreSubscription,
  postAdminEndTrial,
  postAdminScanAdjustment,
} from "../controllers/admin.controller";
import {
  getAdminActivity,
  getAdminAnalytics,
  listAdminDeliveries,
  listAdminInvoices,
} from "../controllers/adminInsights.controller";
import { listAnnouncements, previewAnnouncement, sendAnnouncement } from "../controllers/announcements.controller";
import { getAdminLegal, getAdminLegalVersion, publishLegal } from "../controllers/legal.controller";
import { asyncHandler } from "../middleware/asyncHandler";
import { authenticate } from "../middleware/auth";
import { requirePlatformAdmin } from "../middleware/platformAdmin";

export const adminRouter = Router();

adminRouter.use(asyncHandler(authenticate), asyncHandler(requirePlatformAdmin));
adminRouter.get("/overview", asyncHandler(getAdminOverview));
adminRouter.get("/settings", asyncHandler(getAdminSettings));
adminRouter.patch("/settings", asyncHandler(patchAdminSettings));
adminRouter.get("/users", asyncHandler(listAdminUsers));
adminRouter.get("/stores", asyncHandler(listAdminStores));
adminRouter.get("/stores/:id", asyncHandler(getAdminStore));
adminRouter.patch("/stores/:id/subscription", asyncHandler(patchAdminStoreSubscription));
adminRouter.patch("/stores/:id/registers", asyncHandler(patchAdminStoreRegisters));
adminRouter.post("/stores/:id/end-trial", asyncHandler(postAdminEndTrial));
adminRouter.get("/invoices", asyncHandler(listAdminInvoices));
adminRouter.get("/deliveries", asyncHandler(listAdminDeliveries));
adminRouter.get("/activity", asyncHandler(getAdminActivity));
adminRouter.get("/analytics", asyncHandler(getAdminAnalytics));
adminRouter.post("/stores/:id/scans", asyncHandler(postAdminScanAdjustment));
adminRouter.get("/legal", asyncHandler(getAdminLegal));
adminRouter.get("/legal/:id", asyncHandler(getAdminLegalVersion));
adminRouter.post("/legal", asyncHandler(publishLegal));
adminRouter.get("/announcements", asyncHandler(listAnnouncements));
adminRouter.post("/announcements/preview", asyncHandler(previewAnnouncement));
adminRouter.post("/announcements", asyncHandler(sendAnnouncement));
