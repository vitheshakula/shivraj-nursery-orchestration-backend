import { BadRequestException, HttpStatus } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { DomainError, DomainErrorCode } from "../errors/domain-error";

export type Money = Prisma.Decimal;
const Decimal = Prisma.Decimal;

/** Largest amount any money column can hold (Decimal(12,2)). */
export const MAX_MONEY = new Decimal("9999999999.99");
/** Operational limit for a unit price entered through the API. */
export const MAX_UNIT_PRICE = new Decimal("99999.99");
export const MIN_PAYMENT = new Decimal("0.01");
/** Largest quantity on one line, and the most of one plant that one session may hold. */
export const MAX_QUANTITY = 100000;

const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/;

/**
 * Parses an accepted monetary input into an exact Decimal, or returns undefined.
 * Accepted: a finite JSON number or a plain decimal string (no sign other than "-", no exponent, no blanks)
 * with at most two meaningful decimals. A JSON literal such as 1e2 reaches this code as the number 100,
 * which is accepted: validation is semantic, not lexical. The result is not range-checked.
 */
export function parseMoney(value: unknown): Money | undefined {
  let decimal: Money;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    decimal = new Decimal(String(value)); // shortest round-trip form: 0.1 + 0.2 stays 0.30000000000000004
  } else if (typeof value === "string") {
    if (!PLAIN_DECIMAL.test(value)) return undefined;
    decimal = new Decimal(value);
  } else if (value instanceof Decimal) {
    decimal = value;
  } else {
    return undefined;
  }
  if (!decimal.isFinite() || decimal.decimalPlaces() > 2) return undefined;
  return decimal;
}

/** Service-level guard: any accepted value, with the same rules the DTO applies. */
export function toMoney(value: unknown, label = "amount"): Money {
  const parsed = parseMoney(value);
  if (!parsed) {
    throw new BadRequestException(`${label} must be a number with at most two decimal places`);
  }
  return parsed;
}

export function toUnitPrice(value: unknown, label = "price"): Money {
  const price = toMoney(value, label);
  if (price.lt(0) || price.gt(MAX_UNIT_PRICE)) {
    throw new BadRequestException(`${label} must be between 0 and ${MAX_UNIT_PRICE.toFixed(2)}`);
  }
  return price;
}

/** The only place a Decimal becomes a JSON number. Null stays null. */
export function moneyToNumber(value: Prisma.Decimal | null): number | null;
export function moneyToNumber(value: Prisma.Decimal): number;
export function moneyToNumber(value: Prisma.Decimal | null): number | null {
  return value === null ? null : Number(new Decimal(value).toFixed(2));
}

type MoneyOut<T, K extends keyof T> = Omit<T, K> & {
  [P in K]: T[P] extends Prisma.Decimal ? number : number | null;
};

/** Copies a row, converting only the named money fields. Not recursive on purpose. */
export function mapMoney<T extends object, K extends keyof T>(
  row: T,
  ...keys: K[]
): MoneyOut<T, K> {
  const copy = { ...row } as Record<string, unknown>;
  for (const key of keys) {
    copy[key as string] = moneyToNumber(row[key] as unknown as Prisma.Decimal | null);
  }
  return copy as MoneyOut<T, K>;
}

export function assertWithinMoneyRange(total: Money, what: string) {
  if (total.gt(MAX_MONEY)) {
    throw new DomainError(
      DomainErrorCode.MoneyRangeExceeded,
      `${what} would exceed the maximum amount of ${MAX_MONEY.toFixed(2)}`,
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}
