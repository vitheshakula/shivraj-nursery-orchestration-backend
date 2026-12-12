import { IsOptional } from "class-validator";
import { IsRequestId } from "../../../common/idempotency/request-id.decorator";

export class CloseSessionDto {
  @IsOptional()
  @IsRequestId()
  requestId?: string;
}
