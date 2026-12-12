import { Prisma } from "@prisma/client";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";
import { MoneyField } from "../../../common/money/money.decorator";

export class OpeningBalanceDto {
  /** The vendor's outstanding amount before it was recorded here. Exact Decimal after transformation. */
  @MoneyField({ min: "0.01", max: "9999999999.99" })
  amount!: Prisma.Decimal;

  /** Why and from what record the amount is known (for example "Carried forward from paper ledger"). */
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsRequestId()
  requestId!: string;
}
