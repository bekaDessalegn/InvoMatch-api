import type Anthropic from "@anthropic-ai/sdk";

import { anthropic, CLAUDE_MODEL } from "./anthropic";
import { barcodeKey } from "../utils/barcode";
import { CATEGORIES } from "../utils/categories";
import { inferPackQuantity, packFromPrice, packShape, sellPack, trustedPack } from "../utils/packQuantity";

export interface ParsedInvoiceLineItem {
  name: string;
  quantity: number;
  unit_price: number;
  units_in_package: number | null;
  category: string | null;
  barcode: string | null;
}

export interface ParsedInvoiceResult {
  isInvoice: boolean;
  rejectionReason: string | null;
  vendorName: string;
  invoiceNumber: string;
  invoiceDate: string | null; // ISO date, may be null if illegible
  lineItems: ParsedInvoiceLineItem[];
  subtotal: number;
  tax: number;
  total: number;
}

const TOOL_NAME = "record_invoice";
const MAX_OUTPUT_TOKENS = 16384;
const MAX_CONTINUATIONS = 3;

const invoiceTool: Anthropic.Tool = {
  name: TOOL_NAME,
  description:
    "Records the structured contents of a supplier invoice, receipt, or packing slip photo/PDF that was just analyzed.",
  input_schema: {
    type: "object",
    properties: {
      is_invoice: {
        type: "boolean",
        description:
          "true only if this is clearly a supplier invoice, receipt, bill, or itemized packing slip. false for anything else (a random photo, a blank/blurry image, a person, a menu, etc.).",
      },
      rejection_reason: {
        type: "string",
        description:
          "Required when is_invoice is false. One short, friendly sentence explaining what's wrong so the user knows what to fix, e.g. 'This looks like a photo of food, not an invoice.' or 'The image is too blurry to read — please retake it in better light.'",
      },
      vendor_name: { type: "string", description: "The supplier/vendor name printed on the invoice." },
      invoice_number: { type: "string", description: "The invoice or receipt number." },
      invoice_date: { type: "string", description: "The invoice date in ISO 8601 format (YYYY-MM-DD)." },
      line_items: {
        type: "array",
        description:
          "Every billed product line from every page, in the exact top-to-bottom order printed on the invoice. Do not alphabetize or regroup. Skip pallet IDs, headers, and $0.00 / out-of-stock rows.",
        items: {
          type: "object",
          properties: {
            name: {
              type: "string",
              description:
                "The description exactly as printed, including a price or size in front of it: '5.29 MT PO WHD', '15.0 TOS SPIN'. Do not drop, reorder, or add words, and do not add the manufacturer.",
            },
            quantity: {
              type: "number",
              description:
                "How many priced packages the store bought or returned. On a Whls / Cases / Units / Net / Amount invoice this is the Cases column, never the Units column. On a single-unit credit, where there is no Cases column, this is the Units count.",
            },
            unit_price: {
              type: "number",
              description:
                "Price of one priced package, what the store pays, taken from the price column of the invoice. Never a retail price printed in the product description (2/$2, 3/$5, $1.29, 5.69). If the invoice has Price/Disc/Net columns, use Net — not the pre-discount Price and not the line Total. On a Whls / Cases / Units / Net / Amount invoice, Net is the price of one case: never use Whls, and never multiply Units by Net. Credits and returns are negative.",
            },
            units_in_package: {
              type: "number",
              description:
                "How many individual retail units (cans, bottles, or items) are inside ONE priced package. If unit_price is the price of a single can, use 1. If unit_price is the price of a 12-can case, use 12. A line printed 4/6/12 OZ is 4 six-packs, so 24. On a Cases/Units invoice this is Units divided by Cases (2 cases and 24 units is 12). Do not use the line quantity. Never take it from a retail price in the description: 2/$2 means two for $2 at the register, and 5.69 CT means the bag is marked $5.69, so neither is a count. Omit this when the package size is not printed.",
            },
            pack_text: {
              type: "string",
              description:
                "The characters on the invoice that units_in_package was read from, copied exactly, such as '24PK', '4/6/12 OZ' or 'case of 12'. Leave it out only when units_in_package is left out.",
            },
            cases: {
              type: "number",
              description:
                "The Cases column, only when the invoice prints Whls / Cases / Units / Net / Amount. Leave it out on every other invoice.",
            },
            units: {
              type: "number",
              description:
                "The Units column on that same layout: the total cans or bottles on the line. Leave it out on every other invoice.",
            },
            full_cases: {
              type: "number",
              description:
                "Only when one quantity column prints full cases and loose bottles together, such as a CS/BT column with 1 / 0 or 0 / 3. This is the number before the slash, and it may be 0. Leave it out on every other invoice.",
            },
            loose_bottles: {
              type: "number",
              description:
                "The number after the slash in that same CS/BT column, and it may be 0. 0 / 3 is 3 single bottles, not 3 cases. Leave it out on every other invoice.",
            },
            line_amount: {
              type: "number",
              description:
                "The extended amount printed on this line, negative for a credit or return. On the case layout this is the Amount column and it equals Cases times Net. Leave it out when the line prints no amount.",
            },
            category: {
              type: "string",
              enum: [...CATEGORIES],
              description:
                "The store category this product belongs to. Non-alcoholic drinks are Drinks, except milk, which is Dairy. Use Other only when nothing fits.",
            },
            barcode: {
              type: "string",
              description:
                "The UPC or barcode number printed for this line, digits only. Omit it when the line has none. Do not use the supplier's own item number.",
            },
          },
          required: ["name", "quantity", "unit_price"],
        },
      },
      priced_each: {
        type: "boolean",
        description:
          "true only when the column headers say that both the quantity and the cost are for single items, such as QTY EACH with EACH COST. The cost is then already for one item, whatever a CASE PKG INFO line says. false when lines are priced by the case or package, or when the headers do not say.",
      },
      subtotal: { type: "number" },
      tax: { type: "number" },
      total: { type: "number" },
    },
    required: ["is_invoice"],
  },
};

