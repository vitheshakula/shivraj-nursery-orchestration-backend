import { Module } from "@nestjs/common";
import { PrismaModule } from "../../config/prisma.module";
import { VendorController } from "./vendor.controller";
import { VendorService } from "./vendor.service";
import { VendorFinanceService } from "./vendor-finance.service";

@Module({
  imports: [PrismaModule],
  controllers: [VendorController],
  providers: [VendorService, VendorFinanceService],
})
export class VendorsModule {}
