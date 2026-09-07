import { S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { PrismaModule } from "../../config/prisma.module";
import { MediaController } from "./media.controller";
import {
  loadMediaStorageConfig,
  MEDIA_STORAGE_CONFIG,
  MediaStorageConfig,
} from "./media-storage.config";
import {
  MEDIA_S3_CLIENT,
  MEDIA_S3_PRESIGNER,
  MediaStorageService,
} from "./media-storage.service";
import { MediaService } from "./media.service";

@Module({
  imports: [ConfigModule, PrismaModule],
  controllers: [MediaController],
  providers: [
    {
      provide: MEDIA_STORAGE_CONFIG,
      inject: [ConfigService],
      useFactory: loadMediaStorageConfig,
    },
    {
      provide: MEDIA_S3_CLIENT,
      inject: [MEDIA_STORAGE_CONFIG],
      useFactory: (config: MediaStorageConfig) =>
        new S3Client({
          region: config.region,
          ...(config.endpoint ? { endpoint: config.endpoint } : {}),
        }),
    },
    { provide: MEDIA_S3_PRESIGNER, useValue: getSignedUrl },
    MediaStorageService,
    MediaService,
  ],
})
export class MediaModule {}
