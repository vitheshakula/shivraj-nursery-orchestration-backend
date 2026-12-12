import { IsBoolean } from "class-validator";

export class SetVendorStatusDto {
  @IsBoolean()
  isActive!: boolean;
}
