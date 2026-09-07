import { Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../../config/prisma.service";
import { CreatePublicPlantProfileDto } from "./dto/create-public-plant-profile.dto";
import { UpdatePublicPlantProfileDto } from "./dto/update-public-plant-profile.dto";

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
}
