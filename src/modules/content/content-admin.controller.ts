import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from "@nestjs/common";
import { Role } from "@prisma/client";
import { Roles } from "../auth/decorators/roles.decorator";
import { ContentService } from "./content.service";
import { CreateGalleryItemDto } from "./dto/create-gallery-item.dto";
import { CreateGardeningServiceDto } from "./dto/create-gardening-service.dto";
import { CreatePublicPlantProfileDto } from "./dto/create-public-plant-profile.dto";
import { CreateProductDto } from "./dto/create-product.dto";
import { ReplaceHeroSlidesDto } from "./dto/replace-hero-slides.dto";
import { UpdateGardeningServiceDto } from "./dto/update-gardening-service.dto";
import { UpdateGalleryItemDto } from "./dto/update-gallery-item.dto";
import { UpdatePublicPlantProfileDto } from "./dto/update-public-plant-profile.dto";
import { UpdateProductDto } from "./dto/update-product.dto";
import { UpsertSiteSettingsDto } from "./dto/upsert-site-settings.dto";

@Controller("admin/content")
@Roles(Role.ADMIN, Role.MANAGER)
export class ContentAdminController {
  constructor(private readonly contentService: ContentService) {}

  @Get("public-plant-profiles")
  listProfiles() {
    return this.contentService.listPublicPlantProfiles();
  }

  @Get("public-plant-profiles/:id")
  findProfile(@Param("id", ParseUUIDPipe) id: string) {
    return this.contentService.findPublicPlantProfile(id);
  }

  @Post("public-plant-profiles")
  createProfile(@Body() dto: CreatePublicPlantProfileDto) {
    return this.contentService.createPublicPlantProfile(dto);
  }

  @Patch("public-plant-profiles/:id")
  updateProfile(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: UpdatePublicPlantProfileDto,
  ) {
    return this.contentService.updatePublicPlantProfile(id, dto);
  }

  @Delete("public-plant-profiles/:id")
  deleteProfile(@Param("id", ParseUUIDPipe) id: string) {
    return this.contentService.deletePublicPlantProfile(id);
  }

  @Get("products")
  listProducts() {
    return this.contentService.listProducts();
  }

  @Get("products/:id")
  findProduct(@Param("id", ParseUUIDPipe) id: string) {
    return this.contentService.findProduct(id);
  }

  @Post("products")
  createProduct(@Body() dto: CreateProductDto) {
    return this.contentService.createProduct(dto);
  }

  @Patch("products/:id")
  updateProduct(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.contentService.updateProduct(id, dto);
  }

  @Delete("products/:id")
  deleteProduct(@Param("id", ParseUUIDPipe) id: string) {
    return this.contentService.deleteProduct(id);
  }

  @Get("services")
  listServices() {
    return this.contentService.listGardeningServices();
  }

  @Get("services/:id")
  findService(@Param("id", ParseUUIDPipe) id: string) {
    return this.contentService.findGardeningService(id);
  }

  @Post("services")
  createService(@Body() dto: CreateGardeningServiceDto) {
    return this.contentService.createGardeningService(dto);
  }

  @Patch("services/:id")
  updateService(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: UpdateGardeningServiceDto,
  ) {
    return this.contentService.updateGardeningService(id, dto);
  }

  @Delete("services/:id")
  deleteService(@Param("id", ParseUUIDPipe) id: string) {
    return this.contentService.deleteGardeningService(id);
  }

  @Get("site-settings")
  getSiteSettings() {
    return this.contentService.getSiteSettings();
  }

  @Put("site-settings")
  upsertSiteSettings(@Body() dto: UpsertSiteSettingsDto) {
    return this.contentService.upsertSiteSettings(dto);
  }

  @Get("hero-slides")
  listHeroSlides() {
    return this.contentService.listHeroSlides();
  }

  @Put("hero-slides")
  replaceHeroSlides(@Body() dto: ReplaceHeroSlidesDto) {
    return this.contentService.replaceHeroSlides(dto);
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
