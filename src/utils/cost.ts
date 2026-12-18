import { inferPackQuantity } from "./packQuantity";

export interface Cost {
  amount: number;
  /** True for the cost of one unit, false for a whole package of unknown size. */
  perUnit: boolean;
}

export function packOf(pack: number | null | undefined, name: string): number | null {
  const stored = pack == null ? null : Number(pack);
  return stored != null && stored > 0 ? stored : inferPackQuantity(name);
}

/** Package price divided by the units in that package, when the size is known. */
export function comparableCost(price: number, pack: number | null | undefined, name: string): Cost {
  const size = packOf(pack, name);
  return size ? { amount: Number(price) / size, perUnit: true } : { amount: Number(price), perUnit: false };
}

export function money(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

/** Shelf price that keeps [margin] percent of the selling price as profit. */
export function shelfPrice(cost: number, margin: number | null): number | null {
  if (margin == null || !(margin > 0) || !(margin < 100) || !(cost >= 0)) return null;
  return money(cost / (1 - margin / 100));
}
