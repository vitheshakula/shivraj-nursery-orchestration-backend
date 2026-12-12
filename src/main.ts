import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { configureApp } from "./app.setup";
import { assertProductionConfig } from "./common/config/production-config";

async function bootstrap() {
  assertProductionConfig(); // refuses to start on a weak or unsafe production configuration
  const app = await NestFactory.create(AppModule);
  configureApp(app);
  // SIGTERM (container stop or redeploy) lets in-flight requests finish and closes the database pool.
  app.enableShutdownHooks();
  await app.listen(process.env.PORT || 4000, "0.0.0.0");
}

bootstrap().catch((error) => {
  // Without this a startup failure is an unhandled rejection with a less readable trace.
  new Logger("Bootstrap").error(
    `Startup failed: ${
      error instanceof Error
        ? error.message.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]")
        : "unknown error"
    }`,
  );
  process.exit(1);
});
