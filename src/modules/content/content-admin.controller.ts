import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from "@nestjs/common";
import { Role } from "@prisma/client";
import { Roles } from "../auth/decorators/roles.decorator";
import { ContentService } from "./content.service";
import { CreateGalleryItemDto } from "./dto/create-gallery-item.dto";
import { CreatePublicPlantProfileDto } from "./dto/create-public-plant-profile.dto";
import { UpdateGalleryItemDto } from "./dto/update-gallery-item.dto";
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

  @Post("gallery")
  createGalleryItem(@Body() dto: CreateGalleryItemDto) {
    return this.contentService.createGalleryItem(dto);
  }

  @Get("gallery")
  listGalleryItems() {
    return this.contentService.listGalleryItems();
  }

  @Get("gallery/:id")
  findGalleryItem(@Param("id", ParseUUIDPipe) id: string) {
    return this.contentService.findGalleryItem(id);
  }

  @Patch("gallery/:id")
  updateGalleryItem(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: UpdateGalleryItemDto,
  ) {
    return this.contentService.updateGalleryItem(id, dto);
  }

  @Delete("gallery/:id")
  deleteGalleryItem(@Param("id", ParseUUIDPipe) id: string) {
    return this.contentService.deleteGalleryItem(id);
  }
}
