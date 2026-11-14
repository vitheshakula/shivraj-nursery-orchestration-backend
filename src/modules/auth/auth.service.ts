import {
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { Role, User, UserStatus } from "@prisma/client";
import * as bcrypt from "bcrypt";
import { PrismaService } from "../../config/prisma.service";
import { LoginDto } from "./dto/login.dto";
import {
  BCRYPT_ROUNDS,
  DUMMY_PASSWORD_HASH,
  normalizeLoginEmail,
} from "./password-hashing";

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    @Inject(DUMMY_PASSWORD_HASH) private readonly dummyPasswordHash: string,
  ) {}

  async login(loginDto: LoginDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: normalizeLoginEmail(loginDto.email) },
    });

    // Exactly one bcrypt compare on every path, so response time does not
    // reveal whether the account exists. Status is checked afterwards for the
    // same reason.
    const isPasswordValid = await bcrypt.compare(
      loginDto.password,
      user?.password ?? this.dummyPasswordHash,
    );

    if (!user || !isPasswordValid || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException("Invalid email or password");
    }

    const payload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
    };

    const loggedInAt = new Date();
    const accessToken = await this.jwtService.signAsync(payload);
    const updatedUser = await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: loggedInAt, lastActiveAt: loggedInAt },
    });

    this.logger.log(`User logged in: userId=${user.id} role=${user.role}`);

    return {
      accessToken,
      user: this.toSafeUser(updatedUser),
    };
  }

  async hashPassword(password: string) {
    return bcrypt.hash(password, BCRYPT_ROUNDS);
  }

  private toSafeUser(user: User): {
    id: string;
    name: string;
    email: string;
    role: Role;
  } {
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    };
  }
}
