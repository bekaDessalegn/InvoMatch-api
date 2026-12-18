import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { inTrial } from "../services/billing";
import { notify, settingsOf } from "../services/notifications";
import { pushReady } from "../services/push";
import { readAll } from "../utils/page";

/** Screens an announcement can open in the app. */
const SCREENS = ["prices", "cheaper", "credits", "savings", "margins", "stores", "team", "plan", "scan"] as const;

const audienceSchema = z.object({
  role: z.enum(["everyone", "owners", "managers", "workers"]),
  plan: z.enum(["any", "paying", "trial", "none"]).default("any"),
  /** An account: everyone in that owner's stores. */
  account_id: z.string().uuid().nullable().default(null),
});
type Audience = z.infer<typeof audienceSchema>;

async function peopleIn(audience: Audience): Promise<string[]> {
  type Account = { id: string; account_id: string; subscription_status: string; subscription_plan: string | null; trial_ends_at: string | null };
  const [members, stores] = await Promise.all([
    readAll<{ user_id: string; role: string; store_id: string }>((from, to) =>
      supabase.from("store_members").select("user_id, role, store_id").order("id").range(from, to)
    ),
    readAll<Account>((from, to) =>
      supabase.from("stores").select("id, account_id, subscription_status, subscription_plan, trial_ends_at").order("id").range(from, to)
    ),
  ]);
  const accountOf = new Map(stores.map((store) => [store.id, store.account_id]));
  const accounts = new Map(stores.filter((store) => store.id === store.account_id).map((store) => [store.id, store]));
  const roles = { everyone: ["owner", "admin", "worker"], owners: ["owner"], managers: ["owner", "admin"], workers: ["worker"] }[audience.role];

  const people = members.filter((member) => {
    if (!roles.includes(member.role)) return false;
    const account = accounts.get(accountOf.get(member.store_id) ?? "");
    if (!account || (audience.account_id && account.id !== audience.account_id)) return false;
    const paying = account.subscription_status === "active" && !!account.subscription_plan;
    if (audience.plan === "paying") return paying;
    if (audience.plan === "trial") return !paying && inTrial(account);
    if (audience.plan === "none") return !paying && !inTrial(account);
    return true;
  });
  return [...new Set(people.map((member) => member.user_id))];
}

/** POST /admin/announcements/preview — how many people would get it. */
export async function previewAnnouncement(req: Request, res: Response) {
  const parsed = audienceSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Choose who gets it", parsed.error.flatten());
  const people = await peopleIn(parsed.data);
  const [settings, devices] = await Promise.all([
    settingsOf(people),
    readAll<{ user_id: string }>((from, to) => supabase.from("push_devices").select("user_id").order("token").range(from, to)),
  ]);
  const withPhone = new Set(devices.map((device) => device.user_id));
  res.json({
    data: {
      recipients: people.length,
      phones: people.filter((id) => withPhone.has(id) && !settings.get(id)?.off.includes("news")).length,
      push_ready: pushReady(),
    },
  });
}

const announcementSchema = z.object({
  /** Made by the admin site, so a double click sends once. */
  id: z.string().uuid(),
  title: z.string().trim().min(1, "Add a title").max(65),
  body: z.string().trim().min(1, "Add a message").max(240),
  audience: audienceSchema,
  screen: z.enum(SCREENS).nullable().default(null),
});

/** POST /admin/announcements */
export async function sendAnnouncement(req: Request, res: Response) {
  const parsed = announcementSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Add a title and a message.", parsed.error.flatten());
  const { id, title, body, audience, screen } = parsed.data;
  const people = await peopleIn(audience);
  if (people.length === 0) throw new ApiError(400, "Nobody matches that audience.");

  const { error } = await supabase
    .from("announcements")
    .insert({ id, title, body, audience, screen, recipients: people.length, sent_by: req.userId! });
  if (error?.code === "23505") throw new ApiError(409, "This message was already sent.");
  if (error) throw new ApiError(500, error.message);

  const sent = await notify({
    kind: "news",
    userIds: people,
    title,
    body,
    target: screen ? { screen } : undefined,
    key: `news:${id}`,
    announcementId: id,
  });
  const { data, error: updateError } = await supabase
    .from("announcements")
    .update({ recipients: sent.inbox, pushed: sent.phones })
    .eq("id", id)
    .select("*")
    .single();
  if (updateError) throw new ApiError(500, updateError.message);
  res.status(201).json({ data: { ...data, opened: 0 } });
}

/** GET /admin/announcements — the last 50, with how many people read each. */
export async function listAnnouncements(_req: Request, res: Response) {
  const { data, error } = await supabase
    .from("announcements")
    .select("id, title, body, audience, screen, recipients, pushed, created_at")
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw new ApiError(500, error.message);
  const rows = await Promise.all(
    (data ?? []).map(async (row) => {
      const { count, error: countError } = await supabase
        .from("notifications")
        .select("id", { count: "exact", head: true })
        .eq("announcement_id", row.id)
        .not("read_at", "is", null);
      if (countError) throw new ApiError(500, countError.message);
      return { ...row, opened: count ?? 0 };
    })
  );
  res.json({ data: { announcements: rows, push_ready: pushReady() } });
}
