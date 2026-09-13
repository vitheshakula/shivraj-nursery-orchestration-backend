import { Transform } from "class-transformer";
import { IsEmail, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

const Trim = () =>
  Transform(({ value }) =>
    typeof value === "string" ? value.trim() : value,
  );

export class UpsertSiteSettingsDto {
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  siteName!: string;

  @IsOptional() @Trim() @IsString() @MaxLength(300) tagline?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(60) phone?: string;
  @IsOptional() @Trim() @IsEmail() @MaxLength(320) email?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(1000) address?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(200) seoTitle?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(500) seoDescription?: string;
}
