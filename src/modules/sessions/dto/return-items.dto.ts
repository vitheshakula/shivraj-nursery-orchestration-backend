import { Type } from "class-transformer";
import {
  ArrayMinSize,
  IsArray,
  IsEnum,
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
import { PlantCondition } from "@prisma/client";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";

export class CreateReturnItemDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  plantId!: string;

  @Type(() => Number)
  @IsInt()
  @IsPositive()
  @Max(100000)
  quantity!: number;

  @IsEnum(PlantCondition)
  condition!: PlantCondition;
}

export class ReturnItemsDto {
  @IsOptional()
  @IsRequestId()
  requestId?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => CreateReturnItemDto)
  items!: CreateReturnItemDto[];
}
