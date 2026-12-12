import { Prisma } from "@prisma/client";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";
import { MoneyField } from "../../../common/money/money.decorator";

export class CorrectSessionChargeDto {
  /** The original SESSION_DUE ledger entry whose charge was recorded incorrectly. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  ledgerEntryId!: string;

  /** What the session should have been charged in total (not the difference). */
  @MoneyField({ min: "0", max: "9999999999.99" })
  correctedAmount!: Prisma.Decimal;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsRequestId()
  requestId!: string;
}
