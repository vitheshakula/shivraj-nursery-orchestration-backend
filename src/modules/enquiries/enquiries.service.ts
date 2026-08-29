import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { EnquiryStatus, Role, UserStatus } from "@prisma/client";
import { PrismaService } from "../../config/prisma.service";
import { CreateEnquiryDto } from "./dto/create-enquiry.dto";
import { UpdateEnquiryDto } from "./dto/update-enquiry.dto";

@Injectable()
export class EnquiriesService {
  constructor(private readonly prisma: PrismaService) {}

  create(dto: CreateEnquiryDto) {
    if (dto.website?.trim()) {
      throw new BadRequestException("Invalid enquiry");
    }
    const { fullName, website: _website, ...data } = dto;
    return this.prisma.enquiry.create({
      data: {
        ...data,
        name: (dto.name ?? fullName ?? "").trim(),
        email: dto.email.trim().toLowerCase(),
        phone: dto.phone.trim(),
      },
      select: { id: true, type: true, status: true, createdAt: true },
    });
  }

  list() {
    return this.prisma.enquiry.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        assignedTo: { select: { id: true, name: true, email: true } },
        handledBy: { select: { id: true, name: true, email: true } },
      },
    });
  }

  async findOne(id: string) {
    const enquiry = await this.prisma.enquiry.findUnique({
      where: { id },
      include: {
        assignedTo: { select: { id: true, name: true, email: true } },
        handledBy: { select: { id: true, name: true, email: true } },
      },
    });
    if (!enquiry) {
      throw new NotFoundException("Enquiry not found");
    }
    return enquiry;
  }

  async update(id: string, dto: UpdateEnquiryDto, actorId: string) {
    await this.findOne(id);
    if (dto.assignedToId) {
      const assignee = await this.prisma.user.findFirst({
        where: {
          id: dto.assignedToId,
          status: UserStatus.ACTIVE,
          role: { in: [Role.ADMIN, Role.MANAGER] },
        },
      });
      if (!assignee) {
        throw new BadRequestException(
          "Assignee must be an active admin or manager",
        );
      }
    }

    const isHandled =
      dto.status === EnquiryStatus.RESOLVED ||
      dto.status === EnquiryStatus.CLOSED;
    return this.prisma.enquiry.update({
      where: { id },
      data: {
        ...dto,
        ...(isHandled ? { handledById: actorId, handledAt: new Date() } : {}),
      },
    });
  }
}
