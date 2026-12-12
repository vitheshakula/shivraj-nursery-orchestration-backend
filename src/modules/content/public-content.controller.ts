import { Controller, Get, Param, Query } from "@nestjs/common";
import { Public } from "../../common/decorators/public.decorator";
import { ContentService } from "./content.service";
import { ListPublicGalleryDto } from "./dto/list-public-gallery.dto";

@Controller("public")
@Public()
export class PublicContentController {
  constructor(private readonly contentService: ContentService) {}

  @Get("plants")
  listPlants() {
    return this.contentService.listPublicPlants();
  }

  @Get("plants/:slug")
  findPlant(@Param("slug") slug: string) {
    return this.contentService.findPublicPlant(slug);
  }

  @Get("categories")
  listCategories() {
    return this.contentService.listPublicCategories();
  }

  @Get("products")
  listProducts() {
    return this.contentService.listPublicProducts();
  }

  @Get("services")
  listServices() {
    return this.contentService.listPublicGardeningServices();
  }

  @Get("site-settings")
  getSiteSettings() {
    return this.contentService.getPublicSiteSettings();
  }

  @Get("hero-slides")
  listHeroSlides() {
    return this.contentService.listPublicHeroSlides();
  }

  @Get("gallery")
  listGallery(@Query() query: ListPublicGalleryDto) {
    return this.contentService.listPublicGallery(query);
  }
}
