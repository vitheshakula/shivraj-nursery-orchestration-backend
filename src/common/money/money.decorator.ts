import { applyDecorators } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { Transform } from "class-transformer";
import { ValidateBy, buildMessage } from "class-validator";
import { parseMoney } from "./money";

/**
 * Money input: parsed exactly before validation, never coerced to 0. Invalid input is left as the raw
 * value so the validator rejects it. null/undefined are only accepted when the field is also @IsOptional.
 */
export function MoneyField(options: { min: string; max: string }) {
  const min = new Prisma.Decimal(options.min);
  const max = new Prisma.Decimal(options.max);
  return applyDecorators(
    Transform(({ value }) =>
      value === null || value === undefined ? value : (parseMoney(value) ?? value),
    ),
    ValidateBy(
      {
        name: "isMoney",
        validator: {
          validate: (value: unknown) =>
            value instanceof Prisma.Decimal && value.gte(min) && value.lte(max),
          defaultMessage: buildMessage(
            (eachPrefix) =>
              `${eachPrefix}$property must be a number between ${min.toFixed(2)} and ${max.toFixed(2)} with at most two decimal places`,
          ),
        },
      },
    ),
  );
}
