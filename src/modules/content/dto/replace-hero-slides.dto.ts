import { Type } from "class-transformer";
import {
  IsBoolean,
  IsNumber,
  IsObject,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateBy,
  ValidateIf,
  ValidateNested,
} from "class-validator";

export const MAX_HERO_SLIDES = 8;

// May be left out, but an explicit null is a mistake rather than "use the default".
const MayBeOmitted = () => ValidateIf((_, value) => value !== undefined);

export class HeroFocalPointDto {
  @IsNumber()
  @Min(0)
  @Max(1)
  x!: number;

  @IsNumber()
  @Min(0)
  @Max(1)
  y!: number;
}

export class HeroSlideInputDto {
  @IsUUID()
  mediaAssetId!: string;

  @MayBeOmitted()
  @IsBoolean()
  enabled?: boolean;

  @MayBeOmitted()
  @IsObject()
  @ValidateNested()
  @Type(() => HeroFocalPointDto)
  focalPoint?: HeroFocalPointDto;
}

// One check, so only the first real problem is reported. class-validator's separate
// array checks all fail together on a non-array, claiming repeats and excess too.
function slideListProblem(value: unknown): string | null {
  if (!Array.isArray(value)) return "slides must be an array";
  if (value.length > MAX_HERO_SLIDES) {
    return `slides must contain no more than ${MAX_HERO_SLIDES} elements`;
  }
  if (value.some((slide) => typeof slide !== "object" || !slide || Array.isArray(slide))) {
    return "each value in slides must be an object";
  }
  if (new Set(value.map((slide) => slide.mediaAssetId)).size !== value.length) {
    return "slides must not repeat a media asset";
  }
  return null;
}

const IsSlideList = () =>
  ValidateBy({
    name: "isSlideList",
    validator: {
      validate: (value) => slideListProblem(value) === null,
      defaultMessage: (args) => slideListProblem(args?.value) ?? "",
    },
  });

/** The complete carousel. Array order is display order. */
export class ReplaceHeroSlidesDto {
  /** From the GET the editor started from; a changed carousel is a 409. */
  @Matches(/^[0-9a-f]{64}$/, {
    message: "revision must be the value returned by the last GET",
  })
  revision!: string;

  @IsSlideList()
  @ValidateNested({ each: true })
  @Type(() => HeroSlideInputDto)
  slides!: HeroSlideInputDto[];
}
