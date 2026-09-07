import { Transform } from "class-transformer";
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  MaxLength,
  Min,
} from "class-validator";
import { ALLOWED_MEDIA_CONTENT_TYPES } from "../media-storage.service";

export class CreateMediaUploadDto {
  @Transform(({ value }) =>
    typeof value === "string" ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  fileName!: string;

  @IsString()
  @IsIn(ALLOWED_MEDIA_CONTENT_TYPES)
  contentType!: string;

  @IsInt()
  @Min(1)
  size!: number;
}
