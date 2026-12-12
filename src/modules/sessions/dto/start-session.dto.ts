import { IsNotEmpty, IsOptional, IsString } from "class-validator";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";

export class StartSessionDto {
  @IsString()
  @IsNotEmpty()
  vendorId!: string;

  @IsOptional()
  @IsRequestId()
  requestId?: string;
}
