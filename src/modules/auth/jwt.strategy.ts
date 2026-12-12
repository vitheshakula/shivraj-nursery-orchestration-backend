import { Injectable, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PassportStrategy } from "@nestjs/passport";
import { Role, UserStatus } from "@prisma/client";
import { ExtractJwt, Strategy } from "passport-jwt";
import { PrismaService } from "../../config/prisma.service";
import { JWT_ALGORITHM, readJwtSecret } from "../../common/security/security-config";

type JwtPayload = {
  sub: string;
  email: string;
  role: Role;
  name: string;
};

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    const secret = readJwtSecret({
      JWT_SECRET: configService.get<string>("JWT_SECRET"),
    });

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: secret,
      algorithms: [JWT_ALGORITHM],
    });
  }

  async validate(payload: JwtPayload) {
    if (!payload?.sub || !payload?.email || !payload?.role) {
      throw new UnauthorizedException("Invalid token payload");
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
    });
    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException(
        "User account is disabled or unavailable",
      );
    }

    const now = new Date();
    if (
      !user.lastActiveAt ||
      now.getTime() - user.lastActiveAt.getTime() > 300_000
    ) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { lastActiveAt: now },
      });
    }

    return { id: user.id, email: user.email, role: user.role, name: user.name };
  }
}
