import {
  Body,
  Controller,
  DefaultValuePipe,
  Delete,
  Get,
  Param,
  Patch,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
} from "@nestjs/common";
import { CreatePlantDto } from "./dto/create-plant.dto";
import { AdjustStockDto } from "./dto/adjust-stock.dto";
import { StockCountDto } from "./dto/stock-count.dto";
import { PlantsService } from "./plants.service";
import { Role } from "@prisma/client";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { UpdatePlantDto } from "./dto/update-plant.dto";

@Controller("plants")
export class PlantsController {
  constructor(private readonly plantsService: PlantsService) {}

  @Post()
  @Roles(Role.ADMIN, Role.MANAGER)
  async create(
    @Body() createPlantDto: CreatePlantDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.plantsService.create(createPlantDto, actor.id);
  }

  @Get()
  @Roles(Role.ADMIN, Role.MANAGER, Role.STAFF)
  async findAll(
    @Query("page", new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query("limit", new DefaultValuePipe(10), ParseIntPipe) limit: number,
  ) {
    return this.plantsService.findAll(page, limit);
  }

  @Get("stock/summary")
  @Roles(Role.ADMIN, Role.MANAGER, Role.STAFF)
  async getStockSummary() {
    return this.plantsService.getStockSummary();
  }

  @Get("stock/low")
  @Roles(Role.ADMIN, Role.MANAGER, Role.STAFF)
  async getLowStockItems(
    @Query("threshold", new DefaultValuePipe(5), ParseIntPipe)
    threshold: number,
  ) {
    return this.plantsService.getLowStockItems(threshold);
  }

  @Get("movements/history")
  @Roles(Role.ADMIN, Role.MANAGER)
  async getMovementHistory(
    @Query("itemId") itemId?: string,
    @Query("limit", new DefaultValuePipe(100), ParseIntPipe) limit?: number,
  ) {
    return this.plantsService.getMovementHistory(itemId, limit);
  }

  @Get("movements/daily-flow")
  @Roles(Role.ADMIN, Role.MANAGER)
  async getDailyInventoryFlow() {
    return this.plantsService.getDailyInventoryFlow();
  }

  @Get(":id")
  @Roles(Role.ADMIN, Role.MANAGER, Role.STAFF)
  async findOne(@Param("id") id: string) {
    return this.plantsService.findOne(id);
  }

  @Patch(":id/stock-adjustment")
  @Roles(Role.ADMIN, Role.MANAGER)
  async adjustStock(
    @Param("id") id: string,
    @Body() dto: AdjustStockDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.plantsService.adjustStock(id, dto, actor.id);
  }

  @Post(":id/stock-count")
  @Roles(Role.ADMIN, Role.MANAGER)
  async stockCount(
    @Param("id") id: string,
    @Body() dto: StockCountDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.plantsService.stockCount(id, dto, actor.id);
  }

  @Patch(":id")
  @Roles(Role.ADMIN, Role.MANAGER)
  async update(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: UpdatePlantDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.plantsService.update(id, dto, actor.id);
  }

  @Delete(":id")
  @Roles(Role.ADMIN, Role.MANAGER)
  async delete(@Param("id", ParseUUIDPipe) id: string) {
    return this.plantsService.delete(id);
  }
}
