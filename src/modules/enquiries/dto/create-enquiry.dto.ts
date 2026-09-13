import { EnquiryType } from "@prisma/client";
import { Transform } from "class-transformer";
import {
  IsEmail,
  IsEnum,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from "class-validator";

const Trim = () =>
  Transform(({ value }) =>
    typeof value === "string" ? value.trim() : value,
  );

export class CreateEnquiryDto {
  @IsEnum(EnquiryType)
  type!: EnquiryType;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.CONTACT)
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  fullName?: string;

  @Trim()
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @Trim()
  @Matches(/^[+\d][\d\s()-]{5,29}$/)
  @MaxLength(30)
  phone!: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.CONTACT)
  @Trim()
  @IsString()
  @MaxLength(120)
  enquiryType?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.CONTACT)
  @Trim()
  @IsString()
  @MinLength(3)
  @MaxLength(160)
  subject?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.CONTACT)
  @Trim()
  @IsString()
  @MinLength(10)
  @MaxLength(4000)
  message?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @Trim()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  company?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @Trim()
  @IsString()
  @MaxLength(120)
  customerType?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @Trim()
  @IsString()
  @MinLength(10)
  @MaxLength(4000)
  requirement?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @Trim()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  approxQuantity?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @Trim()
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  deliveryLocation?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(60) requiredDate?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(4000) notes?: string;
  @IsOptional() @Trim() @IsString() @MaxLength(200) website?: string;
}
