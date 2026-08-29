import { Body, Controller, Param, Patch, Post } from "@nestjs/common";
import { Role } from "@prisma/client";
import { Roles } from "../auth/decorators/roles.decorator";
import { ContentService } from "./content.service";
import { CreatePublicPlantProfileDto } from "./dto/create-public-plant-profile.dto";
import { UpdatePublicPlantProfileDto } from "./dto/update-public-plant-profile.dto";

@Controller("admin/content")
@Roles(Role.ADMIN, Role.MANAGER)
export class ContentAdminController {
  constructor(private readonly contentService: ContentService) {}

  @Post("public-plant-profiles")
  createProfile(@Body() dto: CreatePublicPlantProfileDto) {
    return this.contentService.createPublicPlantProfile(dto);
  }

  @Patch("public-plant-profiles/:id")
  updateProfile(
    @Param("id") id: string,
    @Body() dto: UpdatePublicPlantProfileDto,
  ) {
    return this.contentService.updatePublicPlantProfile(id, dto);
  }
}
