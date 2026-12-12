import { Transform, Type } from "class-transformer";
import { Prisma } from "@prisma/client";
import { MoneyField } from "../../../common/money/money.decorator";
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from "class-validator";

export class CreatePlantDto {
  @Transform(({ value }) =>
    typeof value === "string" ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name!: string;

  @IsUUID()
  categoryId!: string;

  @MoneyField({ min: "0", max: "99999.99" })
  vendorPrice!: Prisma.Decimal;

  @IsOptional()
  @MoneyField({ min: "0", max: "99999.99" })
  retailPrice?: Prisma.Decimal;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  initialStock?: number;
}
