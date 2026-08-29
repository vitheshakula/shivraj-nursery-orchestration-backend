import {
  Body,
  Controller,
  DefaultValuePipe,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
} from "@nestjs/common";
import { CreateVendorDto } from "./dto/create-vendor.dto";
import { UpdateVendorDto } from "./dto/update-vendor.dto";
import { VendorService } from "./vendor.service";
import { Role } from "@prisma/client";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";

@Controller("vendors")
export class VendorController {
  constructor(private readonly vendorService: VendorService) {}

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

  @Delete(":id")
  @Roles(Role.ADMIN, Role.MANAGER)
  async remove(@Param("id") id: string) {
    return this.vendorService.remove(id);
  }
}
