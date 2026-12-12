import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from "@nestjs/common";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { randomUUID } from "node:crypto";
import {
  MEDIA_STORAGE_CONFIG,
  MediaStorageConfig,
} from "./media-storage.config";

export const MEDIA_S3_CLIENT = Symbol("MEDIA_S3_CLIENT");
export const MEDIA_S3_PRESIGNER = Symbol("MEDIA_S3_PRESIGNER");

export const ALLOWED_MEDIA_CONTENT_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export type AllowedMediaContentType =
  (typeof ALLOWED_MEDIA_CONTENT_TYPES)[number];

const EXTENSION_BY_CONTENT_TYPE: Record<AllowedMediaContentType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

type Presigner = typeof getSignedUrl;

// The declared Content-Type is client-supplied, so the first bytes decide what an object is.
const HEADER_BYTES = 16;
const hasSignature: Record<AllowedMediaContentType, (b: Uint8Array) => boolean> = {
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/png": (b) =>
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v),
  "image/webp": (b) =>
    Buffer.from(b.subarray(0, 4)).toString("latin1") === "RIFF" &&
    Buffer.from(b.subarray(8, 12)).toString("latin1") === "WEBP",
};

@Injectable()
export class MediaStorageService {
  private readonly logger = new Logger(MediaStorageService.name);

  constructor(
    @Inject(MEDIA_STORAGE_CONFIG)
    private readonly config: MediaStorageConfig,
    @Inject(MEDIA_S3_CLIENT) private readonly s3: S3Client,
    @Inject(MEDIA_S3_PRESIGNER) private readonly presign: Presigner,
  ) {}

  get maxUploadBytes() {
    return this.config.maxUploadBytes;
  }

  async createPresignedUpload(contentType: string, size: number) {
    const validatedType = this.validateContentType(contentType);
    this.validateSize(size);
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, "0");
    const objectKey = `media/${year}/${month}/${randomUUID()}.${EXTENSION_BY_CONTENT_TYPE[validatedType]}`;
    const command = new PutObjectCommand({
      Bucket: this.config.bucket,
      Key: objectKey,
      ContentType: validatedType,
      ContentLength: size,
    });
    const uploadUrl = await this.presign(this.s3, command, {
      expiresIn: this.config.uploadExpiresInSeconds,
    });

    return {
      objectKey,
      uploadUrl,
      method: "PUT" as const,
      headers: { "Content-Type": validatedType },
      expiresIn: this.config.uploadExpiresInSeconds,
    };
  }

  async inspectObject(objectKey: string) {
    this.assertOwnedObjectKey(objectKey);
    let result;
    try {
      result = await this.s3.send(
        new HeadObjectCommand({
          Bucket: this.config.bucket,
          Key: objectKey,
        }),
      );
    } catch (error) {
      if (this.isMissingObject(error)) {
        throw new NotFoundException("Uploaded media object not found");
      }
      if (this.isAccessDenied(error)) {
        // A credential or bucket-policy problem, not a missing file: say so, and log it for the operator.
        this.logger.error("Media storage denied HeadObject (check R2 token permissions)");
        throw new ServiceUnavailableException(
          "Media storage denied access to the uploaded object",
        );
      }
      throw new ServiceUnavailableException("Unable to inspect media object");
    }

    const contentType = this.validateContentType(result.ContentType ?? "");
    const expectedExtension = EXTENSION_BY_CONTENT_TYPE[contentType];
    if (!objectKey.toLowerCase().endsWith(`.${expectedExtension}`)) {
      throw new BadRequestException(
        "Uploaded media content type does not match its managed object key",
      );
    }
    const contentLength = result.ContentLength;
    if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
      throw new BadRequestException("Uploaded media object has an invalid size");
    }
    this.validateSize(contentLength);

    return { contentType, contentLength };
  }

  /**
   * Reads only the file header of an uploaded object and checks it against the declared type.
   * Limits: this proves the header, not that the whole file decodes, and the bytes could in
   * principle change between this check and a later public read.
   */
  async verifyImageSignature(objectKey: string, contentType: AllowedMediaContentType) {
    this.assertOwnedObjectKey(objectKey);
    let header: Uint8Array;
    try {
      const result = await this.s3.send(
        new GetObjectCommand({
          Bucket: this.config.bucket,
          Key: objectKey,
          Range: `bytes=0-${HEADER_BYTES - 1}`,
        }),
      );
      header = (await result.Body?.transformToByteArray()) ?? new Uint8Array();
    } catch (error) {
      if (this.isMissingObject(error)) {
        throw new NotFoundException("Uploaded media object not found");
      }
      throw new ServiceUnavailableException("Unable to read media object");
    }
    if (!hasSignature[contentType](header)) {
      throw new UnsupportedMediaTypeException(
        "Uploaded file is not a valid image of the declared type",
      );
    }
  }

  buildCanonicalUrl(objectKey: string) {
    this.assertOwnedObjectKey(objectKey);
    return `${this.config.publicBaseUrl}/${objectKey}`;
  }

  async deleteObject(objectKey: string) {
    this.assertOwnedObjectKey(objectKey);
    try {
      await this.s3.send(
        new DeleteObjectCommand({
          Bucket: this.config.bucket,
          Key: objectKey,
        }),
      );
    } catch (error) {
      const name = (error as { name?: string } | null)?.name ?? "unknown";
      this.logger.warn(`Media object delete failed (${name})`);
      throw new ServiceUnavailableException("Unable to delete media object");
    }
  }

  assertOwnedObjectKey(objectKey: string) {
    const pattern =
      /^media\/\d{4}\/(0[1-9]|1[0-2])\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|png|webp)$/i;
    let decoded: string;
    try {
      decoded = decodeURIComponent(objectKey);
    } catch {
      throw new BadRequestException("Invalid managed media object key");
    }
    if (decoded !== objectKey || !pattern.test(objectKey)) {
      throw new BadRequestException("Invalid managed media object key");
    }
  }

  private validateContentType(value: string): AllowedMediaContentType {
    if (
      !ALLOWED_MEDIA_CONTENT_TYPES.includes(value as AllowedMediaContentType)
    ) {
      throw new UnsupportedMediaTypeException("Unsupported media content type");
    }
    return value as AllowedMediaContentType;
  }

  private validateSize(size: number) {
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw new BadRequestException("Media size must be a positive integer");
    }
    if (size > this.config.maxUploadBytes) {
      throw new PayloadTooLargeException("Media exceeds the upload size limit");
    }
  }

  private isAccessDenied(error: unknown) {
    if (!error || typeof error !== "object") return false;
    const value = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
    return (
      value.name === "AccessDenied" ||
      value.name === "Forbidden" ||
      value.$metadata?.httpStatusCode === 403
    );
  }

  private isMissingObject(error: unknown) {
    if (!error || typeof error !== "object") return false;
    const value = error as {
      name?: unknown;
      $metadata?: { httpStatusCode?: unknown };
    };
    return (
      value.name === "NotFound" ||
      value.name === "NoSuchKey" ||
      value.$metadata?.httpStatusCode === 404
    );
  }
}
