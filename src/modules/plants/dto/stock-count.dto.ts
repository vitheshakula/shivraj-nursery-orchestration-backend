import { Type } from "class-transformer";
import { IsInt, IsNotEmpty, IsOptional, IsString, MaxLength, Min } from "class-validator";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";

export class StockCountDto {
  /** Absolute quantity physically counted. */
  @Type(() => Number)
  @IsInt()
  @Min(0)
  countedQuantity!: number;

  /** Recorded stock the counter was looking at; a mismatch with the locked row rejects the count. */
  @Type(() => Number)
  @IsInt()
  expectedStock!: number;

  @IsRequestId()
  requestId!: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason?: string;
}
