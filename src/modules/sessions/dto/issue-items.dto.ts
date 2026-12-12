import { Type } from "class-transformer";
import {
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsPositive,
  Max,
  IsString,
  ValidateNested,
  MaxLength,
  ArrayMaxSize,
} from "class-validator";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";

export class CreateIssueItemDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  plantId!: string;

  @Type(() => Number)
  @IsInt()
  @IsPositive()
  @Max(100000)
  quantity!: number;

  /** Deprecated for issuance: accepted for client compatibility and ignored. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  expectedStock?: number;
}

export class IssueItemsDto {
  @IsOptional()
  @IsRequestId()
  requestId?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => CreateIssueItemDto)
  items!: CreateIssueItemDto[];
}
