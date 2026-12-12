import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { PrismaService } from "../../config/prisma.service";
import { mapMoney } from "../../common/money/money";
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
import { ReplaceHeroSlidesDto } from "./dto/replace-hero-slides.dto";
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

// Admin-only prices leave the service as JSON numbers (null stays null).
const mapPlantProfile = <
  T extends { plant: { vendorPrice: Prisma.Decimal; retailPrice: Prisma.Decimal | null } },
>(
  profile: T,
) => ({ ...profile, plant: mapMoney(profile.plant, "vendorPrice", "retailPrice") });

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

const publicHeroSlideSelect = {
  id: true,
  focalX: true,
  focalY: true,
  mediaAsset: {
    select: {
      url: true,
      altText: true,
      caption: true,
      width: true,
      height: true,
    },
  },
} as const;

// createdAt and id break ties, so equal positions never swap between requests.
const heroSlideOrder: Prisma.HeroSlideOrderByWithRelationInput[] = [
  { sortOrder: "asc" },
  { createdAt: "asc" },
  { id: "asc" },
];

const adminHeroSlideSelect = {
  id: true,
  mediaAssetId: true,
  sortOrder: true,
  enabled: true,
  focalX: true,
  focalY: true,
  mediaAsset: { select: { url: true, altText: true, caption: true } },
} as const;

// A floor, not a judgement of quality: rejects blanks, file names and filler words.
const FILLER_ALT_WORDS = new Set(
  "at dsc image img photo photograph pic picture placeholder screenshot test untitled whatsapp".split(" "),
);

function isMeaningfulAltText(altText: string | null | undefined) {
  const text = altText?.trim() ?? "";
  if (/\.(jpe?g|png|webp|heic)$/i.test(text)) return false;
  const words = text.toLowerCase().match(/\p{L}[\p{L}\p{M}]+/gu) ?? [];
  return words.some((word) => !FILLER_ALT_WORDS.has(word));
}

// What an editor must not overwrite unseen: which photos, in what order, shown how.
// Slide ids and timestamps change on every publish, and media text is edited
// elsewhere, so none of them are inputs.
function heroRevision(
  slides: { mediaAssetId: string; enabled: boolean; focalX: number; focalY: number }[],
) {
  const configuration = slides.map((s) => [s.mediaAssetId, s.enabled, s.focalX, s.focalY]);
  return createHash("sha256").update(JSON.stringify(configuration)).digest("hex");
}

// Public lists are bounded so one request cannot read an unlimited table. Far above the nursery's catalogue
// size; if it is ever reached, the website needs real pagination rather than a larger number.
export const PUBLIC_LIST_LIMIT = 500;

@Injectable()
export class ContentService {
  constructor(private readonly prisma: PrismaService) {}

  listPublicPlants() {
    return this.prisma.publicPlantProfile.findMany({
      where: { published: true },
      select: publicPlantSelect,
      orderBy: [{ featured: "desc" }, { plant: { name: "asc" } }],
      take: PUBLIC_LIST_LIMIT,
    });
  }

  listPublicProducts() {
    return this.prisma.product.findMany({
      where: { published: true },
      select: publicProductSelect,
      orderBy: [{ featured: "desc" }, { name: "asc" }],
      take: PUBLIC_LIST_LIMIT,
    });
  }

  listPublicGardeningServices() {
    return this.prisma.gardeningService.findMany({
      where: { published: true },
      select: publicGardeningServiceSelect,
      orderBy: [{ featured: "desc" }, { name: "asc" }],
      take: PUBLIC_LIST_LIMIT,
    });
  }

