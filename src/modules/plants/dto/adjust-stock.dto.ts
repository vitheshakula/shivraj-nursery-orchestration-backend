import { Type } from "class-transformer";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from "class-validator";

export class AdjustStockDto {
  @Type(() => Number)
  @IsInt()
  quantity!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  /** Defaults to ADJUSTMENT. DAMAGE is only for actual plant damage and must reduce stock. */
  @IsOptional()
  @IsIn(["ADJUSTMENT", "DAMAGE"])
  movementType?: "ADJUSTMENT" | "DAMAGE";

  @IsOptional()
  @IsRequestId()
  requestId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  expectedStock?: number;
}
