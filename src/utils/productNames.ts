/**
 * Guesses whether two suppliers mean the same product. Invoices shorten
 * names ("PAPER TWL WHT 6RL" for "Paper Towels 6 roll"), so a word also
 * counts when its letters appear in order inside the longer word.
 *
 * The result is only ever used to ask a person, never to join items alone.
 */
const NOISE = new Set(["the", "and", "of", "a", "an", "pk", "pack", "ct", "count", "case", "cs", "ea", "each", "btl", "can", "cans", "cn"]);
/** Words that make it a different product when only one name has them. */
const VARIANTS = new Set([
  "zero", "diet", "light", "lite", "ultra", "free", "decaf", "menthol", "red", "gold", "silver", "blue", "green", "black", "orange",
  "cherry", "vanilla", "lime", "lemon", "grape", "strawberry", "mango", "peach", "berry", "apple", "mini", "king",
  "whole", "skim", "fatfree", "2pct", "1pct", "bbq", "ranch", "nacho", "spicy", "hot", "sour", "salted", "unsalted",
]);
const SAME: Record<string, string> = { lt: "light", lte: "light", lite: "light", org: "original", orig: "original", vit: "whole", whl: "whole", mnthl: "menthol", sf: "free", sugarfree: "free", wht: "white", blk: "black" };
const UNITS: Record<string, string> = {
  ounce: "oz", ounces: "oz", z: "oz", liter: "l", liters: "l", lt: "l", ltr: "l", gallon: "gal", gallons: "gal", gl: "gal", g: "gal",
  roll: "rl", rolls: "rl", pound: "lb", pounds: "lb", lbs: "lb",
};

interface Parts {
  words: string[];
  sizes: string[];
}

function parts(name: string): Parts {
  const text = name.toLowerCase().replace(/&/g, " and ").replace(/['’]/g, "").replace(/\.(?!\d)/g, "")
    .replace(/(\d+)\s*%/g, " $1pct ").replace(/\bcoca[- ]?cola\b|\bcoke\b/g, "cocacola").replace(/[^a-z0-9.]+/g, " ");
  const words: string[] = [];
  const sizes: string[] = [];
  const tokens = text.replace(/(\d)(?!pct)([a-z])/g, "$1 $2").replace(/([a-z])(\d)/g, "$1 $2").split(" ").filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (/^\d+(\.\d+)?$/.test(token)) {
      const next = tokens[i + 1];
      const unit = next ? (UNITS[next] ?? next) : "";
      if (["oz", "l", "ml", "gal", "lb", "rl"].includes(unit)) {
        sizes.push(`${Number(token)}${unit}`);
        i += 1;
      }
      continue;
    }
    if (token.length > 1 && !NOISE.has(token)) words.push(SAME[token] ?? token);
  }
  return { words, sizes };
}

/** "twl" fits "towels": same first letter, letters in the same order. */
function wordScore(a: string, b: string): number {
  if (a === b) return 1;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short[0] !== long[0] || short.length < 2) return 0;
  if (long.startsWith(short)) return short.length >= 3 ? 0.95 : 0.6;
  let at = 0;
  for (const letter of long) if (letter === short[at]) at += 1;
  if (at < short.length) return 0;
  return short.length >= 3 ? 0.8 : 0.5;
}

function sameSize(a: string, b: string): boolean {
  const unit = (size: string) => size.replace(/[\d.]/g, "");
  return unit(a) === unit(b) && Math.abs(parseFloat(a) - parseFloat(b)) <= parseFloat(a) * 0.04;
}

export function nameSimilarity(a: string, b: string): number {
  const x = parts(a);
  const y = parts(b);
  if (x.words.length === 0 || y.words.length === 0) return 0;
  // A printed size that disagrees means a different product.
  if (x.sizes.length > 0 && y.sizes.length > 0 && !x.sizes.some((a) => y.sizes.some((b) => sameSize(a, b)))) return 0;
  const variant = (from: string[], to: string[]) =>
    from.some((word) => VARIANTS.has(word) && !to.some((other) => wordScore(word, other) > 0));
  if (variant(y.words, x.words) || variant(x.words, y.words)) return 0;

  const [few, many] = x.words.length <= y.words.length ? [x.words, y.words] : [y.words, x.words];
  const left = [...many];
  let total = 0;
  for (const word of few) {
    let best = 0;
    let index = -1;
    left.forEach((other, i) => {
      const score = wordScore(word, other);
      if (score > best) {
        best = score;
        index = i;
      }
    });
    if (index >= 0) left.splice(index, 1);
    total += best;
  }
  const covered = total / few.length;
  const extra = left.length / many.length;
  const size = x.sizes.length > 0 && y.sizes.length > 0 ? 0.08 : 0;
  return Math.max(0, Math.min(1, covered - extra * 0.35 + size));
}

export const ASK_FROM = 0.72;

export function bestMatch<T>(name: string, items: T[], nameOf: (item: T) => string): T | null {
  let best: T | null = null;
  let score = 0;
  for (const item of items) {
    const value = nameSimilarity(name, nameOf(item));
    if (value > score) {
      score = value;
      best = item;
    }
  }
  return score >= ASK_FROM ? best : null;
}

export function nameKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}
