import { Module } from "@nestjs/common";
import { PrismaModule } from "../../config/prisma.module";
import { ContentAdminController } from "./content-admin.controller";
import { ContentService } from "./content.service";
import { PublicContentController } from "./public-content.controller";

@Module({
  imports: [PrismaModule],
  controllers: [PublicContentController, ContentAdminController],
  providers: [ContentService],
})
export class ContentModule {}
