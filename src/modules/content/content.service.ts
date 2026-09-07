import { Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../../config/prisma.service";
import { CreatePublicPlantProfileDto } from "./dto/create-public-plant-profile.dto";
import { UpdatePublicPlantProfileDto } from "./dto/update-public-plant-profile.dto";
import { CreateGalleryItemDto } from "./dto/create-gallery-item.dto";
import { ListPublicGalleryDto } from "./dto/list-public-gallery.dto";
import { UpdateGalleryItemDto } from "./dto/update-gallery-item.dto";
import {
  PRISMA_TO_PUBLIC_GALLERY_CATEGORY,
  PUBLIC_TO_PRISMA_GALLERY_CATEGORY,
} from "./gallery-category";

const publicPlantSelect = {
  slug: true,
  botanicalName: true,
  shortDescription: true,
  description: true,
  careInformation: true,
  featured: true,
  retailVisible: true,
  bulkVisible: true,
  availabilityLabel: true,
  seoTitle: true,
  seoDescription: true,
  publishedAt: true,
  plant: {
    select: {
      name: true,
      category: { select: { id: true, name: true } },
    },
  },
  media: {
    select: {
      id: true,
      url: true,
      altText: true,
      caption: true,
      width: true,
      height: true,
    },
  },
} as const;

const publicProductSelect = {
  slug: true,
  name: true,
  shortDescription: true,
  description: true,
  type: true,
  availabilityLabel: true,
  featured: true,
  media: {
    select: {
      id: true,
      url: true,
      altText: true,
      caption: true,
      width: true,
      height: true,
    },
  },
} as const;

const publicGardeningServiceSelect = {
  slug: true,
  name: true,
  shortDescription: true,
  description: true,
  featured: true,
  media: {
    select: {
      id: true,
      url: true,
      altText: true,
      caption: true,
      width: true,
      height: true,
    },
  },
} as const;

const publicGalleryItemSelect = {
  id: true,
  title: true,
  category: true,
  featured: true,
  mediaAsset: {
    select: {
      id: true,
      url: true,
      altText: true,
      caption: true,
      width: true,
      height: true,
    },
  },
} as const;

const adminGalleryItemSelect = {
  id: true,
  title: true,
  category: true,
  featured: true,
  published: true,
  publishedAt: true,
  mediaAssetId: true,
  mediaAsset: {
    select: {
      id: true,
      url: true,
      altText: true,
      caption: true,
      mimeType: true,
      width: true,
      height: true,
      createdAt: true,
      updatedAt: true,
    },
  },
  createdAt: true,
  updatedAt: true,
} as const;

@Injectable()
export class ContentService {
  constructor(private readonly prisma: PrismaService) {}

  listPublicPlants() {
    return this.prisma.publicPlantProfile.findMany({
      where: { published: true },
      select: publicPlantSelect,
      orderBy: [{ featured: "desc" }, { plant: { name: "asc" } }],
    });
  }

  listPublicProducts() {
    return this.prisma.product.findMany({
      where: { published: true },
      select: publicProductSelect,
      orderBy: [{ featured: "desc" }, { name: "asc" }],
    });
  }

  listPublicGardeningServices() {
    return this.prisma.gardeningService.findMany({
      where: { published: true },
      select: publicGardeningServiceSelect,
      orderBy: [{ featured: "desc" }, { name: "asc" }],
    });
  }

  async listPublicGallery(query: ListPublicGalleryDto) {
    const items = await this.prisma.galleryItem.findMany({
      where: {
        published: true,
        ...(query.category
          ? { category: PUBLIC_TO_PRISMA_GALLERY_CATEGORY[query.category] }
          : {}),
        ...(query.featured === undefined
          ? {}
          : { featured: query.featured }),
      },
      select: publicGalleryItemSelect,
      orderBy: [
        { featured: "desc" },
        { category: "asc" },
        { title: "asc" },
      ],
      ...(query.limit === undefined ? {} : { take: query.limit }),
    });

    return items.map((item) => ({
      id: item.id,
      title: item.title,
      category: PRISMA_TO_PUBLIC_GALLERY_CATEGORY[item.category],
      featured: item.featured,
      mediaAsset: item.mediaAsset,
    }));
  }

  async findPublicPlant(slug: string) {
    const profile = await this.prisma.publicPlantProfile.findFirst({
      where: { slug, published: true },
      select: publicPlantSelect,
    });
    if (!profile) {
      throw new NotFoundException("Plant not found");
    }
    return profile;
  }

  listPublicCategories() {
    return this.prisma.category.findMany({
      where: {
        plants: { some: { publicProfile: { is: { published: true } } } },
      },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
  }

  async createPublicPlantProfile(dto: CreatePublicPlantProfileDto) {
    const plant = await this.prisma.plant.findUnique({
      where: { id: dto.plantId },
    });
    if (!plant) {
      throw new NotFoundException("Plant not found");
    }
    return this.prisma.publicPlantProfile.create({
      data: {
        ...dto,
        publishedAt: dto.published ? new Date() : null,
      },
    });
  }

  async updatePublicPlantProfile(id: string, dto: UpdatePublicPlantProfileDto) {
    const existing = await this.prisma.publicPlantProfile.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException("Public plant profile not found");
    }
    return this.prisma.publicPlantProfile.update({
      where: { id },
      data: {
        ...dto,
        ...(dto.published === undefined
          ? {}
          : {
              publishedAt: dto.published
                ? (existing.publishedAt ?? new Date())
                : null,
            }),
      },
    });
  }

  async createGalleryItem(dto: CreateGalleryItemDto) {
    await this.assertMediaAssetExists(dto.mediaAssetId);

    const published = dto.published ?? false;
    return this.prisma.galleryItem.create({
      data: {
        title: dto.title.trim(),
        category: dto.category,
        mediaAssetId: dto.mediaAssetId,
        featured: dto.featured ?? false,
        published,
        publishedAt: published ? new Date() : null,
      },
      select: adminGalleryItemSelect,
    });
  }

  listGalleryItems() {
    return this.prisma.galleryItem.findMany({
      select: adminGalleryItemSelect,
      orderBy: [
        { featured: "desc" },
        { category: "asc" },
        { title: "asc" },
      ],
    });
  }

  async findGalleryItem(id: string) {
    const item = await this.prisma.galleryItem.findUnique({
      where: { id },
      select: adminGalleryItemSelect,
    });
    if (!item) {
      throw new NotFoundException("Gallery item not found");
    }
    return item;
  }

  async updateGalleryItem(id: string, dto: UpdateGalleryItemDto) {
    const existing = await this.findGalleryItem(id);
    if (dto.mediaAssetId !== undefined) {
      await this.assertMediaAssetExists(dto.mediaAssetId);
    }

    return this.prisma.galleryItem.update({
      where: { id },
      data: {
        ...(dto.title === undefined ? {} : { title: dto.title.trim() }),
        ...(dto.category === undefined ? {} : { category: dto.category }),
        ...(dto.mediaAssetId === undefined
          ? {}
          : { mediaAssetId: dto.mediaAssetId }),
        ...(dto.featured === undefined ? {} : { featured: dto.featured }),
        ...(dto.published === undefined
          ? {}
          : {
              published: dto.published,
              publishedAt: dto.published
                ? (existing.publishedAt ?? new Date())
                : null,
            }),
      },
      select: adminGalleryItemSelect,
    });
  }

  async deleteGalleryItem(id: string) {
    await this.findGalleryItem(id);
    await this.prisma.galleryItem.delete({ where: { id } });
    return { id, deleted: true };
  }

  private async assertMediaAssetExists(id: string) {
    const mediaAsset = await this.prisma.mediaAsset.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!mediaAsset) {
      throw new NotFoundException("Media asset not found");
    }
  }
}
