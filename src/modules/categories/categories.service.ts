import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma, Category } from "@prisma/client";
import { PrismaService } from "../../config/prisma.service";
import { CreateCategoryDto } from "./dto/create-category.dto";
import { UpdateCategoryDto } from "./dto/update-category.dto";

@Injectable()
export class CategoriesService {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    createCategoryDto: CreateCategoryDto,
    actorId: string,
  ): Promise<Category> {
    try {
      return await this.prisma.category.create({
        data: { ...createCategoryDto, createdBy: actorId },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002" &&
        Array.isArray(error.meta?.target) &&
        error.meta.target.includes("name")
      ) {
        throw new BadRequestException("Category name must be unique");
      }

      throw error;
    }
  }

  async findAll(): Promise<Category[]> {
    return this.prisma.category.findMany({
      orderBy: { name: "asc" },
    });
  }

  async update(id: string, dto: UpdateCategoryDto): Promise<Category> {
    await this.findOne(id);
    try {
      return await this.prisma.category.update({
        where: { id },
        data: { name: dto.name.trim() },
      });
    } catch (error) {
      if (this.isPrismaError(error, "P2002")) {
        throw new BadRequestException("Category name must be unique");
      }
      throw error;
    }
  }

  async delete(id: string) {
    await this.findOne(id);
    const plantCount = await this.prisma.plant.count({
      where: { categoryId: id },
    });
    if (plantCount > 0) {
      throw new ConflictException("Referenced category cannot be deleted");
    }
    await this.prisma.category.delete({ where: { id } });
    return { id, deleted: true };
  }

  private async findOne(id: string) {
    const category = await this.prisma.category.findUnique({ where: { id } });
    if (!category) throw new NotFoundException("Category not found");
    return category;
  }

  private isPrismaError(error: unknown, code: string) {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === code
    );
  }
}
