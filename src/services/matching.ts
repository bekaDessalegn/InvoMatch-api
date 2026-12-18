import { supabase } from "../db/supabase";
import { barcodeForms } from "../utils/barcode";
import { readAll } from "../utils/page";
import { bestMatch, nameKey } from "../utils/productNames";

export interface LineToMatch {
  raw_name: string;
  barcode?: string | null;
  item_id?: string | null;
  is_new_item?: boolean;
}

export interface CatalogItem {
  id: string;
  canonical_name: string;
  category: string | null;
}

export interface LineMatch {
  /** The catalog item this line is, when we are sure. */
  item: CatalogItem | null;
  /** A likely item to ask the person about. */
  suggestion: CatalogItem | null;
}

export interface Catalog {
  items: CatalogItem[];
  byId: Map<string, CatalogItem>;
  byName: Map<string, CatalogItem>;
  byBarcode: Map<string, string>;
  /** "vendor id: name on their invoice" to item id. */
  byVendorName: Map<string, string>;
  vendorItems: { id: string; vendor_id: string; item_id: string; vendor_description: string }[];
}

export async function loadCatalog(accountId: string): Promise<Catalog> {
  const [items, vendorItems, barcodes] = await Promise.all([
    readAll<CatalogItem>((from, to) =>
      supabase.from("items").select("id, canonical_name, category").eq("store_id", accountId).order("id").range(from, to)
    ),
    readAll<Catalog["vendorItems"][number]>((from, to) =>
      supabase.from("vendor_items").select("id, vendor_id, item_id, vendor_description").eq("store_id", accountId).order("id").range(from, to)
    ),
    readAll<{ item_id: string; barcode: string }>((from, to) =>
      supabase.from("item_barcodes").select("item_id, barcode").eq("account_id", accountId).order("id").range(from, to)
    ),
  ]);
  return {
    items,
    byId: new Map(items.map((item) => [item.id, item])),
    byName: new Map(items.map((item) => [nameKey(item.canonical_name), item])),
    byBarcode: new Map(barcodes.map((row) => [row.barcode, row.item_id])),
    byVendorName: new Map(vendorItems.map((row) => [`${row.vendor_id}:${nameKey(row.vendor_description)}`, row.item_id])),
    vendorItems,
  };
}

/** Sure matches only: the person's choice, a barcode, or a name seen before. */
export function knownItem(catalog: Catalog, vendorId: string | null, line: LineToMatch): CatalogItem | null {
  if (line.item_id) {
    const chosen = catalog.byId.get(line.item_id);
    if (chosen) return chosen;
  }
  if (line.is_new_item) return null;
  for (const form of barcodeForms(line.barcode)) {
    const id = catalog.byBarcode.get(form);
    if (id) return catalog.byId.get(id) ?? null;
  }
  const alias = vendorId ? catalog.byVendorName.get(`${vendorId}:${nameKey(line.raw_name)}`) : undefined;
  if (alias) return catalog.byId.get(alias) ?? null;
  return catalog.byName.get(nameKey(line.raw_name)) ?? null;
}

export function matchLine(catalog: Catalog, vendorId: string | null, line: LineToMatch): LineMatch {
  const item = knownItem(catalog, vendorId, line);
  if (item || line.is_new_item) return { item, suggestion: null };
  return { item: null, suggestion: bestMatch(line.raw_name, catalog.items, (entry) => entry.canonical_name) };
}