  async listPublicHeroSlides() {
    const slides = await this.prisma.heroSlide.findMany({
      where: { enabled: true },
      select: publicHeroSlideSelect,
      orderBy: heroSlideOrder,
    });

    // An unusable URL drops that one slide, not the whole carousel.
    return slides
      .filter((slide) => /^https?:\/\//i.test(slide.mediaAsset.url))
      .map(({ id, focalX, focalY, mediaAsset }) => ({
        id,
        imageUrl: mediaAsset.url,
        alt: mediaAsset.altText,
        caption: mediaAsset.caption,
        width: mediaAsset.width,
        height: mediaAsset.height,
        focalPoint: { x: focalX, y: focalY },
      }));
  }

  // An object rather than a bare array, so fields can be added without breaking clients.
  async listHeroSlides(client: Prisma.TransactionClient = this.prisma) {
    const slides = await client.heroSlide.findMany({
      select: adminHeroSlideSelect,
      orderBy: heroSlideOrder,
    });
    return {
      revision: heroRevision(slides),
      slides: slides.map(({ focalX, focalY, mediaAsset, ...slide }) => ({
        ...slide,
        imageUrl: mediaAsset.url,
        alt: mediaAsset.altText,
        caption: mediaAsset.caption,
        focalPoint: { x: focalX, y: focalY },
      })),
    };
  }

  /** Publishes the complete carousel: all of it is applied, or none of it. */
  async replaceHeroSlides({ revision, slides }: ReplaceHeroSlidesDto) {
    return this.prisma.$transaction(async (tx) => {
      // One publish at a time. Without this, two replacements can merge,
      // because neither can delete the other's uncommitted rows.
      await tx.$queryRaw`
        WITH publish_lock AS MATERIALIZED (
          SELECT pg_advisory_xact_lock(hashtextextended('hero-slides', 0))
        )
        SELECT 1 AS "locked"
        FROM publish_lock
      `;

      // Read after the lock, so it includes any publish this one waited for.
      const current = await this.listHeroSlides(tx);
      if (current.revision !== revision) {
        throw new ConflictException(
          "The carousel has changed since it was loaded. Reload it before publishing.",
        );
      }

      const media = await tx.mediaAsset.findMany({
        where: { id: { in: slides.map((slide) => slide.mediaAssetId) } },
        select: { id: true, altText: true },
      });
      const altById = new Map(media.map((asset) => [asset.id, asset.altText]));

      slides.forEach(({ mediaAssetId, enabled }, index) => {
        if (!altById.has(mediaAssetId)) {
          throw new NotFoundException(`Media asset not found for slide ${index + 1}`);
        }
        if (enabled && !isMeaningfulAltText(altById.get(mediaAssetId))) {
          throw new BadRequestException(
            `Enabled slide ${index + 1} needs descriptive alternative text on its media asset`,
          );
        }
      });

      await tx.heroSlide.deleteMany();
      await tx.heroSlide.createMany({
        data: slides.map(({ mediaAssetId, enabled, focalPoint }, sortOrder) => ({
          mediaAssetId,
          sortOrder,
          enabled: enabled ?? false,
          focalX: focalPoint?.x ?? 0.5,
          focalY: focalPoint?.y ?? 0.5,
        })),
      });

      return this.listHeroSlides(tx);
    },
    // The revision check relies on each statement seeing the latest commit.
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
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
      take: query.limit ?? PUBLIC_LIST_LIMIT,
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

  async listPublicPlantProfiles() {
    const profiles = await this.prisma.publicPlantProfile.findMany({
      select: adminPlantProfileSelect,
      orderBy: [
        { published: "desc" },
        { featured: "desc" },
        { plant: { name: "asc" } },
      ],
    });
    return profiles.map(mapPlantProfile);
  }

  async findPublicPlantProfile(id: string) {
    const profile = await this.prisma.publicPlantProfile.findUnique({
      where: { id },
      select: adminPlantProfileSelect,
    });
    if (!profile) throw new NotFoundException("Public plant profile not found");
    return mapPlantProfile(profile);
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
      return mapPlantProfile(
        await this.prisma.publicPlantProfile.create({
          data: {
            ...profileData,
            publishedAt: dto.published ? new Date() : null,
            media: { connect: mediaAssetIds.map((id) => ({ id })) },
          },
          select: adminPlantProfileSelect,
        }),
      );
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
      return mapPlantProfile(
        await this.prisma.publicPlantProfile.update({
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
        }),
      );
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
