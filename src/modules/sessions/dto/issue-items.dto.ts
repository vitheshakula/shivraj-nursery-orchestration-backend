import { Type } from "class-transformer";
import {
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsPositive,
  IsString,
  ValidateNested,
} from "class-validator";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";

export class CreateIssueItemDto {
  @IsString()
  @IsNotEmpty()
  plantId!: string;

  @Type(() => Number)
  @IsInt()
  @IsPositive()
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
  @ValidateNested({ each: true })
  @Type(() => CreateIssueItemDto)
  items!: CreateIssueItemDto[];
}
