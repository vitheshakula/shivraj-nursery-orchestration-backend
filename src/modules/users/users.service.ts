import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma, Role, UserStatus } from "@prisma/client";
import { PrismaService } from "../../config/prisma.service";

const safeUserSelect = {
  id: true,
  name: true,
  email: true,
  role: true,
  status: true,
  lastLoginAt: true,
  lastActiveAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  list() {
    return this.prisma.user.findMany({
      select: safeUserSelect,
      orderBy: { createdAt: "desc" },
    });
  }

  async findOne(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: safeUserSelect,
    });
    if (!user) {
      throw new NotFoundException("User not found");
    }
    return user;
  }

  async changeStatus(id: string, status: UserStatus, actorId: string) {
    if (id === actorId && status === UserStatus.DISABLED) {
      throw new BadRequestException("You cannot disable your own account");
    }
    await this.findOne(id);
    return this.prisma.user.update({
      where: { id },
      data: { status },
      select: safeUserSelect,
    });
  }

  async changeRole(id: string, role: Role, actorId: string) {
    if (id === actorId) {
      throw new BadRequestException("You cannot change your own role");
    }
    await this.findOne(id);
    return this.prisma.user.update({
      where: { id },
      data: { role },
      select: safeUserSelect,
    });
  }
}
