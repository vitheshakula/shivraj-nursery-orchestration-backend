import { ProductType } from "@prisma/client";
import { Transform } from "class-transformer";
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from "class-validator";

const Trim = () =>
  Transform(({ value }) =>
    typeof value === "string" ? value.trim() : value,
  );

export class UpdateProductDto {
  @IsOptional() @Trim() @IsString() @MaxLength(200) name?: string;

  @IsOptional()
  @Trim()
  @IsString()
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  @MaxLength(160)
  slug?: string;

  @IsOptional() @Trim() @IsString() @MaxLength(500) shortDescription?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(10_000) description?: string;
  @IsOptional() @IsEnum(ProductType) type?: ProductType;
  @IsOptional() @Trim() @IsString() @MaxLength(120) availabilityLabel?: string;
  @IsOptional() @IsBoolean() featured?: boolean;
  @IsOptional() @IsBoolean() published?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  mediaAssetIds?: string[];
}
