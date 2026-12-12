import { INestApplication, ValidationPipe } from "@nestjs/common";
import helmet from "helmet";
import { HttpExceptionFilter } from "./common/filters/http-exception.filter";
import { ResponseInterceptor } from "./common/interceptors/response.interceptor";
import { readRequireRequestId } from "./common/idempotency/idempotency.util";
import { readClientIpSource, readTrustProxyHops } from "./common/security/security-config";

/** HTTP wiring shared by `main.ts` and the HTTP integration tests. */
export function configureApp(app: INestApplication) {
  readRequireRequestId(); // fail at startup, not on the first request, if the switch is misconfigured
  readClientIpSource();
  // 0 (default): X-Forwarded-For is ignored. n > 0: only the last n proxy hops are trusted.
  const trustProxyHops = readTrustProxyHops();
  if (trustProxyHops > 0) {
    app.getHttpAdapter().getInstance().set("trust proxy", trustProxyHops);
  }
  const configuredOrigins = (
    process.env.CORS_ORIGINS ?? "http://localhost:3000"
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.use(helmet());
  app.enableCors({
    origin: configuredOrigins,
    credentials: true,
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalInterceptors(new ResponseInterceptor());
  app.useGlobalFilters(new HttpExceptionFilter());
  app.setGlobalPrefix("api");
}
