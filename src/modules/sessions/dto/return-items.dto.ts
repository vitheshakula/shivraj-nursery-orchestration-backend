import { Type } from "class-transformer";
import {
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsPositive,
  IsString,
  ValidateNested,
} from "class-validator";
import { PlantCondition } from "@prisma/client";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";

export class CreateReturnItemDto {
  @IsString()
  @IsNotEmpty()
  plantId!: string;

  @Type(() => Number)
  @IsInt()
  @IsPositive()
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
  @ValidateNested({ each: true })
  @Type(() => CreateReturnItemDto)
  items!: CreateReturnItemDto[];
}
