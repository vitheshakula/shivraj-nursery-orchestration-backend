import { Transform } from "class-transformer";
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";

const trimString = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim() : value;

export class UpdateMediaDto {
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  altText?: string;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(1000)
  caption?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50_000)
  width?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50_000)
  height?: number | null;
}
