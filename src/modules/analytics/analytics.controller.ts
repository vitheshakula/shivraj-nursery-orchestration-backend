import {
  Controller,
  DefaultValuePipe,
  Get,
  ParseIntPipe,
  Query,
} from "@nestjs/common";
import { Role } from "@prisma/client";
import { AnalyticsService } from "./analytics.service";
import { Roles } from "../auth/decorators/roles.decorator";

@Controller("analytics")
@Roles(Role.ADMIN, Role.MANAGER)
export class AnalyticsController {
  constructor(private readonly analyticsService: AnalyticsService) {}

  @Get("monthly-sales")
  async getMonthlySales() {
    return this.analyticsService.getMonthlySales();
  }

  @Get("dashboard")
  async getDashboard() {
    return this.analyticsService.getDashboardSummary();
  }

  // Period totals by ledger-event date in Asia/Kolkata: ?period=today|yesterday|this-week|this-month,
  // or ?from=YYYY-MM-DD&to=YYYY-MM-DD (both days inclusive).
  @Get("financial-summary")
  async getFinancialSummary(
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    return this.analyticsService.getFinancialSummary({ period, from, to });
  }

  @Get("top-plants")
  async getTopPlants(
    @Query("limit", new DefaultValuePipe(100), ParseIntPipe) limit: number,
  ) {
    return this.analyticsService.getTopPlants(limit);
  }

  @Get("vendors")
  async getVendorPerformance() {
    return this.analyticsService.getVendorPerformance();
  }

  @Get("operational-report")
  async getOperationalReport() {
    return this.analyticsService.getOperationalReport();
  }

  @Get("insights")
  async getOperationalInsights(
    @Query("days", new DefaultValuePipe(7), ParseIntPipe) days: number,
    @Query("lowStockThreshold", new DefaultValuePipe(5), ParseIntPipe)
    lowStockThreshold: number,
    @Query("largeBalanceThreshold", new DefaultValuePipe(1000), ParseIntPipe)
    largeBalanceThreshold: number,
  ) {
    return this.analyticsService.getOperationalInsights(
      days,
      lowStockThreshold,
      largeBalanceThreshold,
    );
  }
}
