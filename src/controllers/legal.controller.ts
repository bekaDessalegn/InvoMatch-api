import type { Request, Response } from "express";
import { z } from "zod";

import { supabase } from "../db/supabase";
import { ApiError } from "../middleware/errorHandler";
import { creatorNameMap, recordTerms } from "../utils/access";

/**
 * The terms and the privacy policy. Publishing adds a row and never changes
 * an older one, so what someone agreed to can always be looked up.
 *
 * The words are plain text: "## " starts a heading, "- " a list item, and an
 * empty line a new paragraph. The app and the website read them the same way.
 */
const COLUMNS = "id, terms, privacy, terms_updated_at, privacy_updated_at, ask_again, published_by, published_at";

interface VersionRow {
  id: number;
  terms: string;
  privacy: string;
  terms_updated_at: string;
  privacy_updated_at: string;
  ask_again: boolean;
  published_by: string | null;
  published_at: string;
}

const documents = (row: VersionRow) => ({
  version: row.id,
  terms: { title: "Terms of Service", body: row.terms, updated_at: row.terms_updated_at },
  privacy: { title: "Privacy Policy", body: row.privacy, updated_at: row.privacy_updated_at },
});

async function currentVersion(): Promise<VersionRow> {
  const { data, error } = await supabase.from("legal_versions").select(COLUMNS).order("id", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!data) throw new ApiError(404, "Nothing is published yet");
  return data as VersionRow;
}

/** GET /api/legal. Open to everyone: people read it before they have an account. */
export async function getLegal(_req: Request, res: Response) {
  const row = await currentVersion();
  res.set("Cache-Control", "public, max-age=60");
  res.json({ data: documents(row) });
}

const acceptSchema = z.object({ version: z.number().int().positive() });

/** POST /api/me/terms. Someone who already has an account agrees to newer words. */
export async function acceptTerms(req: Request, res: Response) {
  const parsed = acceptSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Which version did you read?", parsed.error.flatten());
  if (!(await recordTerms(req.userId!, parsed.data.version))) {
    throw new ApiError(500, "Couldn't save your answer. Try again.");
  }
  res.status(204).send();
}

/** GET /api/admin/legal */
export async function getAdminLegal(_req: Request, res: Response) {
  const [current, { data, error }] = await Promise.all([
    currentVersion(),
    supabase
      .from("legal_versions")
      .select("id, ask_again, published_by, published_at, terms_updated_at, privacy_updated_at, legal_acceptances(count)")
      .order("id", { ascending: false })
      .limit(50),
  ]);
  if (error) throw new ApiError(500, error.message);
  const rows = (data ?? []) as unknown as (Omit<VersionRow, "terms" | "privacy"> & { legal_acceptances: { count: number }[] })[];
  const names = await creatorNameMap(rows.map((row) => row.published_by));
  res.json({
    data: {
      ...documents(current),
      history: rows.map((row) => ({
        id: row.id,
        ask_again: row.ask_again,
        published_at: row.published_at,
        published_by_name: row.published_by ? (names.get(row.published_by) ?? null) : null,
        changed: [
          ...(row.terms_updated_at === row.published_at ? ["terms"] : []),
          ...(row.privacy_updated_at === row.published_at ? ["privacy"] : []),
        ],
        agreed: row.legal_acceptances[0]?.count ?? 0,
      })),
    },
  });
}

/** GET /api/admin/legal/:id — the exact words of one version. */
export async function getAdminLegalVersion(req: Request, res: Response) {
  const id = z.coerce.number().int().positive().safeParse(req.params.id);
  if (!id.success) throw new ApiError(404, "Version not found");
  const { data, error } = await supabase.from("legal_versions").select(COLUMNS).eq("id", id.data).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!data) throw new ApiError(404, "Version not found");
  res.json({ data: documents(data as VersionRow) });
}

const text = z.string().trim().min(200, "This looks too short to publish.").max(100_000);
const publishSchema = z.object({
  /** The version the editor opened, so two people never overwrite each other. */
  base_version: z.number().int().positive(),
  terms: text,
  privacy: text,
  ask_again: z.boolean(),
});

/** POST /api/admin/legal */
export async function publishLegal(req: Request, res: Response) {
  const parsed = publishSchema.safeParse(req.body);
  if (!parsed.success) throw new ApiError(400, "Each document needs at least 200 characters.", parsed.error.flatten());
  const { base_version, terms, privacy, ask_again } = parsed.data;
  const current = await currentVersion();
  const moved = "Someone else published while you were editing. Copy your changes, reload the page and add them again.";
  if (current.id !== base_version) throw new ApiError(409, moved);
  const same = (a: string, b: string) => a.replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim();
  const newTerms = !same(terms, current.terms);
  const newPrivacy = !same(privacy, current.privacy);
  if (!newTerms && !newPrivacy && !ask_again) throw new ApiError(400, "Nothing changed.");

  const now = new Date().toISOString();
  const { error } = await supabase.from("legal_versions").insert({
    // The next number, not a sequence: a second publish at the same moment fails.
    id: current.id + 1,
    terms: terms.replace(/\r\n/g, "\n"),
    privacy: privacy.replace(/\r\n/g, "\n"),
    terms_updated_at: newTerms ? now : current.terms_updated_at,
    privacy_updated_at: newPrivacy ? now : current.privacy_updated_at,
    ask_again,
    published_by: req.userId!,
    published_at: now,
  });
  if (error?.code === "23505") throw new ApiError(409, moved);
  if (error) throw new ApiError(500, error.message);
  await getAdminLegal(req, res);
}
