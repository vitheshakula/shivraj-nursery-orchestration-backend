import {
  Body,
  Controller,
  DefaultValuePipe,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
} from "@nestjs/common";
import { CreateVendorDto } from "./dto/create-vendor.dto";
import { UpdateVendorDto } from "./dto/update-vendor.dto";
import { SetVendorStatusDto } from "./dto/set-vendor-status.dto";
import { OpeningBalanceDto } from "./dto/opening-balance.dto";
import { CorrectSessionChargeDto } from "./dto/correct-session-charge.dto";
import { VendorFinanceService } from "./vendor-finance.service";
import { VendorService } from "./vendor.service";
import { Role } from "@prisma/client";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";

@Controller("vendors")
export class VendorController {
  constructor(
    private readonly vendorService: VendorService,
    private readonly vendorFinanceService: VendorFinanceService,
  ) {}

  @Post()
  @Roles(Role.ADMIN, Role.MANAGER)
  async create(
    @Body() createVendorDto: CreateVendorDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.vendorService.create(createVendorDto, actor.id);
  }

  @Get()
  @Roles(Role.ADMIN, Role.MANAGER, Role.STAFF)
  async findAll() {
    return this.vendorService.findAll();
  }

  @Get(":id/sessions")
  @Roles(Role.ADMIN, Role.MANAGER, Role.STAFF)
  async getSessions(@Param("id") id: string) {
    return this.vendorService.getSessionHistory(id);
  }

  @Get(":id/ledger")
  @Roles(Role.ADMIN, Role.MANAGER)
  async getLedger(
    @Param("id") id: string,
    @Query("limit", new DefaultValuePipe(100), ParseIntPipe) limit: number,
  ) {
    return this.vendorService.getLedgerHistory(id, limit);
  }

  @Get(":id/payments")
  @Roles(Role.ADMIN, Role.MANAGER)
  async getPayments(
    @Param("id") id: string,
    @Query("limit", new DefaultValuePipe(100), ParseIntPipe) limit: number,
  ) {
    return this.vendorService.getPaymentTimeline(id, limit);
  }

  @Get(":id")
  @Roles(Role.ADMIN, Role.MANAGER, Role.STAFF)
  async findOne(@Param("id") id: string) {
    return this.vendorService.findOne(id);
  }

  @Put(":id")
  @Roles(Role.ADMIN, Role.MANAGER)
  async update(
    @Param("id") id: string,
    @Body() updateVendorDto: UpdateVendorDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.vendorService.update(id, updateVendorDto, actor.id);
  }

  @Patch(":id/status")
  @Roles(Role.ADMIN, Role.MANAGER)
  async setStatus(
    @Param("id") id: string,
    @Body() dto: SetVendorStatusDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.vendorService.setActive(id, dto.isActive, actor.id);
  }

  // The financial operations below are administrator-only and require a requestId.
  @Post(":id/opening-balance")
  @Roles(Role.ADMIN)
  async openingBalance(
    @Param("id") id: string,
    @Body() dto: OpeningBalanceDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.vendorFinanceService.recordOpeningBalance(id, dto, actor.id);
  }

  @Post(":id/session-charge-corrections")
  @Roles(Role.ADMIN)
  async correctSessionCharge(
    @Param("id") id: string,
    @Body() dto: CorrectSessionChargeDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.vendorFinanceService.correctSessionCharge(id, dto, actor.id);
  }

  @Delete(":id")
  @Roles(Role.ADMIN, Role.MANAGER)
  async remove(@Param("id") id: string) {
    return this.vendorService.remove(id);
  }
}
