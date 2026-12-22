/**
 * Supplier names are printed differently from one invoice to the next:
 * "Burke's Distributors of Candy, Tobacco and Snacks", "BURKE'S (Distributors
 * of Candy, Tobacco and Snacks)", "URM Cash & Carry #1". These helpers decide
 * when two names are the same supplier, so a scan does not start a second
 * folder and a supplier is never compared against itself.
 */
const LEGAL = new Set(["inc", "incorporated", "llc", "ltd", "co", "corp", "corporation", "company", "the"]);

/** "BURKE'S (Distributors of …) #2" becomes "burkes". */
export function vendorKey(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/['’`]/g, "")
    .replace(/&/g, " and ")
    .replace(/(?:#|\bno\.?\s*|\bstore\s+|\bbranch\s+|\blocation\s+)\s*\d+\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word && !LEGAL.has(word))
    .join(" ");
}

/**
 * Same supplier when the names match after cleaning, or when one is the start
 * of the other and that start is a real name, not one short word like "the".
 */
export function sameVendor(a: string, b: string): boolean {
  const x = vendorKey(a);
  const y = vendorKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.replace(/ /g, "").length >= 4 && long.startsWith(`${short} `);
}

/**
 * The existing supplier a scanned name belongs to: an exact clean match first,
 * then a single name-start match. Two different candidates mean we can't tell,
 * so the person picks.
 */
export function findVendor<T extends { id: string; name: string }>(name: string, vendors: T[]): T | null {
  const key = vendorKey(name);
  if (!key) return null;
  const exact = vendors.filter((v) => vendorKey(v.name) === key);
  if (exact.length > 0) return exact[0]!;
  const close = vendors.filter((v) => sameVendor(v.name, name));
  const keys = new Set(close.map((v) => vendorKey(v.name)));
  return keys.size === 1 ? close[0]! : null;
}

/** One id per real supplier: duplicate folders of the same supplier share the first id. */
export function vendorGroups(vendors: { id: string; name: string }[]): Map<string, string> {
  const groups = new Map<string, string>();
  const seen: { id: string; name: string }[] = [];
  for (const vendor of vendors) {
    const same = seen.find((v) => sameVendor(v.name, vendor.name));
    groups.set(vendor.id, same ? groups.get(same.id)! : vendor.id);
    if (!same) seen.push(vendor);
  }
  return groups;
}
