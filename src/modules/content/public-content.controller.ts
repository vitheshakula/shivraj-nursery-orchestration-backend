import { Controller, Get, Param } from "@nestjs/common";
import { Public } from "../../common/decorators/public.decorator";
import { ContentService } from "./content.service";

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
}
