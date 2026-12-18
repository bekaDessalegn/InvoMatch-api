/**
 * Barcodes are printed in several ways for the same product: with or without
 * leading zeros, and on invoices often without the last (check) digit.
 * `barcodeKey` drops the zeros; `sameBarcode` and `barcodeForms` allow for
 * the missing digit.
 */
export function barcodeKey(raw: string | null | undefined): string | null {
  const digits = (raw ?? "").replace(/\D/g, "").replace(/^0+/, "");
  if (digits.length < 5 || digits.length > 14) return null;
  return digits;
}

/** The last digit of a UPC or EAN, worked out from the digits before it. */
export function checkDigit(body: string): string {
  let sum = 0;
  for (let i = 0; i < body.length; i += 1) {
    sum += Number(body[body.length - 1 - i]) * (i % 2 === 0 ? 3 : 1);
  }
  return String((10 - (sum % 10)) % 10);
}

/** True when two printed barcodes are the same product code. */
export function sameBarcode(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = barcodeKey(a);
  const y = barcodeKey(b);
  if (!x || !y) return false;
  return x === y || x + checkDigit(x) === y || y + checkDigit(y) === x;
}

/** Every stored form that could be this barcode. */
export function barcodeForms(raw: string | null | undefined): string[] {
  const key = barcodeKey(raw);
  if (!key) return [];
  const forms = [key, key + checkDigit(key)];
  const body = key.slice(0, -1);
  if (body.length >= 5 && checkDigit(body) === key.slice(-1)) forms.push(body);
  return forms;
}
