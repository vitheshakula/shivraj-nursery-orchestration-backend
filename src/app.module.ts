import { MiddlewareConsumer, Module, NestModule } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { APP_GUARD } from "@nestjs/core";
import { ThrottlerModule } from "@nestjs/throttler";
import { ClientIpThrottlerGuard } from "./common/guards/client-ip-throttler.guard";
import { PrismaModule } from "./config/prisma.module";
import { AnalyticsModule } from "./modules/analytics/analytics.module";
import { AuthModule } from "./modules/auth/auth.module";
import { CategoriesModule } from "./modules/categories/categories.module";
import { PaymentsModule } from "./modules/payments/payments.module";
import { PlantsModule } from "./modules/plants/plants.module";
import { ReconciliationModule } from "./modules/reconciliation/reconciliation.module";
import { SessionsModule } from "./modules/sessions/sessions.module";
import { VendorsModule } from "./modules/vendors/vendor.module";
import { RequestLoggingMiddleware } from "./common/middleware/request-logging.middleware";
import { JwtAuthGuard } from "./modules/auth/guards/jwt-auth.guard";
import { RolesGuard } from "./modules/auth/guards/roles.guard";
import { ContentModule } from "./modules/content/content.module";
import { EnquiriesModule } from "./modules/enquiries/enquiries.module";
import { UsersModule } from "./modules/users/users.module";
import { MediaModule } from "./modules/media/media.module";
import { HealthController } from "./health.controller";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }]),
    PrismaModule,
    AnalyticsModule,
    AuthModule,
    VendorsModule,
    CategoriesModule,
    PlantsModule,
    ReconciliationModule,
    SessionsModule,
    PaymentsModule,
    UsersModule,
    ContentModule,
    MediaModule,
    EnquiriesModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ClientIpThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestLoggingMiddleware).forRoutes("*");
  }
}
