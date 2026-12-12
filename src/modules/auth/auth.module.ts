import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { JwtModule } from "@nestjs/jwt";
import { PassportModule } from "@nestjs/passport";
import { PrismaModule } from "../../config/prisma.module";
import { JWT_ALGORITHM, readJwtSecret } from "../../common/security/security-config";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import { JwtStrategy } from "./jwt.strategy";
import { RolesGuard } from "./guards/roles.guard";
import { createDummyPasswordHash, DUMMY_PASSWORD_HASH } from "./password-hashing";

@Module({
  imports: [
    PrismaModule,
    PassportModule,
    ConfigModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret: readJwtSecret({ JWT_SECRET: configService.get<string>("JWT_SECRET") }),
        signOptions: {
          algorithm: JWT_ALGORITHM,
          expiresIn: configService.get<string>("JWT_EXPIRES_IN") ?? "1d",
        },
        verifyOptions: { algorithms: [JWT_ALGORITHM] },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    JwtStrategy,
    RolesGuard,
    // Awaited during bootstrap: computed once, and a failure stops startup.
    { provide: DUMMY_PASSWORD_HASH, useFactory: () => createDummyPasswordHash() },
  ],
  exports: [AuthService, JwtModule, PassportModule, RolesGuard],
})
export class AuthModule {}
