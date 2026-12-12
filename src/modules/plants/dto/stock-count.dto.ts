import { Type } from "class-transformer";
import { IsInt, IsNotEmpty, IsOptional, IsString, MaxLength, Min } from "class-validator";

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

  @IsString()
  @IsNotEmpty()
  requestId!: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason?: string;
}
