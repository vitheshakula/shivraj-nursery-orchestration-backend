import {
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from "class-validator";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";

export class StartSessionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  vendorId!: string;

  @IsOptional()
  @IsRequestId()
  requestId?: string;
}
