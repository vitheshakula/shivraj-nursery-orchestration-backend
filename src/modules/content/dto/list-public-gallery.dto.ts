import { Transform, Type } from "class-transformer";
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  Max,
  Min,
} from "class-validator";
import {
  PUBLIC_GALLERY_CATEGORIES,
  PublicGalleryCategory,
} from "../gallery-category";

const toBoolean = ({ value }: { value: unknown }) => {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return value;
};

export class ListPublicGalleryDto {
  @IsOptional()
  @IsIn(PUBLIC_GALLERY_CATEGORIES)
  category?: PublicGalleryCategory;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  featured?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
