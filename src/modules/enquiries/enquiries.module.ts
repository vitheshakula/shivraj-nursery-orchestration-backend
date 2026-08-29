import { Module } from "@nestjs/common";
import { PrismaModule } from "../../config/prisma.module";
import { AdminEnquiriesController } from "./admin-enquiries.controller";
import { EnquiriesService } from "./enquiries.service";
import { PublicEnquiriesController } from "./public-enquiries.controller";

@Module({
  imports: [PrismaModule],
  controllers: [PublicEnquiriesController, AdminEnquiriesController],
  providers: [EnquiriesService],
})
export class EnquiriesModule {}
