import {
  Controller,
  DefaultValuePipe,
  Get,
  ParseIntPipe,
  Query,
} from "@nestjs/common";
import { Role } from "@prisma/client";
import { Roles } from "../auth/decorators/roles.decorator";
import { ReconciliationService } from "./reconciliation.service";

@Controller("reconciliation")
@Roles(Role.ADMIN, Role.MANAGER)
export class ReconciliationController {
  constructor(private readonly reconciliationService: ReconciliationService) {}

  @Get("summary")
  async getSummary() {
    return this.reconciliationService.getSummary();
  }

  @Get("stock")
  async getStockReconciliation() {
    return this.reconciliationService.getStockReconciliation();
  }

  @Get("balances")
  async getBalanceReconciliation() {
    return this.reconciliationService.getBalanceReconciliation();
  }

  @Get("adjustments")
  async getAdjustmentHistory(
    @Query("limit", new DefaultValuePipe(100), ParseIntPipe) limit: number,
  ) {
    return this.reconciliationService.getAdjustmentHistory(limit);
  }
}
