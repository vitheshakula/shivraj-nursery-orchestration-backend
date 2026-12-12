import { Prisma } from "@prisma/client";

const Decimal = Prisma.Decimal;

/** One issue row: a lot of `quantity` units captured at `unitPrice` (null = recorded before snapshots existed). */
export interface Lot {
  lotSeq: number;
  quantity: number;
  unitPrice: Prisma.Decimal | null;
}

export interface PriceSlice {
  unitPrice: Prisma.Decimal | null;
  quantity: number;
  total: Prisma.Decimal | null;
}

export type UnitPriceBasis = "SINGLE" | "AVERAGE" | "UNKNOWN";

export interface PlantLine {
  issued: number;
  returned: number;
  sold: number;
  /** Display only. For AVERAGE it is total / sold rounded half-up and is never used to compute a total. */
  unitPrice: Prisma.Decimal | null;
  /** Exact: the sum of slice totals. Null when any sold unit has no recorded price, or on over-return. */
  total: Prisma.Decimal | null;
  unitPriceBasis: UnitPriceBasis;
  priceBreakdown: PriceSlice[];
  overReturn: boolean;
}

/**
 * FIFO by reconstruction: returned units consume the oldest lots first, so what remains sold is the newest
 * units. A return can never exceed what was issued when it was made, therefore the cumulative reconstruction
 * equals allocating each return incrementally. Order comes from the database-assigned lotSeq, never from
 * timestamps. (For rows that predate lotSeq the migration numbered them by creation time; their prices are
 * all unknown, so that order carries no financial meaning.)
 */
export function summarizePlantLine(lots: Lot[], returned: number): PlantLine {
  const ordered = [...lots].sort((a, b) => a.lotSeq - b.lotSeq);
  const issued = ordered.reduce((sum, lot) => sum + lot.quantity, 0);
  const sold = issued - returned;

  if (sold < 0) {
    return {
      issued,
      returned,
      sold,
      unitPrice: null,
      total: null,
      unitPriceBasis: "UNKNOWN",
      priceBreakdown: [],
      overReturn: true,
    };
  }

  let toConsume = returned;
  const remaining: Array<{ unitPrice: Prisma.Decimal | null; quantity: number }> = [];
  for (const lot of ordered) {
    const consumed = Math.min(lot.quantity, toConsume);
    toConsume -= consumed;
    if (lot.quantity > consumed) {
      remaining.push({ unitPrice: lot.unitPrice, quantity: lot.quantity - consumed });
    }
  }

  // Merge slices that share a price (unknown merges with unknown) while keeping first-seen order.
  const slices: PriceSlice[] = [];
  for (const piece of remaining) {
    const same = slices.find((slice) =>
      slice.unitPrice === null || piece.unitPrice === null
        ? slice.unitPrice === piece.unitPrice
        : slice.unitPrice.equals(piece.unitPrice),
    );
    if (same) {
      same.quantity += piece.quantity;
    } else {
      slices.push({ unitPrice: piece.unitPrice, quantity: piece.quantity, total: null });
    }
  }
  for (const slice of slices) {
    slice.total = slice.unitPrice === null ? null : slice.unitPrice.times(slice.quantity);
  }

  const unknown = slices.some((slice) => slice.unitPrice === null);
  if (sold === 0) {
    const latest = ordered.length > 0 ? ordered[ordered.length - 1].unitPrice : null;
    return {
      issued,
      returned,
      sold,
      unitPrice: latest,
      total: new Decimal(0),
      unitPriceBasis: latest === null ? "UNKNOWN" : "SINGLE",
      priceBreakdown: [],
      overReturn: false,
    };
  }
  if (unknown) {
    return {
      issued,
      returned,
      sold,
      unitPrice: null,
      total: null,
      unitPriceBasis: "UNKNOWN",
      priceBreakdown: slices,
      overReturn: false,
    };
  }

  const total = slices.reduce((sum, slice) => sum.plus(slice.total as Prisma.Decimal), new Decimal(0));
  const single = slices.length === 1;
  return {
    issued,
    returned,
    sold,
    unitPrice: single
      ? (slices[0].unitPrice as Prisma.Decimal)
      : total.div(sold).toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
    total,
    unitPriceBasis: single ? "SINGLE" : "AVERAGE",
    priceBreakdown: slices,
    overReturn: false,
  };
}

/** Exact session total, or null if any line cannot be priced (no partial totals). */
export function sumLineTotals(lines: PlantLine[]): Prisma.Decimal | null {
  let total = new Decimal(0);
  for (const line of lines) {
    if (line.total === null) return null;
    total = total.plus(line.total);
  }
  return total;
}

/** Groups issue rows (lots) and return rows by plant and summarises each plant with FIFO allocation. */
export function summarizeByPlant(
  issues: Array<Lot & { plantId: string }>,
  returns: Array<{ plantId: string; quantity: number }>,
): Map<string, PlantLine> {
  const lotsByPlant = new Map<string, Lot[]>();
  for (const issue of issues) {
    const list = lotsByPlant.get(issue.plantId) ?? [];
    list.push(issue);
    lotsByPlant.set(issue.plantId, list);
  }
  const returnedByPlant = new Map<string, number>();
  for (const row of returns) {
    returnedByPlant.set(row.plantId, (returnedByPlant.get(row.plantId) ?? 0) + row.quantity);
    if (!lotsByPlant.has(row.plantId)) lotsByPlant.set(row.plantId, []);
  }
  const lines = new Map<string, PlantLine>();
  for (const [plantId, lots] of lotsByPlant) {
    lines.set(plantId, summarizePlantLine(lots, returnedByPlant.get(plantId) ?? 0));
  }
  return lines;
}
