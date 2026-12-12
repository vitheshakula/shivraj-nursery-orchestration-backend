import {
  IsNotEmpty,
  IsString,
  MaxLength,
} from "class-validator";

export class CreateVendorDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  phone!: string;
}