function fileToContentBlock(file: { buffer: Buffer; mimetype: string }): Anthropic.ContentBlockParam {
  return file.mimetype === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: file.buffer.toString("base64") } }
    : {
        type: "image",
        source: {
          type: "base64",
          media_type: file.mimetype as "image/jpeg" | "image/png" | "image/webp",
          data: file.buffer.toString("base64"),
        },
      };
}

function extractionPrompt(fileCount: number, isPdf: boolean): string {
  const pages =
    isPdf
      ? "This is a multi-page PDF invoice. Read EVERY page (including pages marked Continued / Page N of M). "
      : fileCount > 1
        ? "These are multiple photos, in order, of the same long supplier invoice — treat them as consecutive pages of one document, not separate invoices. "
        : "This is a photo or document a store owner just captured, hoping to log a supplier invoice. ";

  return (
    pages +
    "Carefully determine whether it actually is an invoice/receipt/packing slip. If yes, extract: " +
    "vendor name, invoice number, date, every billed product line with quantity and unit price, plus subtotal, tax, and total. " +
    "Rules for line items: include every product row with a quantity greater than 0, in the same top-to-bottom order it is printed, " +
    "page 1 first; do not sort alphabetically, by price, or by quantity. A barcode or UPC number is never a line of its own: " +
    "put it in the barcode field of the product it belongs to. Skip pallet IDs, " +
    "headers, signatures, and out-of-stock / $0.00 total rows. If the invoice has Price, Discount, and Net columns, unit_price " +
    "must be the Net (what the store pays), not the pre-discount Price and not the line Total. " +
    "Product descriptions often include the retail price printed on the package or a promotion, like 5.69, 2.79, $1.29, 2/$2, 2/$3 or 3/$5 " +
    "(2/$2 means two for $2 at the register). These are selling prices for the store's customers. Keep them in the name, but never use them " +
    "as unit_price, quantity, or units_in_package: unit_price always comes from the invoice's price column. A number followed by CT counts " +
    "items only when it is a whole number such as 12 CT; 5.69 CT is a $5.69 price mark. Never divide a unit price by the quantity ordered. " +
    "For each line, set units_in_package to the number of individual cans, bottles, or items inside the priced package " +
    "(a case of 12 is 12; a single can is 1; 4/6/12 OZ is 24). Omit it when the invoice does not say. " +
    "Do not stop after the first page. If any totals aren't printed, compute subtotal as the sum of line totals and leave tax as 0 " +
    "unless a tax amount is visible. If it's not a valid invoice, set is_invoice to false and explain why in rejection_reason " +
    "instead of guessing at data. " +
    "Some snack invoices print the headers QTY EACH, UPC, DESCRIPTION, CASE PKG INFO, ITEM, EACH COST and TOTAL AMOUNT. Set priced_each to true for these: " +
    "quantity is QTY EACH and unit_price is EACH COST, the price of one bag. A small line under the product such as 1 5REG or 2 5REG only says how the bags " +
    "were boxed (2 cases of 5). It is not a product, and the 5 is not a pack size for the price. The number in front of the description, 5.29 or 2.29, is the " +
    "price printed on the bag, and 15.0 is its weight. Never use any part of them as units_in_package. " +
    "Some beverage invoices group products under a package heading such as \"12OZ CN 1/12\" and print columns Whls, Cases, Units, Net, and Amount. " +
    "Whls is a list price; ignore it. quantity is Cases, unit_price is Net (the price of one case), units_in_package is Units divided by Cases, " +
    "and line_amount is Amount. A line with 2 cases, 24 units, Net 21.00, and Amount 42.00 is quantity 2, unit_price 21, units_in_package 12, and line_amount 42. " +
    "It is not 24 times 21. The package heading is not a product line, and a SUBTOTAL row is not a product line. " +
    "Liquor and wine invoices often print one CS/BT column with two numbers, full cases / loose bottles, and BPC, the bottles per case. " +
    "On these, always set full_cases, loose_bottles, line_amount, and units_in_package (the BPC number) on every line. " +
    "1 / 0 with BPC: 12 is one case of 12. 0 / 3 with BPC: 24 is 3 single bottles, and the price on that line is for one bottle: " +
    "full_cases 0, loose_bottles 3, quantity 3. A line with cases prints two prices, the case price above and the bottle price below. " +
    "Use the case price less its discount as unit_price. Skip 0 / 0 lines, which were backordered. " +
    "Credit and return sections are real lines: keep the count positive and make unit_price and line_amount negative. " +
    "A single-unit credit has no Cases column, so quantity is the Units count and unit_price is Amount divided by that count. " +
    "When the invoice prints Amount Due, that number is the total, after credits."
  );
}

