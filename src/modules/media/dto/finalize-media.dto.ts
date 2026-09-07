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

export class FinalizeMediaDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  objectKey!: string;

  @Transform(trimString)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  altText!: string;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(1000)
  caption?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50_000)
  width?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50_000)
  height?: number;
}
