import { Body, Controller, Get, Param, Post } from "@nestjs/common";
import { Role } from "@prisma/client";
import { PaymentsService } from "./payments.service";
import { CreatePaymentDto } from "./dto/create-payment.dto";
import { ReversePaymentDto } from "./dto/reverse-payment.dto";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";

@Controller("payments")
@Roles(Role.ADMIN, Role.MANAGER, Role.STAFF)
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post()
  async create(
    @Body() createPaymentDto: CreatePaymentDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.paymentsService.create(createPaymentDto, actor.id);
  }

  // Administrators only: undoing a recorded payment is a correction, not an ordinary payment.
  @Post(":id/reverse")
  @Roles(Role.ADMIN)
  async reverse(
    @Param("id") id: string,
    @Body() dto: ReversePaymentDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.paymentsService.reverse(id, dto, actor.id);
  }

  @Get("vendor/:vendorId")
  async findByVendor(@Param("vendorId") vendorId: string) {
    return this.paymentsService.findByVendor(vendorId);
  }
}
