import { IsNotEmpty, IsString, MaxLength } from "class-validator";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";

export class ReversePaymentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsRequestId()
  requestId!: string;
}
