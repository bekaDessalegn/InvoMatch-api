import type Anthropic from "@anthropic-ai/sdk";

import { supabase } from "../db/supabase";
import { CATEGORIES } from "../utils/categories";
import { anthropic, CLAUDE_MODEL } from "./anthropic";

const BATCH = 100;
const running = new Set<string>();

const tool: Anthropic.Tool = {
  name: "record_categories",
  description: "Records one category for every numbered product.",
  input_schema: {
    type: "object",
    properties: {
      categories: {
        type: "array",
        items: {
          type: "object",
          properties: { index: { type: "integer" }, category: { type: "string", enum: [...CATEGORIES] } },
          required: ["index", "category"],
        },
      },
    },
    required: ["categories"],
  },
};

/**
 * Sorts items that have no category yet, such as everything scanned before
 * categories existed. Every item ends up with one ("Other" if nothing
 * fits), so each is only ever sorted once. Runs in the background.
 */
export async function categorizeItems(accountId: string): Promise<void> {
  if (running.has(accountId)) return;
  running.add(accountId);
  try {
    for (let round = 0; round < 20; round += 1) {
      const { data, error } = await supabase
        .from("items")
        .select("id, canonical_name")
        .eq("store_id", accountId)
        .is("category", null)
        .order("id")
        .limit(BATCH);
      if (error) throw new Error(error.message);
      if (!data || data.length === 0) return;

      const message = await anthropic.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: 8192,
        tools: [tool],
        tool_choice: { type: "tool", name: tool.name },
        messages: [
          {
            role: "user",
            content:
              "These are product names from a convenience store's supplier invoices, often shortened. " +
              "Pick the best category for each one. Use Drinks for anything non-alcoholic to drink except milk, which is Dairy. " +
              "Use Other only when nothing fits.\n\n" +
              data.map((item, index) => `${index}. ${item.canonical_name}`).join("\n"),
          },
        ],
      });
      const used = message.content.find((block): block is Anthropic.ToolUseBlock => block.type === "tool_use");
      const picked = new Map<number, string>();
      const rows = (used?.input as { categories?: { index: number; category: string }[] } | undefined)?.categories ?? [];
      for (const row of rows) if ((CATEGORIES as readonly string[]).includes(row.category)) picked.set(row.index, row.category);

      const byCategory = new Map<string, string[]>();
      data.forEach((item, index) => {
        const category = picked.get(index) ?? "Other";
        byCategory.set(category, [...(byCategory.get(category) ?? []), item.id as string]);
      });
      for (const [category, ids] of byCategory) {
        const { error: updateError } = await supabase.from("items").update({ category }).in("id", ids).is("category", null);
        if (updateError) throw new Error(updateError.message);
      }
    }
  } catch (error) {
    console.error("Could not sort items into categories", error instanceof Error ? error.message : error);
  } finally {
    running.delete(accountId);
  }
}
