import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { KINDS, settingsOf } from "../services/notifications";
import { runSchedule } from "../services/schedule";
import { validTimeZone } from "./savings.controller";

/** GET /notifications — the newest 100, and how many are unread. */
export async function listNotifications(req: Request, res: Response) {
  const [{ data, error }, unread] = await Promise.all([
    supabase
      .from("notifications")
      .select("id, store_id, kind, title, body, target, read_at, created_at")
      .eq("user_id", req.userId!)
      .order("created_at", { ascending: false })
      .limit(100),
    supabase.from("notifications").select("id", { count: "exact", head: true }).eq("user_id", req.userId!).is("read_at", null),
  ]);
  if (error) throw new ApiError(500, error.message);
  if (unread.error) throw new ApiError(500, unread.error.message);
  res.json({ data: { notifications: data ?? [], unread: unread.count ?? 0 } });
}

const readSchema = z.object({ id: z.string().uuid().optional() });

/** POST /notifications/read — one, or all of them without an id. */
export async function readNotifications(req: Request, res: Response) {
  const parsed = readSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw new ApiError(400, "Unknown notification");
  let query = supabase.from("notifications").update({ read_at: new Date().toISOString() }).eq("user_id", req.userId!).is("read_at", null);
  if (parsed.data.id) query = query.eq("id", parsed.data.id);
  const { error } = await query;
  if (error) throw new ApiError(500, error.message);
  res.status(204).send();
}

export async function getNotificationSettings(req: Request, res: Response) {
  const settings = (await settingsOf([req.userId!])).get(req.userId!);
  res.json({ data: { off: settings?.off ?? [] } });
}

const settingsSchema = z.object({ off: z.array(z.enum(KINDS)) });

/** PUT /notifications/settings — the kinds this person does not want. */
export async function putNotificationSettings(req: Request, res: Response) {
  const parsed = settingsSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Unknown notification type", parsed.error.flatten());
  const off = [...new Set(parsed.data.off)];
  const { error } = await supabase
    .from("notification_settings")
    .upsert({ user_id: req.userId!, off, updated_at: new Date().toISOString() });
  if (error) throw new ApiError(500, error.message);
  res.json({ data: { off } });
}

const deviceSchema = z.object({
  token: z.string().min(10).max(4096),
  platform: z.enum(["ios", "android"]),
  timezone: z.string().optional(),
});

/** PUT /notifications/device — this phone, for this login. A shared phone follows whoever signed in last. */
export async function putDevice(req: Request, res: Response) {
  const parsed = deviceSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Invalid device", parsed.error.flatten());
  const now = new Date().toISOString();
  const { error } = await supabase
    .from("push_devices")
    .upsert({ token: parsed.data.token, platform: parsed.data.platform, user_id: req.userId!, updated_at: now });
  if (error) throw new ApiError(500, error.message);
  if (parsed.data.timezone) {
    const { error: zoneError } = await supabase
      .from("notification_settings")
      .upsert({ user_id: req.userId!, timezone: validTimeZone(parsed.data.timezone), updated_at: now });
    if (zoneError) throw new ApiError(500, zoneError.message);
  }
  res.status(204).send();
}

/** DELETE /notifications/device — before signing out. */
export async function deleteDevice(req: Request, res: Response) {
  const token = typeof req.body?.token === "string" ? req.body.token : "";
  if (!token) throw new ApiError(400, "Invalid device");
  const { error } = await supabase.from("push_devices").delete().eq("token", token).eq("user_id", req.userId!);
  if (error) throw new ApiError(500, error.message);
  res.status(204).send();
}

/**
 * POST /jobs/notifications — called every hour by the database. Open to
 * anyone on purpose: it takes no input, says nothing back, runs at most once
 * every ten minutes, and never tells the same thing twice.
 */
export function runNotificationJobs(_req: Request, res: Response) {
  res.status(202).json({ data: { ok: true } });
  void runSchedule();
}
