import { Container } from "@cloudflare/containers";
import { env as workerEnv } from "cloudflare:workers";

export class ApiContainer extends Container {
  defaultPort = 4000;
  sleepAfter = "10m";
  pingEndpoint = "localhost/api/health";
  enableInternet = true;

  envVars = {
    NODE_ENV: "production",
    PORT: "4000",
    DATABASE_URL: workerEnv.DATABASE_URL,
    JWT_SECRET: workerEnv.JWT_SECRET,
    JWT_EXPIRES_IN: workerEnv.JWT_EXPIRES_IN,
    CORS_ORIGINS: workerEnv.CORS_ORIGINS,
    // The container is reachable only through this Worker, so Cloudflare's client-IP header can be trusted.
    CLIENT_IP_SOURCE: "cf-connecting-ip",
    MEDIA_STORAGE_PROVIDER: workerEnv.MEDIA_STORAGE_PROVIDER,
    MEDIA_R2_ACCOUNT_ID: workerEnv.MEDIA_R2_ACCOUNT_ID,
    MEDIA_R2_ACCESS_KEY_ID: workerEnv.MEDIA_R2_ACCESS_KEY_ID,
    MEDIA_R2_SECRET_ACCESS_KEY: workerEnv.MEDIA_R2_SECRET_ACCESS_KEY,
    MEDIA_R2_BUCKET: workerEnv.MEDIA_R2_BUCKET,
    MEDIA_R2_ENDPOINT: workerEnv.MEDIA_R2_ENDPOINT,
    MEDIA_R2_PUBLIC_BASE_URL: workerEnv.MEDIA_R2_PUBLIC_BASE_URL,
    MEDIA_MAX_UPLOAD_BYTES: workerEnv.MEDIA_UPLOAD_MAX_BYTES,
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname !== "/api" && !pathname.startsWith("/api/")) {
      return new Response("Not Found", { status: 404 });
    }

    return env.API_CONTAINER.getByName("primary").fetch(request);
  },
} satisfies ExportedHandler<Env>;
