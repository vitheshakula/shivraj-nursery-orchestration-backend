import { Transform } from "class-transformer";
import { Prisma } from "@prisma/client";
import { MoneyField } from "../../../common/money/money.decorator";
import {
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from "class-validator";

export class UpdatePlantDto {
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === "string" ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @MoneyField({ min: "0", max: "99999.99" })
  vendorPrice?: Prisma.Decimal;

  @IsOptional()
  @ValidateIf((_dto, value) => value !== null)
  @MoneyField({ min: "0", max: "99999.99" })
  retailPrice?: Prisma.Decimal | null;
}
