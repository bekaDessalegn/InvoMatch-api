import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { accountStores } from "../services/priceBook";
import { recordTerms, termsVersionField, upsertProfile } from "../utils/access";

/** Must match the app's auth redirect and Supabase's allowed redirect URLs. */
const AUTH_REDIRECT = "invomatch://login-callback";
const INVITE_DAYS = 7;

const inviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(["admin", "worker"]),
  /** Stores they can open. Older versions of the app send none: the open store. */
  store_ids: z.array(z.string().uuid()).min(1, "Pick at least one store").optional(),
});

const accessSchema = z.object({ store_ids: z.array(z.string().uuid()) });

const acceptSchema = z.object({
  full_name: z.string().min(1, "Your name is required"),
  terms_version: termsVersionField,
});

/** Invites sent before several stores existed only name one. */
function inviteStores(invite: { store_id: string; store_ids: string[] | null }): string[] {
  return invite.store_ids && invite.store_ids.length > 0 ? invite.store_ids : [invite.store_id];
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function userIdForEmail(email: string): Promise<string | null> {
  const { data, error } = await supabase.rpc("user_id_by_email", { lookup: email });
  if (error) throw new ApiError(500, error.message);
  return (data as string | null) ?? null;
}

/**
 * Sends the invite email. New addresses get Supabase's invite message, which
 * creates their login. Addresses that already have a login get a sign-in
 * link instead, and the pending invite is waiting when they open the app.
 */
async function sendInviteEmail(email: string): Promise<void> {
  const { error } = await supabase.auth.admin.inviteUserByEmail(email, {
    redirectTo: AUTH_REDIRECT,
  });
  if (!error) return;

  const alreadyRegistered = /already|registered|exists/i.test(error.message);
  if (!alreadyRegistered) throw new ApiError(500, error.message);

  const { error: otpError } = await supabase.auth.signInWithOtp({
    email,
    options: { emailRedirectTo: AUTH_REDIRECT, shouldCreateUser: false },
  });
  if (otpError) throw new ApiError(500, otpError.message);
}

/** Stores of this account that the person asking can open themselves. */
function ownStoreIds(req: Request): string[] {
  return req.access!.map((store) => store.id);
}

/** GET /team — everyone in the stores you manage, and invites still waiting. */
export async function listTeam(req: Request, res: Response) {
  const mine = ownStoreIds(req);
  const [{ data: rows, error: membersError }, { data: pending, error: invitesError }] = await Promise.all([
    supabase.from("store_members").select("user_id, role, store_id, created_at").in("store_id", mine).order("created_at"),
    supabase
      .from("store_invites")
      .select("id, email, role, store_id, store_ids, expires_at, created_at, stores!inner(account_id)")
      .eq("stores.account_id", req.accountId!)
      .is("accepted_at", null)
      .order("created_at", { ascending: false }),
  ]);
  if (membersError) throw new ApiError(500, membersError.message);
  if (invitesError) throw new ApiError(500, invitesError.message);

  const people = new Map<string, { user_id: string; role: string; created_at: string; store_ids: string[] }>();
  for (const row of rows ?? []) {
    const person = people.get(row.user_id as string);
    if (person) person.store_ids.push(row.store_id as string);
    else people.set(row.user_id as string, { user_id: row.user_id, role: row.role, created_at: row.created_at, store_ids: [row.store_id] });
  }
  const members = [...people.values()];
  const invites = (pending ?? [])
    .map(({ stores: _stores, store_id, ...invite }) => ({ ...invite, store_ids: inviteStores({ store_id, store_ids: invite.store_ids }) }))
    .filter((invite) => invite.store_ids.some((id) => mine.includes(id)));

  const userIds = members.map((member) => member.user_id as string);
  const { data: profiles, error: profilesError } =
    userIds.length === 0
      ? { data: [], error: null }
      : await supabase.from("user_profiles").select("user_id, email, full_name").in("user_id", userIds);
  if (profilesError) throw new ApiError(500, profilesError.message);

  const profileByUser = new Map((profiles ?? []).map((profile) => [profile.user_id as string, profile]));

  res.json({
    data: {
      members: members.map((member) => {
        const profile = profileByUser.get(member.user_id as string);
        return {
          user_id: member.user_id,
          role: member.role,
          email: profile?.email ?? "",
          full_name: profile?.full_name ?? "Team member",
          created_at: member.created_at,
          store_ids: member.store_ids,
        };
      }),
      invites,
    },
  });
}

/** POST /team/invites — email a worker or another admin. */
export async function createInvite(req: Request, res: Response) {
  const parsed = inviteSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Enter a valid email and role", parsed.error.flatten());

  const email = normalizeEmail(parsed.data.email);
  const mine = ownStoreIds(req);
  const storeIds = [...new Set(parsed.data.store_ids ?? [req.storeId!])];
  if (storeIds.some((id) => !mine.includes(id))) throw new ApiError(404, "Store not found");
  if (email === req.userEmail?.toLowerCase()) {
    throw new ApiError(400, "You can't invite yourself");
  }

  const existingUserId = await userIdForEmail(email);
  if (existingUserId) {
    const { data: membership, error } = await supabase
      .from("store_members")
      .select("stores!inner(account_id)")
      .eq("user_id", existingUserId)
      .limit(1)
      .maybeSingle();
    if (error) throw new ApiError(500, error.message);
    const account = (membership?.stores as unknown as { account_id: string } | undefined)?.account_id;
    if (account === req.accountId) throw new ApiError(409, "That person is already on your team. Open them in Team to change their stores.");
    if (account) throw new ApiError(409, "That email already belongs to another store");
  }

  const expiresAt = new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const { data: pending, error: pendingError } = await supabase
    .from("store_invites")
    .select("id, stores!inner(account_id)")
    .eq("stores.account_id", req.accountId!)
    .eq("email", email)
    .is("accepted_at", null)
    .limit(1)
    .maybeSingle();
  if (pendingError) throw new ApiError(500, pendingError.message);

  if (pending) {
    const { error } = await supabase
      .from("store_invites")
      .update({ role: parsed.data.role, store_id: storeIds[0], store_ids: storeIds, invited_by: req.userId!, expires_at: expiresAt })
      .eq("id", pending.id);
    if (error) throw new ApiError(500, error.message);
  } else {
    const { error } = await supabase.from("store_invites").insert({
      store_id: storeIds[0],
      store_ids: storeIds,
      email,
      role: parsed.data.role,
      invited_by: req.userId!,
      expires_at: expiresAt,
    });
    if (error) throw new ApiError(500, error.message);
  }

  await sendInviteEmail(email);
  res.status(201).json({ data: { email, role: parsed.data.role, store_ids: storeIds, expires_at: expiresAt } });
}

async function memberRows(req: Request, userId: string) {
  const { data, error } = await supabase
    .from("store_members")
    .select("store_id, role")
    .in("store_id", ownStoreIds(req))
    .eq("user_id", userId);
  if (error) throw new ApiError(500, error.message);
  if (!data || data.length === 0) throw new ApiError(404, "That person is not on your team");
  return data as { store_id: string; role: string }[];
}

/**
 * PUT /team/members/:userId/stores — which stores someone can open. An admin
 * can only give or take away stores they can open themselves.
 */
export async function setMemberStores(req: Request, res: Response) {
  const parsed = accessSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Pick at least one store", parsed.error.flatten());
  const userId = req.params.userId as string;
  if (userId === req.userId) throw new ApiError(400, "You can't change your own stores");
  const mine = ownStoreIds(req);
  const wanted = [...new Set(parsed.data.store_ids)];
  if (wanted.some((id) => !mine.includes(id))) throw new ApiError(404, "Store not found");
  if (wanted.length === 0) throw new ApiError(400, "Pick at least one store, or remove this person from the team.");

  const current = await memberRows(req, userId);
  if (current[0]!.role === "owner") throw new ApiError(403, "The owner can open every store");
  const has = new Set(current.map((row) => row.store_id));

  const add = wanted.filter((id) => !has.has(id));
  if (add.length > 0) {
    const { error } = await supabase
      .from("store_members")
      .upsert(add.map((store_id) => ({ store_id, user_id: userId, role: current[0]!.role })), {
        onConflict: "store_id,user_id",
        ignoreDuplicates: true,
      });
    if (error) throw new ApiError(500, error.message);
  }
  const remove = [...has].filter((id) => !wanted.includes(id));
  if (remove.length > 0) {
    const { error } = await supabase.from("store_members").delete().eq("user_id", userId).in("store_id", remove);
    if (error) throw new ApiError(500, error.message);
  }
  res.json({ data: { store_ids: wanted } });
}

/** DELETE /team/members/:userId — removes access to every store you manage. Their records stay. */
export async function removeMember(req: Request, res: Response) {
  const userId = req.params.userId as string;
  if (!userId) throw new ApiError(400, "Missing team member");
  if (userId === req.userId) throw new ApiError(400, "You can't remove yourself");
  const rows = await memberRows(req, userId);
  if (rows[0]!.role === "owner") throw new ApiError(403, "The store owner can't be removed");

  // The owner also clears access to stores that are archived right now.
  const storeIds =
    req.storeRole === "owner" ? (await accountStores(req.accountId!)).map((store) => store.id) : ownStoreIds(req);
  const { error } = await supabase.from("store_members").delete().in("store_id", storeIds).eq("user_id", userId);
  if (error) throw new ApiError(500, error.message);
  res.status(204).send();
}

/** DELETE /team/invites/:id */
export async function cancelInvite(req: Request, res: Response) {
  const { data, error } = await supabase
    .from("store_invites")
    .select("id, store_id, store_ids")
    .eq("id", req.params.id)
    .is("accepted_at", null)
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!data || !inviteStores(data as { store_id: string; store_ids: string[] }).every((id) => ownStoreIds(req).includes(id))) {
    throw new ApiError(404, "Invite not found");
  }
  const { error: deleteError } = await supabase.from("store_invites").delete().eq("id", data.id);
  if (deleteError) throw new ApiError(500, deleteError.message);
  res.status(204).send();
}

