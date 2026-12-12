import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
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
  // One-to-one, so it cannot appear in _count.
  heroSlide: { select: { id: true } },
} as const;

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: MediaStorageService,
  ) {}

  requestUpload(dto: CreateMediaUploadDto) {
    return this.storage.createPresignedUpload(dto.contentType, dto.size);
  }

  async finalize(dto: FinalizeMediaDto) {
    this.storage.assertOwnedObjectKey(dto.objectKey);
    // First, so a repeated completion never touches (or cleans up) an object that is already in use.
    const duplicate = await this.prisma.mediaAsset.findUnique({
      where: { storageKey: dto.objectKey },
      select: { id: true },
    });
    if (duplicate) {
      throw new ConflictException("Media object is already registered");
    }

    let object;
    try {
      object = await this.storage.inspectObject(dto.objectKey);
      await this.storage.verifyImageSignature(dto.objectKey, object.contentType);
    } catch (error) {
      // The object exists but is not an acceptable image: do not leave it orphaned in the bucket.
      if (
        error instanceof BadRequestException ||
        error instanceof UnsupportedMediaTypeException ||
        error instanceof PayloadTooLargeException
      ) {
        await this.discardRejectedObject(dto.objectKey);
      }
      throw error;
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
      references.galleryItems > 0 ||
      media.heroSlide
    ) {
      throw new ConflictException("Referenced media asset cannot be deleted");
    }

    // PostgreSQL and R2 cannot commit together. The row delete runs first inside a transaction (it holds the
    // row lock, and foreign keys refuse any late reference); the object is deleted while that transaction is
    // still open. If the storage delete fails the transaction rolls back, the row stays, and the caller gets
    // an honest error and can retry. If the commit itself fails after the object is gone, the retry is safe
    // because deleting an absent object succeeds.
    try {
      await this.prisma.$transaction(
        async (tx) => {
          await tx.mediaAsset.delete({ where: { id } });
          if (media.storageKey) {
            await this.storage.deleteObject(media.storageKey);
          }
        },
        { timeout: 20_000, maxWait: 5_000 },
      );
    } catch (error) {
      if (this.isPrismaError(error, "P2003")) {
        throw new ConflictException("Referenced media asset cannot be deleted");
      }
      if (this.isPrismaError(error, "P2025")) {
        throw new NotFoundException("Media asset not found");
      }
      throw error;
    }
    return { id, deleted: true };
  }

  private async discardRejectedObject(objectKey: string) {
    try {
      await this.storage.deleteObject(objectKey);
    } catch {
      // The client still gets the validation error; the leftover is logged by the storage service.
      this.logger.warn("Rejected media object could not be removed from storage");
    }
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
