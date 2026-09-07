import { ConfigService } from "@nestjs/config";

export const MEDIA_STORAGE_CONFIG = Symbol("MEDIA_STORAGE_CONFIG");

export type MediaStorageConfig = {
  provider: "s3";
  region: string;
  bucket: string;
  endpoint?: string;
  publicBaseUrl: string;
  maxUploadBytes: number;
  uploadExpiresInSeconds: number;
};

const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const UPLOAD_EXPIRES_IN_SECONDS = 10 * 60;

function required(config: ConfigService, key: string): string {
  const value = config.get<string>(key)?.trim();
  if (!value) throw new Error(`${key} is required for managed media storage`);
  return value;
}

function parseUrl(value: string, key: string, protocols: string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${key} must be a valid URL`);
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new Error(`${key} must use ${protocols.join(" or ")}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${key} must not contain credentials`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`${key} must not contain a query or fragment`);
  }
  return parsed;
}

export function loadMediaStorageConfig(
  config: ConfigService,
): MediaStorageConfig {
  const provider = required(config, "MEDIA_STORAGE_PROVIDER");
  if (provider !== "s3") {
    throw new Error('MEDIA_STORAGE_PROVIDER must be "s3"');
  }

  const region = required(config, "MEDIA_S3_REGION");
  const bucket = required(config, "MEDIA_S3_BUCKET");
  const publicBase = parseUrl(
    required(config, "MEDIA_PUBLIC_BASE_URL"),
    "MEDIA_PUBLIC_BASE_URL",
    ["https:"],
  );

  const endpointValue = config.get<string>("MEDIA_S3_ENDPOINT")?.trim();
  const endpoint = endpointValue
    ? parseUrl(endpointValue, "MEDIA_S3_ENDPOINT", ["http:", "https:"])
        .toString()
        .replace(/\/$/, "")
    : undefined;

  const rawMax = config.get<string>("MEDIA_MAX_UPLOAD_BYTES")?.trim();
  const maxUploadBytes = rawMax
    ? Number(rawMax)
    : DEFAULT_MAX_UPLOAD_BYTES;
  if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes <= 0) {
    throw new Error("MEDIA_MAX_UPLOAD_BYTES must be a positive integer");
  }

  return {
    provider,
    region,
    bucket,
    endpoint,
    publicBaseUrl: publicBase.toString().replace(/\/$/, ""),
    maxUploadBytes,
    uploadExpiresInSeconds: UPLOAD_EXPIRES_IN_SECONDS,
  };
}
