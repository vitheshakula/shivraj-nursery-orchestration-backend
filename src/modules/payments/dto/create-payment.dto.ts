import { PaymentMode } from "@prisma/client";
import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from "class-validator";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";
import { MoneyField } from "../../../common/money/money.decorator";
import { Prisma } from "@prisma/client";

export class CreatePaymentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  vendorId!: string;

  // Exact Decimal after transformation; accepts a JSON number or a plain decimal string, at most 2 decimals.
  @MoneyField({ min: "0.01", max: "9999999999.99" })
  amount!: Prisma.Decimal;

  @IsEnum(PaymentMode)
  mode!: PaymentMode;

  @IsOptional()
  @IsRequestId()
  requestId?: string;
}
