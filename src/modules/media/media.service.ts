import {
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../../config/prisma.service";
import { CreateMediaUploadDto } from "./dto/create-media-upload.dto";
import { FinalizeMediaDto } from "./dto/finalize-media.dto";
import { UpdateMediaDto } from "./dto/update-media.dto";
import { MediaStorageService } from "./media-storage.service";

const adminMediaSelect = {
  id: true,
  url: true,
  altText: true,
  caption: true,
  mimeType: true,
  width: true,
  height: true,
  storageKey: true,
  createdAt: true,
  updatedAt: true,
} as const;

const mediaWithReferenceCountsSelect = {
  ...adminMediaSelect,
  _count: {
    select: {
      publicPlantProfiles: true,
      products: true,
      gardeningServices: true,
      galleryItems: true,
    },
  },
} as const;

@Injectable()
export class MediaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: MediaStorageService,
  ) {}

  requestUpload(dto: CreateMediaUploadDto) {
    return this.storage.createPresignedUpload(dto.contentType, dto.size);
  }

  async finalize(dto: FinalizeMediaDto) {
    this.storage.assertOwnedObjectKey(dto.objectKey);
    const object = await this.storage.inspectObject(dto.objectKey);
    const duplicate = await this.prisma.mediaAsset.findUnique({
      where: { storageKey: dto.objectKey },
      select: { id: true },
    });
    if (duplicate) {
      throw new ConflictException("Media object is already registered");
    }

    try {
      return await this.prisma.mediaAsset.create({
        data: {
          storageKey: dto.objectKey,
          url: this.storage.buildCanonicalUrl(dto.objectKey),
          altText: dto.altText.trim(),
          caption: dto.caption?.trim() || null,
          mimeType: object.contentType,
          width: dto.width,
          height: dto.height,
        },
        select: adminMediaSelect,
      });
    } catch (error) {
      if (this.isPrismaError(error, "P2002")) {
        throw new ConflictException("Media object is already registered");
      }
      throw error;
    }
  }

  list() {
    return this.prisma.mediaAsset.findMany({
      select: adminMediaSelect,
      orderBy: { createdAt: "desc" },
    });
  }

  async findOne(id: string) {
    const media = await this.prisma.mediaAsset.findUnique({
      where: { id },
      select: adminMediaSelect,
    });
    if (!media) throw new NotFoundException("Media asset not found");
    return media;
  }

  async update(id: string, dto: UpdateMediaDto) {
    await this.findOne(id);
    return this.prisma.mediaAsset.update({
      where: { id },
      data: {
        ...(dto.altText === undefined ? {} : { altText: dto.altText.trim() }),
        ...(dto.caption === undefined
          ? {}
          : { caption: dto.caption?.trim() || null }),
        ...(dto.width === undefined ? {} : { width: dto.width }),
        ...(dto.height === undefined ? {} : { height: dto.height }),
      },
      select: adminMediaSelect,
    });
  }

  async delete(id: string) {
    const media = await this.prisma.mediaAsset.findUnique({
      where: { id },
      select: mediaWithReferenceCountsSelect,
    });
    if (!media) throw new NotFoundException("Media asset not found");

    const references = media._count;
    if (
      references.publicPlantProfiles > 0 ||
      references.products > 0 ||
      references.gardeningServices > 0 ||
      references.galleryItems > 0
    ) {
      throw new ConflictException("Referenced media asset cannot be deleted");
    }

    try {
      await this.prisma.mediaAsset.delete({ where: { id } });
    } catch (error) {
      if (this.isPrismaError(error, "P2003")) {
        throw new ConflictException("Referenced media asset cannot be deleted");
      }
      throw error;
    }

    // Database-first deletion prevents a failed database delete from leaving a
    // retained row whose managed object was already removed. A storage failure
    // after this point leaves an unreferenced orphan for lifecycle cleanup.
    if (media.storageKey) {
      await this.storage.deleteObject(media.storageKey);
    }
    return { id, deleted: true };
  }

  private isPrismaError(error: unknown, code: string) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === code
    );
  }
}
