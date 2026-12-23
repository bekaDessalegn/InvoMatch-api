/** What a supplier's shorthand says is in one case: 4/6/12 OZ is 4 packs of 6. */
export interface PackShape {
  /** Packs, or loose singles, in the price: what the store puts on the shelf. */
  sell: number;
  /** Cans or bottles in each of those. */
  inner: number;
}

const CONTAINER = "(?:king ?can|slim ?can|cans?|cn|slim|btls?|bt|gl|nr|lnnr|al|alum|suit|reseal|tet|pet)";
const INNER_PACKS = new Set([2, 3, 4, 5, 6, 8, 9, 10, 12, 15, 18, 20, 24]);

/**
 * Reads how a case is packed, so the cost is for what the store sells and not
 * for one can. Suppliers write it differently:
 *   4/6/12 OZ CAN, 4/6-12 LNNR   4 six-packs
 *   2/12/12 OZ CN                2 twelve-packs
 *   12OZ CN 12/2 (size first)    2 twelve-packs
 *   12PK X 2                     2 twelve-packs
 *   18/16 OZ CAN, 30-12OZ CAN    one 18-pack, one 30-pack
 * Loose cans such as 24/16 OZ or 15/25 OZ are not packs, so they return null.
 */
export function packShape(name: string): PackShape | null {
  const text = name.toLowerCase();

  const times = text.match(/(\d{1,2})\s*-?\s*pk\s*x\s*(\d{1,2})(?!\d)/);
  if (times) return shape(times[2], times[1]);

  const sizeFirst = text.match(new RegExp(`(?:^|[^\\d./-])\\d+(?:\\.\\d+)?\\s*(?:oz|ml|ltr|l)\\s+(?:cn|can|pl|gl|nr|al|btl?|slk)\\s+(\\d{1,2})/(\\d{1,2})(?![\\d./-])`));
  if (sizeFirst) {
    const [, a, b] = sizeFirst.map(Number) as [number, number, number];
    // 1/12 is twelve loose bottles. 12/2 is two twelve-packs.
    if (a === 1) return null;
    if (a > b) return shape(b, a);
  }

  const nested = text.match(new RegExp(`(?:^|[^\\d./-])(\\d{1,2})\\s*/\\s*(\\d{1,2})(?:\\s*/\\s*\\d+(?:\\.\\d+)?\\s*(?:oz|ml|l|z|${CONTAINER})(?![a-z])|\\s*-\\s*\\d)`));
  if (nested && INNER_PACKS.has(Number(nested[2]))) return shape(nested[1], nested[2]);

  const boxes = text.match(/(?:^|[^\d./-])(\d{1,3})\s*\/\s*(\d{1,3})\s*-?\s*(?:pk|pack|ct|count)(?![a-z])/);
  if (boxes) return shape(boxes[1], boxes[2]);

  // The can size is sometimes cut off: "HAZY IPA 4/6 CAN", "VARIETY 2/12".
  const cut = text.match(/(?:^|[^\d./-])([2-6])\/(4|6|8|9|12|15)(?:\s*(?:can|cn|btl))?\s*$/);
  if (cut) {
    const cans = Number(cut[1]) * Number(cut[2]);
    if (cans >= 12 && cans <= 36) return shape(cut[1], cut[2]);
  }

  const single = text.match(new RegExp(`(?:^|[^\\d./-])(15|18|24|30|36)\\s*([/-])\\s*(\\d+(?:\\.\\d+)?)\\s*(?:oz)?\\s*(${CONTAINER}(?![a-z])|$)`));
  if (single) {
    const count = Number(single[1]);
    const size = Number(single[3]);
    const contained = !!single[4] || single[2] === "-";
    // Tall cans come loose. A 24-pack of regular cans is sold as one pack.
    if (contained && size >= 10 && size <= (count === 24 ? 12.5 : 16.9)) return { sell: 1, inner: count };
  }
  return null;
}

function shape(sell: unknown, inner: unknown): PackShape | null {
  const s = Number(sell);
  const i = Number(inner);
  return s > 0 && i > 0 ? { sell: s, inner: i } : null;
}

/**
 * The pack size to save for a line. Cans are turned into the packs the store
 * sells: 24 cans printed as 4/6/12 OZ become 4. Anything else that was read,
 * or that a person typed, is kept.
 */
export function sellPack(read: number | null, name: string): number | null {
  const packed = packShape(name);
  if (packed && (read === null || read === packed.sell * packed.inner || read === packed.inner)) return packed.sell;
  return read ?? inferPackQuantity(name);
}

/**
 * How many things the store sells are inside the price printed on a line.
 * "4/6/12 OZ" is 4 six-packs. "15/25 OZ" is 15 cans. "case of 12" is 12.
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

  const packed = packShape(name);
  if (packed) return packed.sell;

  const pair = text.match(/(?<![\d.])(\d+)\s*\/\s*\d+(?:\.\d+)?\s*oz/);
  if (pair?.[1]) return positive(pair[1]);

  const metric = text.match(/(?<![\d./])(\d+)\s*\/\s*\d+(?:\.\d+)?\s*(?:ml|l)(?![a-z])/);
  if (metric?.[1] && Number(metric[1]) > 1) return positive(metric[1]);

  const loose = text.match(new RegExp(`(?<![\\d./-])(12|15|24)-(\\d+(?:\\.\\d+)?)\\s*(?:oz)?\\s*(?:${CONTAINER}(?![a-z])|$)`));
  if (loose?.[1] && Number(loose[2]) >= 10) return positive(loose[1]);

  const labeled = text.match(/(?<![\d./])(\d+)\s*(?:pk|pack|ct)\b/);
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

/**
 * True when the pack size was taken from a printed price or weight: 5 from
 * "5.29", 15 from "15.0". The number has to stand on its own to be a count.
 */
export function packFromPrice(read: number | null, source: unknown): boolean {
  if (read === null || typeof source !== "string") return false;
  const decimals = [...source.matchAll(/(\d+)\.(\d+)/g)];
  if (!decimals.some((m) => Number(m[1]) === read || Number(m[2]) === read)) return false;
  const rest = source.replace(/\d+\.\d+/g, " ");
  return ![...rest.matchAll(/\d+/g)].some((m) => Number(m[0]) === read) && packShape(source) === null;
}

function positive(value: number | string): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}