function emptyResult(rejectionReason: string): ParsedInvoiceResult {
  return {
    isInvoice: false,
    rejectionReason,
    vendorName: "",
    invoiceNumber: "",
    invoiceDate: null,
    lineItems: [],
    subtotal: 0,
    tax: 0,
    total: 0,
  };
}

interface RawLine {
  name?: unknown;
  quantity?: unknown;
  unit_price?: unknown;
  units_in_package?: unknown;
  pack_text?: unknown;
  cases?: unknown;
  units?: unknown;
  full_cases?: unknown;
  loose_bottles?: unknown;
  line_amount?: unknown;
  category?: unknown;
  barcode?: unknown;
}

function finite(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function moneyClose(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.02;
}

/**
 * A Cases/Units/Net invoice prices the case. The reader sometimes returns the
 * Units column as the quantity, so 2 cases at $21 become 24 × $21. When the
 * printed line amount disagrees, put the quantity back on the case.
 */
function readLine(li: RawLine, pricedEach: boolean): ParsedInvoiceLineItem | null {
  const name = String(li.name ?? "").trim() || "Unlabeled item";
  if (/^(sub\s*total|total|amount due)$/i.test(name)) return null;

  let quantity = finite(li.quantity) ?? 0;
  const read = finite(li.units_in_package);
  // "15.0 TOS SPIN" starts with a weight, "5.29 MT PO WHD" with a shelf price.
  // A short UPC next to the name is not a pack size either.
  const isUpc = read !== null && read > 1 && Number(String(li.barcode ?? "").replace(/\D/g, "")) === read;
  const misread = isUpc || (read !== null && read > 1000) || packFromPrice(read, li.pack_text) || (/^\s*\d+\.\d/.test(name) && packFromPrice(read, name));
  const stated = misread ? null : trustedPack(read, name, quantity);
  // Counted in cans until the end, because the quantity checks below need that.
  const packed = packShape(name);
  let pack = stated ?? (packed ? packed.sell * packed.inner : sellPack(null, name));
  let unitPrice = finite(li.unit_price) ?? 0;

  const cases = finite(li.cases);
  const units = finite(li.units);
  const lineAmount = finite(li.line_amount);

  if (cases !== null && cases > 0 && units !== null && units > 0 && lineAmount !== null && lineAmount !== 0) {
    const perCase = units / cases;
    if (perCase >= 1 && Math.abs(perCase - Math.round(perCase)) < 0.01) {
      quantity = cases;
      unitPrice = lineAmount / cases;
      pack = Math.round(perCase);
    }
  }

  if (lineAmount !== null && lineAmount !== 0 && quantity > 0 && !moneyClose(quantity * unitPrice, lineAmount)) {
    if (pack !== null && pack > 1) {
      const caseQty = quantity / pack;
      if (caseQty >= 1 && Math.abs(caseQty - Math.round(caseQty)) < 0.01 && moneyClose(Math.abs(Math.round(caseQty) * unitPrice), Math.abs(lineAmount))) {
        quantity = Math.round(caseQty);
      }
    }
    if (!moneyClose(quantity * unitPrice, lineAmount) && moneyClose(Math.abs(quantity * unitPrice), Math.abs(lineAmount))) {
      unitPrice = Math.sign(lineAmount) * Math.abs(unitPrice);
    } else if (!moneyClose(quantity * unitPrice, lineAmount) && quantity !== 1 && moneyClose(Math.abs(unitPrice), Math.abs(lineAmount))) {
      unitPrice = lineAmount / quantity;
    }
  }

  // "0 / 3" under CS/BT is 3 single bottles, whatever the case size says. A line
  // with both cases and bottles is counted in bottles, so it keeps one price.
  const fullCases = finite(li.full_cases);
  const bottles = finite(li.loose_bottles);
  let loose = false;
  // Separate Cases and Units columns are another layout, handled above.
  const caseColumns = cases !== null || units !== null;
  if (!caseColumns && fullCases !== null && bottles !== null && fullCases >= 0 && bottles >= 0) {
    if (fullCases + bottles === 0) return null;
    const count = fullCases === 0 ? bottles : bottles > 0 && read !== null && read > 1 ? fullCases * read + bottles : null;
    if (count !== null) {
      loose = true;
      quantity = count;
      if (lineAmount !== null && lineAmount !== 0) unitPrice = lineAmount / count;
    } else if (bottles === 0) {
      quantity = fullCases;
      if (lineAmount !== null && lineAmount !== 0) unitPrice = lineAmount / fullCases;
    }
  }

  if (!(quantity > 0)) return null;
  // "Each cost" is the price of one bag. A pack printed in the name still wins,
  // so a case of beer is never shown as one can.
  if (pricedEach && inferPackQuantity(name) === null) pack = 1;
  return {
    name,
    quantity,
    unit_price: unitPrice,
    units_in_package: loose ? 1 : sellPack(pack, name),
    category: (CATEGORIES as readonly string[]).includes(String(li.category)) ? String(li.category) : null,
    barcode: barcodeKey(li.barcode == null ? null : String(li.barcode)),
  };
}

export function parseToolInput(input: Record<string, unknown>): ParsedInvoiceResult {
  const isInvoice = input.is_invoice === true;
  return {
    isInvoice,
    rejectionReason: isInvoice ? null : ((input.rejection_reason as string) ?? "This doesn't look like a valid invoice."),
    vendorName: (input.vendor_name as string) ?? "",
    invoiceNumber: (input.invoice_number as string) ?? "",
    invoiceDate: (input.invoice_date as string) ?? null,
    lineItems: Array.isArray(input.line_items)
      ? (input.line_items as RawLine[])
          .map((li) => readLine(li, input.priced_each === true))
          .filter((li): li is ParsedInvoiceLineItem => li !== null && li.quantity > 0)
      : [],
    subtotal: Number(input.subtotal) || 0,
    tax: Number(input.tax) || 0,
    total: Number(input.total) || 0,
  };
}

/**
 * Sends one or more invoice photos (or a single PDF) to Claude in a single
 * message and returns structured line items, or flags the upload as not
 * being a valid invoice at all (blurry, wrong subject, etc.) so the caller
 * can ask the user to retake/reselect it.
 *
 * Long multi-page PDFs can overflow a small output budget; we retry with a
 * "continue" turn when Claude's response is cut off at max_tokens.
 */
export async function parseInvoiceDocument(
  files: { buffer: Buffer; mimetype: string }[]
): Promise<ParsedInvoiceResult> {
  const isPdf = files.some((f) => f.mimetype === "application/pdf");
  const documentBlocks = files.map(fileToContentBlock);

  const messages: Anthropic.MessageParam[] = [
    {
      role: "user",
      content: [...documentBlocks, { type: "text", text: extractionPrompt(files.length, isPdf) }],
    },
  ];

  let lastResult: ParsedInvoiceResult | null = null;

  for (let attempt = 0; attempt < MAX_CONTINUATIONS; attempt++) {
    const message = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: MAX_OUTPUT_TOKENS,
      tools: [invoiceTool],
      tool_choice: { type: "tool", name: TOOL_NAME },
      messages,
    });

    const toolUse = message.content.find(
      (block): block is Anthropic.ToolUseBlock => block.type === "tool_use" && block.name === TOOL_NAME
    );

    if (!toolUse) {
      return emptyResult("Claude couldn't analyze this file. Please try again.");
    }

    const truncated = message.stop_reason === "max_tokens";
    const parsed = parseToolInput(toolUse.input as Record<string, unknown>);

    if (!truncated && (parsed.lineItems.length > 0 || !parsed.isInvoice)) {
      return parsed;
    }

    lastResult = parsed;
    messages.push({ role: "assistant", content: message.content });
    messages.push({
      role: "user",
      content:
        "The previous extraction was incomplete or cut off. Call record_invoice again with the FULL invoice: " +
        "vendor, invoice number, date, and every billed product line from every page, in the same top-to-bottom order " +
        "they are printed. Do not omit or reorder items. Where the invoice prints Cases and Units, quantity is Cases and " +
        "unit_price is the Net price of one case, not Units times Net.",
    });
  }

  return lastResult ?? emptyResult("Claude couldn't finish reading this invoice. Please try again.");
}
