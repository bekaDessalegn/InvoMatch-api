/**
 * How many retail units are inside the price printed on a line.
 * "4/6/12 OZ" is 4 six-packs (24). "15/16 OZ" is 15 bottles. "case of 12" is 12.
 * Returns null when the name does not say, so we ask instead of guessing.
 *
 * Snack and candy names often carry the price printed on the bag: "5.69 CT
 * XXTR HOT", "2.79 CT XFH", "WATERMELON RINGS 2/$2". Those are shelf prices,
 * never pack counts, so they are cut out before reading.
 */
export function inferPackQuantity(name: string): number | null {
  const text = withoutPrintedPrices(name.toLowerCase());

  const caseOf = text.match(/case of\s+(\d+)/);
  if (caseOf?.[1]) return positive(caseOf[1]);

  const triple = text.match(/(?<![\d.])(\d+)\s*\/\s*(\d+)\s*\/\s*\d+(?:\.\d+)?\s*oz/);
  if (triple?.[1] && triple[2]) return positive(Number(triple[1]) * Number(triple[2]));

  const pair = text.match(/(?<![\d.])(\d+)\s*\/\s*\d+(?:\.\d+)?\s*oz/);
  if (pair?.[1]) return positive(pair[1]);

  const labeled = text.match(/(?<![\d.])(\d+)\s*(?:pk|pack|ct)\b/);
  if (labeled?.[1]) return positive(labeled[1]);

  return null;
}

/** Removes "2/$2", "3 for $5", "$1.29", "@1.29" and bare prices like "5.69". */
export function withoutPrintedPrices(text: string): string {
  return text
    .replace(/\b\d+\s*(?:\/|for)\s*\$\s*\d+(?:\.\d{1,2})?/gi, " ")
    .replace(/[$@]\s*\d+(?:\.\d{1,2})?/g, " ")
    .replace(/(?<![\d/])\d+\.\d{2}(?![\d/]*\s*(?:oz|l|ml|lb|gal|z)\b)/gi, " ");
}

/** Promotional shelf prices printed in a name: "2/$2" is two for $2. */
export function printedPromos(name: string): { count: number; price: number }[] {
  return [...name.matchAll(/\b(\d+)\s*(?:\/|for)\s*\$\s*(\d+(?:\.\d{1,2})?)/gi)].map((m) => ({
    count: Number(m[1]),
    price: Number(m[2]),
  }));
}

/**
 * A pack size read off an invoice line, unless it is clearly a misreading:
 * the count from a printed promo ("2/$2" read as 2 per pack), digits from a
 * printed price ("5.69" read as 69), or the number of packages ordered read
 * as the pack size (20 ordered at $1.19 becomes 20 per pack at $0.06).
 */
export function trustedPack(pack: number | null | undefined, name: string, quantity?: number | null): number | null {
  const n = pack == null ? null : Number(pack);
  if (n == null || !(n > 0)) return null;
  if (n === 1) return 1;
  const fromName = inferPackQuantity(name);
  if (fromName === n) return n;
  if (printedPromos(name).some((promo) => promo.count === n)) return null;
  const prices = [...name.matchAll(/(?<![\d/])(\d+)\.(\d{2})(?![\d/]*\s*(?:oz|l|ml|lb|gal|z)\b)/gi)];
  if (prices.some((m) => Number(m[1]) === n || Number(m[2]) === n)) return null;
  if (quantity != null && Number(quantity) === n && fromName == null) return null;
  return n;
}

function positive(value: number | string): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}
