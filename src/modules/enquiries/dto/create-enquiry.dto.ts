import { EnquiryType } from "@prisma/client";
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

export class CreateEnquiryDto {
  @IsEnum(EnquiryType)
  type!: EnquiryType;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.CONTACT)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  fullName?: string;

  @IsEmail()
  @MaxLength(320)
  email!: string;

  @Matches(/^[+\d][\d\s()-]{5,29}$/)
  @MaxLength(30)
  phone!: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.CONTACT)
  @IsString()
  @MaxLength(120)
  enquiryType?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.CONTACT)
  @IsString()
  @MinLength(3)
  @MaxLength(160)
  subject?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.CONTACT)
  @IsString()
  @MinLength(10)
  @MaxLength(4000)
  message?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  company?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @IsString()
  @MaxLength(120)
  customerType?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @IsString()
  @MinLength(10)
  @MaxLength(4000)
  requirement?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  approxQuantity?: string;

  @ValidateIf((dto: CreateEnquiryDto) => dto.type === EnquiryType.BULK_ORDER)
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  deliveryLocation?: string;
  @IsOptional() @IsString() @MaxLength(60) requiredDate?: string;
  @IsOptional() @IsString() @MaxLength(4000) notes?: string;
  @IsOptional() @IsString() @MaxLength(200) website?: string;
}
