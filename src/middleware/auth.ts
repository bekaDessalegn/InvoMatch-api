import type { NextFunction, Request, Response } from "express";

import { supabase } from "../db/supabase";
import { ApiError } from "./errorHandler";

/**
 * Verifies the `Authorization: Bearer <token>` header by asking Supabase
 * Auth to validate it, and attaches the authenticated user's id/email to
 * the request. Every route that touches store-scoped data must run this
 * first.
 *
 * Deliberately does NOT verify the JWT signature locally — Supabase
 * projects can sign tokens with either a legacy shared HS256 secret or the
 * newer per-project asymmetric JWT Signing Keys (which rotate over time),
 * and there's no single static secret that's guaranteed to keep working.
 * Delegating to `supabase.auth.getUser()` handles whichever signing
 * method/key is currently active without us having to track it.
 */
export async function authenticate(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    throw new ApiError(401, "Missing or malformed Authorization header");
  }

  const token = header.slice("Bearer ".length).trim();

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) throw new ApiError(401, "Invalid or expired session");

  req.userId = data.user.id;
  req.userEmail = data.user.email;
  next();
}

/** Loads the open stores a person can use, oldest first. Archived ones are left out. */
export async function loadAccess(userId: string): Promise<{ accountId: string | null; access: Express.StoreAccess[] }> {
  const { data, error } = await supabase
    .from("store_members")
    .select("role, stores!inner(id, name, account_id, archived_at, created_at)")
    .eq("user_id", userId);
  if (error) throw new ApiError(500, error.message);

  type Row = {
    role: Express.StoreAccess["role"];
    stores: { id: string; name: string; account_id: string; archived_at: string | null; created_at: string };
  };
  const rows = (data ?? []) as unknown as Row[];
  return {
    accountId: rows[0]?.stores.account_id ?? null,
    access: rows
      .filter((row) => !row.stores.archived_at)
      .sort((a, b) => a.stores.created_at.localeCompare(b.stores.created_at))
      .map((row) => ({ id: row.stores.id, name: row.stores.name, role: row.role })),
  };
}

/**
 * Works out which store the request is about. Must run after `authenticate`.
 *
 * The app sends `X-Store-Id` with a store id, or "all" to read every store
 * at once. Older versions of the app send nothing and get the first store.
 * People who have not created or joined a store yet get a 403.
 */
export async function requireStore(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (!req.userId) throw new ApiError(401, "Authentication required");

  const { accountId, access } = await loadAccess(req.userId);
  if (!accountId) throw new ApiError(403, "You don't belong to a store yet. Create one via POST /api/stores.");
  if (access.length === 0) {
    throw new ApiError(403, "The stores you could open have been closed. Ask the owner for access.", undefined, "store_access");
  }

  const asked = req.headers["x-store-id"];
  const wanted = typeof asked === "string" ? asked.trim() : "";
  const store = wanted && wanted !== "all" ? access.find((entry) => entry.id === wanted) : access[0];
  if (!store) throw new ApiError(403, "You don't have access to that store.", undefined, "store_access");

  req.accountId = accountId;
  req.access = access;
  req.storeId = store.id;
  req.storeRole = store.role;
  req.storeIds = wanted === "all" ? access.map((entry) => entry.id) : [store.id];
  next();
}

/** Points the request at one store the person can open. */
export function useStore(req: Request, storeId: string, notFound: string): void {
  const store = req.access?.find((entry) => entry.id === storeId);
  if (!store) throw new ApiError(404, notFound);
  req.storeId = store.id;
  req.storeRole = store.role;
  req.storeIds = [store.id];
}

/**
 * For routes about one record: the record decides the store, whichever store
 * the app has open. A link from a notification then opens the right one.
 */
export function storeOf(table: "invoices" | "deliveries" | "credits", label: string) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const id = req.params.id as string;
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, `${label} not found`);
    const { data, error } = await supabase.from(table).select("store_id").eq("id", id).maybeSingle();
    if (error) throw new ApiError(500, error.message);
    if (!data) throw new ApiError(404, `${label} not found`);
    useStore(req, data.store_id as string, `${label} not found`);
    next();
  };
}

/** Owners and admins manage the team and see every record. Workers do not. */
export async function requireManager(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (req.storeRole !== "owner" && req.storeRole !== "admin") {
    throw new ApiError(403, "Only an owner or admin can do that");
  }
  next();
}

/** The plan, and closing or reopening a store, belong to the owner. */
export async function requireOwner(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (req.storeRole !== "owner") throw new ApiError(403, "Only the owner can do that");
  next();
}