async function openInvite(email: string) {
  const { data, error } = await supabase
    .from("store_invites")
    .select("id, email, role, store_id, store_ids, expires_at")
    .eq("email", email)
    .is("accepted_at", null)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!data) return null;
  const { data: stores, error: storesError } = await supabase
    .from("stores")
    .select("id, name, created_at")
    .in("id", inviteStores(data as { store_id: string; store_ids: string[] }))
    .is("archived_at", null)
    .order("created_at");
  if (storesError) throw new ApiError(500, storesError.message);
  return stores && stores.length > 0 ? { ...data, stores: stores as { id: string; name: string }[] } : null;
}

/** GET /invites/pending — the invite waiting for the signed-in email, if any. */
export async function pendingInvite(req: Request, res: Response) {
  const email = req.userEmail?.toLowerCase();
  if (!email) {
    res.json({ data: null });
    return;
  }

  const invite = await openInvite(email);
  if (!invite) {
    res.json({ data: null });
    return;
  }
  const names = invite.stores.map((store) => store.name);
  res.json({
    data: {
      id: invite.id,
      email: invite.email,
      role: invite.role,
      store_name: names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0],
      store_names: names,
      expires_at: invite.expires_at,
    },
  });
}

/** POST /invites/accept — joins the store from the invite sent to this email. */
export async function acceptInvite(req: Request, res: Response) {
  const parsed = acceptSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Your name is required", parsed.error.flatten());

  const email = req.userEmail?.toLowerCase();
  if (!email) throw new ApiError(400, "This account has no email address");

  const { data: existing, error: existingError } = await supabase
    .from("store_members")
    .select("id")
    .eq("user_id", req.userId!)
    .limit(1)
    .maybeSingle();
  if (existingError) throw new ApiError(500, existingError.message);
  if (existing) throw new ApiError(409, "You already belong to a store");

  const invite = await openInvite(email);
  if (!invite) throw new ApiError(404, "That invite has expired. Ask for a new one.");

  const { error: memberError } = await supabase
    .from("store_members")
    .insert(invite.stores.map((store) => ({ store_id: store.id, user_id: req.userId!, role: invite.role })));
  if (memberError) throw new ApiError(500, memberError.message);

  const { error: acceptError } = await supabase
    .from("store_invites")
    .update({ accepted_at: new Date().toISOString() })
    .eq("id", invite.id);
  if (acceptError) throw new ApiError(500, acceptError.message);

  await upsertProfile(req.userId!, email, parsed.data.full_name);
  await recordTerms(req.userId!, parsed.data.terms_version);

  const { data: store, error: storeError } = await supabase
    .from("stores")
    .select("id, name, subscription_status, subscription_plan, created_at")
    .eq("id", invite.stores[0]!.id)
    .single();
  if (storeError) throw new ApiError(500, storeError.message);

  res.json({ data: { ...store, role: invite.role } });
}
