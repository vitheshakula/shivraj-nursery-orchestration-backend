import {
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../config/prisma.service";
import { CreateGardeningServiceDto } from "./dto/create-gardening-service.dto";
import { CreatePublicPlantProfileDto } from "./dto/create-public-plant-profile.dto";
import { CreateProductDto } from "./dto/create-product.dto";
import { UpdatePublicPlantProfileDto } from "./dto/update-public-plant-profile.dto";
import { UpdateGardeningServiceDto } from "./dto/update-gardening-service.dto";
import { UpdateProductDto } from "./dto/update-product.dto";
import { UpsertSiteSettingsDto } from "./dto/upsert-site-settings.dto";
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

const contentMediaSelect = {
  id: true,
  url: true,
  altText: true,
  caption: true,
  mimeType: true,
  width: true,
  height: true,
} as const;

const adminPlantProfileSelect = {
  id: true,
  plantId: true,
  slug: true,
  botanicalName: true,
  shortDescription: true,
  description: true,
  careInformation: true,
  featured: true,
  published: true,
  retailVisible: true,
  bulkVisible: true,
  availabilityLabel: true,
  seoTitle: true,
  seoDescription: true,
  publishedAt: true,
  createdAt: true,
  updatedAt: true,
  plant: {
    select: {
      id: true,
      name: true,
      categoryId: true,
      vendorPrice: true,
      retailPrice: true,
      category: { select: { id: true, name: true } },
    },
  },
  media: { select: contentMediaSelect },
} as const;

const adminProductSelect = {
  id: true,
  slug: true,
  name: true,
  shortDescription: true,
  description: true,
  type: true,
  availabilityLabel: true,
  featured: true,
  published: true,
  publishedAt: true,
  createdAt: true,
  updatedAt: true,
  media: { select: contentMediaSelect },
} as const;

const adminGardeningServiceSelect = {
  id: true,
  slug: true,
  name: true,
  shortDescription: true,
  description: true,
  featured: true,
  published: true,
  publishedAt: true,
  createdAt: true,
  updatedAt: true,
  media: { select: contentMediaSelect },
} as const;

const publicSiteSettingsSelect = {
  siteName: true,
  tagline: true,
  phone: true,
  email: true,
  address: true,
  seoTitle: true,
  seoDescription: true,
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

  getPublicSiteSettings() {
    return this.prisma.siteSettings.findUnique({
      where: { id: "default" },
      select: publicSiteSettingsSelect,
    });
  }

  listPublicPlantProfiles() {
    return this.prisma.publicPlantProfile.findMany({
      select: adminPlantProfileSelect,
      orderBy: [
        { published: "desc" },
        { featured: "desc" },
        { plant: { name: "asc" } },
      ],
    });
  }

  async findPublicPlantProfile(id: string) {
    const profile = await this.prisma.publicPlantProfile.findUnique({
      where: { id },
      select: adminPlantProfileSelect,
    });
    if (!profile) throw new NotFoundException("Public plant profile not found");
    return profile;
  }

  async createPublicPlantProfile(dto: CreatePublicPlantProfileDto) {
    const plant = await this.prisma.plant.findUnique({
      where: { id: dto.plantId },
    });
    if (!plant) {
      throw new NotFoundException("Plant not found");
    }
    const { mediaAssetIds = [], ...profileData } = dto;
    await this.assertMediaAssetsExist(mediaAssetIds);
    try {
      return await this.prisma.publicPlantProfile.create({
        data: {
          ...profileData,
          publishedAt: dto.published ? new Date() : null,
          media: { connect: mediaAssetIds.map((id) => ({ id })) },
        },
        select: adminPlantProfileSelect,
      });
    } catch (error) {
      this.throwContentConflict(error, "Plant profile slug or plant is already in use");
      throw error;
    }
  }

  async updatePublicPlantProfile(id: string, dto: UpdatePublicPlantProfileDto) {
    const existing = await this.findPublicPlantProfile(id);
    const { mediaAssetIds, ...profileData } = dto;
    if (mediaAssetIds !== undefined) await this.assertMediaAssetsExist(mediaAssetIds);
    try {
      return await this.prisma.publicPlantProfile.update({
        where: { id },
        data: {
          ...profileData,
          ...(mediaAssetIds === undefined
            ? {}
            : { media: { set: mediaAssetIds.map((mediaId) => ({ id: mediaId })) } }),
          ...(dto.published === undefined
            ? {}
            : {
                publishedAt: dto.published
                  ? (existing.publishedAt ?? new Date())
                  : null,
              }),
        },
        select: adminPlantProfileSelect,
      });
    } catch (error) {
      this.throwContentConflict(error, "Plant profile slug is already in use");
      throw error;
    }
  }

  async deletePublicPlantProfile(id: string) {
    await this.findPublicPlantProfile(id);
    await this.prisma.publicPlantProfile.delete({ where: { id } });
    return { id, deleted: true };
  }

  listProducts() {
    return this.prisma.product.findMany({
      select: adminProductSelect,
      orderBy: [{ featured: "desc" }, { name: "asc" }],
    });
  }

  async findProduct(id: string) {
    const product = await this.prisma.product.findUnique({
      where: { id },
      select: adminProductSelect,
    });
    if (!product) throw new NotFoundException("Product not found");
    return product;
  }

  async createProduct(dto: CreateProductDto) {
    const { mediaAssetIds = [], published = false, ...productData } = dto;
    await this.assertMediaAssetsExist(mediaAssetIds);
    try {
      return await this.prisma.product.create({
        data: {
          ...productData,
          featured: dto.featured ?? false,
          published,
          publishedAt: published ? new Date() : null,
          media: { connect: mediaAssetIds.map((id) => ({ id })) },
        },
        select: adminProductSelect,
      });
    } catch (error) {
      this.throwContentConflict(error, "Product slug is already in use");
      throw error;
    }
  }

  async updateProduct(id: string, dto: UpdateProductDto) {
    const existing = await this.findProduct(id);
    const { mediaAssetIds, ...productData } = dto;
    if (mediaAssetIds !== undefined) await this.assertMediaAssetsExist(mediaAssetIds);
    try {
      return await this.prisma.product.update({
        where: { id },
        data: {
          ...productData,
          ...(mediaAssetIds === undefined
            ? {}
            : { media: { set: mediaAssetIds.map((mediaId) => ({ id: mediaId })) } }),
          ...(dto.published === undefined
            ? {}
            : {
                publishedAt: dto.published
                  ? (existing.publishedAt ?? new Date())
                  : null,
              }),
        },
        select: adminProductSelect,
      });
    } catch (error) {
      this.throwContentConflict(error, "Product slug is already in use");
      throw error;
    }
  }

  async deleteProduct(id: string) {
    await this.findProduct(id);
    await this.prisma.product.delete({ where: { id } });
    return { id, deleted: true };
  }

  listGardeningServices() {
    return this.prisma.gardeningService.findMany({
      select: adminGardeningServiceSelect,
      orderBy: [{ featured: "desc" }, { name: "asc" }],
    });
  }

  async findGardeningService(id: string) {
    const service = await this.prisma.gardeningService.findUnique({
      where: { id },
      select: adminGardeningServiceSelect,
    });
    if (!service) throw new NotFoundException("Gardening service not found");
    return service;
  }

  async createGardeningService(dto: CreateGardeningServiceDto) {
    const { mediaAssetIds = [], published = false, ...serviceData } = dto;
    await this.assertMediaAssetsExist(mediaAssetIds);
    try {
      return await this.prisma.gardeningService.create({
        data: {
          ...serviceData,
          featured: dto.featured ?? false,
          published,
          publishedAt: published ? new Date() : null,
          media: { connect: mediaAssetIds.map((id) => ({ id })) },
        },
        select: adminGardeningServiceSelect,
      });
    } catch (error) {
      this.throwContentConflict(error, "Gardening service slug is already in use");
      throw error;
    }
  }

  async updateGardeningService(id: string, dto: UpdateGardeningServiceDto) {
    const existing = await this.findGardeningService(id);
    const { mediaAssetIds, ...serviceData } = dto;
    if (mediaAssetIds !== undefined) await this.assertMediaAssetsExist(mediaAssetIds);
    try {
      return await this.prisma.gardeningService.update({
        where: { id },
        data: {
          ...serviceData,
          ...(mediaAssetIds === undefined
            ? {}
            : { media: { set: mediaAssetIds.map((mediaId) => ({ id: mediaId })) } }),
          ...(dto.published === undefined
            ? {}
            : {
                publishedAt: dto.published
                  ? (existing.publishedAt ?? new Date())
                  : null,
              }),
        },
        select: adminGardeningServiceSelect,
      });
    } catch (error) {
      this.throwContentConflict(error, "Gardening service slug is already in use");
      throw error;
    }
  }

  async deleteGardeningService(id: string) {
    await this.findGardeningService(id);
    await this.prisma.gardeningService.delete({ where: { id } });
    return { id, deleted: true };
  }

  getSiteSettings() {
    return this.prisma.siteSettings.findUnique({ where: { id: "default" } });
  }

  upsertSiteSettings(dto: UpsertSiteSettingsDto) {
    const data = {
      siteName: dto.siteName.trim(),
      tagline: dto.tagline?.trim() || null,
      phone: dto.phone?.trim() || null,
      email: dto.email?.trim().toLowerCase() || null,
      address: dto.address?.trim() || null,
      seoTitle: dto.seoTitle?.trim() || null,
      seoDescription: dto.seoDescription?.trim() || null,
    };
    return this.prisma.siteSettings.upsert({
      where: { id: "default" },
      create: { id: "default", ...data },
      update: data,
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

  private async assertMediaAssetsExist(ids: string[]) {
    if (ids.length === 0) return;
    const count = await this.prisma.mediaAsset.count({
      where: { id: { in: ids } },
    });
    if (count !== ids.length) {
      throw new NotFoundException("One or more media assets were not found");
    }
  }

  private throwContentConflict(error: unknown, message: string) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new ConflictException(message);
    }
  }
}
