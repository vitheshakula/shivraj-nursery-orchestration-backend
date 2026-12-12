import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import {
  IdempotentOperationType,
  InventoryMovementType,
  Prisma,
  StockStatus,
} from "@prisma/client";
import { PrismaService } from "../../config/prisma.service";
import { DomainError, DomainErrorCode } from "../../common/errors/domain-error";
import { runIdempotent } from "../../common/idempotency/idempotency.util";
import { HttpStatus } from "@nestjs/common";
import { mapMoney, toUnitPrice } from "../../common/money/money";
import { AdjustStockDto } from "./dto/adjust-stock.dto";
import { StockCountDto } from "./dto/stock-count.dto";
import { CreatePlantDto } from "./dto/create-plant.dto";
import { UpdatePlantDto } from "./dto/update-plant.dto";

const mapPlant = <T extends { vendorPrice: Prisma.Decimal; retailPrice: Prisma.Decimal | null }>(plant: T) =>
  mapMoney(plant, "vendorPrice", "retailPrice");

@Injectable()
export class PlantsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(createPlantDto: CreatePlantDto, actorId: string) {
    const category = await this.prisma.category.findUnique({
      where: { id: createPlantDto.categoryId },
    });

    if (!category) {
      throw new BadRequestException("Invalid categoryId provided");
    }

    const { initialStock = 0, vendorPrice, retailPrice, ...plantData } = createPlantDto;
    // The DTO yields Decimals; direct callers may pass numbers or strings. Same rules either way.
    const prices = {
      vendorPrice: toUnitPrice(vendorPrice, "vendorPrice"),
      ...(retailPrice === undefined || retailPrice === null
        ? {}
        : { retailPrice: toUnitPrice(retailPrice, "retailPrice") }),
    };

    return this.prisma.$transaction(async (tx) => {
      const plant = await tx.plant.create({
        data: {
          ...plantData,
          ...prices,
          currentStock: initialStock,
          createdBy: actorId,
          updatedBy: actorId,
        },
      });

      if (initialStock > 0) {
        await tx.inventoryMovement.create({
          data: {
            itemId: plant.id,
            type: InventoryMovementType.PURCHASE,
            quantity: initialStock,
            notes: "Initial stock",
            createdBy: actorId,
          },
        });
      }

      return mapPlant(plant);
    });
  }

  async findAll(page: number, limit: number) {
    const safePage = Math.max(1, page);
    const safeLimit = Math.max(1, limit);
    const skip = (safePage - 1) * safeLimit;

    const plants = await this.prisma.plant.findMany({
      skip,
      take: safeLimit,
      orderBy: { createdAt: "desc" },
    });
    return plants.map(mapPlant);
  }

  async findOne(id: string) {
    return mapPlant(await this.findOneRow(id));
  }

  private async findOneRow(id: string) {
    const plant = await this.prisma.plant.findUnique({
      where: { id },
    });

    if (!plant) {
      throw new NotFoundException(`Plant with id ${id} not found`);
    }

    return plant;
  }

  async getStockSummary() {
    const rows = await this.prisma.plant.findMany({
      select: {
        id: true,
        name: true,
        categoryId: true,
        vendorPrice: true,
        retailPrice: true,
        currentStock: true,
        stockStatus: true,
        updatedAt: true,
      },
      orderBy: { name: "asc" },
    });
    return rows.map(mapPlant);
  }

  async getLowStockItems(threshold: number) {
    const rows = await this.prisma.plant.findMany({
      where: {
        // Only physically counted plants can be a confirmed shortage.
        stockStatus: StockStatus.TRACKED,
        currentStock: {
          lte: Math.max(0, threshold),
        },
      },
      orderBy: [{ currentStock: "asc" }, { name: "asc" }],
    });
    return rows.map(mapPlant);
  }

  async getMovementHistory(itemId?: string, limit = 100) {
    return this.prisma.inventoryMovement.findMany({
      where: itemId ? { itemId } : undefined,
      take: Math.max(1, Math.min(limit, 500)),
      orderBy: { createdAt: "desc" },
      include: {
        plant: {
          select: {
            id: true,
            name: true,
            currentStock: true,
          },
        },
      },
    });
  }

  async getDailyInventoryFlow() {
    const now = new Date();
    const startOfDay = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );
    const endOfDay = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1,
    );

    const movementGroups = await this.prisma.inventoryMovement.groupBy({
      by: ["type"],
      where: {
        createdAt: {
          gte: startOfDay,
          lt: endOfDay,
        },
      },
      _sum: { quantity: true },
    });

    return {
      date: startOfDay,
      flows: movementGroups.map((item) => ({
        type: item.type,
        quantity: item._sum.quantity ?? 0,
      })),
    };
  }

  async adjustStock(id: string, dto: AdjustStockDto, actorId: string) {
    return this.prisma.$transaction(async (tx) =>
      runIdempotent(
        tx,
        {
          operation: IdempotentOperationType.INVENTORY_ADJUSTMENT,
          requestId: dto.requestId,
          actorId,
          intent: {
            plantId: id,
            quantity: dto.quantity,
            reason: dto.reason,
            movementType: dto.movementType ?? InventoryMovementType.ADJUSTMENT,
            expectedStock: dto.expectedStock,
          },
        },
        async () => {
          if (dto.quantity === 0) {
            throw new DomainError(
              DomainErrorCode.InvalidStockOperation,
              "Adjustment quantity cannot be zero",
            );
          }

          const movementType = dto.movementType ?? InventoryMovementType.ADJUSTMENT;
          if (movementType === InventoryMovementType.DAMAGE && dto.quantity > 0) {
            throw new DomainError(
              DomainErrorCode.InvalidStockOperation,
              "A damage adjustment cannot increase stock",
            );
          }

          // Recorded stock may go negative; only the optional expectedStock guards the update.
          const updateResult = await tx.plant.updateMany({
            where: {
              id,
              ...(dto.expectedStock === undefined
                ? {}
                : { currentStock: dto.expectedStock }),
            },
            data: {
              currentStock: {
                increment: dto.quantity,
              },
              updatedBy: actorId,
            },
          });

          if (updateResult.count !== 1) {
            const plant = await tx.plant.findUnique({ where: { id } });
            if (!plant) {
              throw new NotFoundException(`Plant with id ${id} not found`);
            }

            throw new DomainError(
              DomainErrorCode.StaleInventoryState,
              "Inventory changed since the request was prepared",
            );
          }

          const updatedPlant = await tx.plant.findUniqueOrThrow({
            where: { id },
          });

          await tx.inventoryMovement.create({
            data: {
              itemId: id,
              type: movementType,
              quantity: dto.quantity,
              notes: dto.reason,
              createdBy: actorId,
            },
          });

          return mapPlant(updatedPlant);
        },
      ),
    );
  }

  // Physical count: the counted quantity is absolute. expectedStock is compared with the row locked
  // here, so a count prepared against outdated stock cannot overwrite a concurrent change. Limitation:
  // intervening movements that net back to the same quantity are not detectable.
  async stockCount(id: string, dto: StockCountDto, actorId: string) {
    return this.prisma.$transaction(async (tx) =>
      runIdempotent(
        tx,
        {
          operation: IdempotentOperationType.PHYSICAL_COUNT,
          requestId: dto.requestId,
          actorId,
          intent: {
            plantId: id,
            countedQuantity: dto.countedQuantity,
            expectedStock: dto.expectedStock,
            reason: dto.reason ?? null,
          },
        },
        async () => {
          const [plant] = await tx.$queryRaw<Array<{ currentStock: number }>>`
            SELECT "currentStock" FROM "Plant" WHERE "id" = ${id} FOR NO KEY UPDATE`;
          if (!plant) {
            throw new DomainError(
              DomainErrorCode.PlantNotFound,
              `Plant ${id} does not exist`,
              HttpStatus.NOT_FOUND,
            );
          }
          if (plant.currentStock !== dto.expectedStock) {
            throw new DomainError(
              DomainErrorCode.StaleInventoryState,
              "Inventory changed since the count was prepared",
            );
          }

          const difference = dto.countedQuantity - plant.currentStock;
          await tx.plant.update({
            where: { id },
            data: {
              currentStock: dto.countedQuantity,
              stockStatus: StockStatus.TRACKED,
              updatedBy: actorId,
            },
          });
          const movement = await tx.inventoryMovement.create({
            data: {
              itemId: id,
              type: InventoryMovementType.PHYSICAL_COUNT,
              quantity: difference,
              countedQuantity: dto.countedQuantity,
              notes: dto.reason ?? "Physical stock count",
              createdBy: actorId,
            },
          });

          return {
            plantId: id,
            stockStatus: StockStatus.TRACKED,
            previousRecordedStock: plant.currentStock,
            countedQuantity: dto.countedQuantity,
            difference,
            movementId: movement.id,
          };
        },
      ),
    );
  }

  async update(id: string, dto: UpdatePlantDto, actorId: string) {
    await this.findOneRow(id);
    if (dto.categoryId) {
      const category = await this.prisma.category.findUnique({
        where: { id: dto.categoryId },
        select: { id: true },
      });
      if (!category) throw new BadRequestException("Invalid categoryId provided");
    }

    // null/undefined vendorPrice means "no change" (required column); retailPrice null clears it.
    const vendorPrice =
      dto.vendorPrice === undefined || dto.vendorPrice === null
        ? undefined
        : toUnitPrice(dto.vendorPrice, "vendorPrice");
    const retailPrice =
      dto.retailPrice === undefined || dto.retailPrice === null
        ? dto.retailPrice
        : toUnitPrice(dto.retailPrice, "retailPrice");

    // A row update takes the plant row lock, so it serialises against concurrent issuance.
    const plant = await this.prisma.plant.update({
      where: { id },
      data: {
        ...(dto.name === undefined ? {} : { name: dto.name.trim() }),
        ...(dto.categoryId === undefined ? {} : { categoryId: dto.categoryId }),
        ...(vendorPrice === undefined ? {} : { vendorPrice }),
        ...(retailPrice === undefined ? {} : { retailPrice }),
        updatedBy: actorId,
      },
    });
    return mapPlant(plant);
  }

  async delete(id: string) {
    const plant = await this.prisma.plant.findUnique({
      where: { id },
      select: {
        id: true,
        _count: {
          select: {
            issueItems: true,
            returnItems: true,
            inventoryMovements: true,
          },
        },
        publicProfile: { select: { id: true } },
      },
    });
    if (!plant) throw new NotFoundException(`Plant with id ${id} not found`);
    if (
      plant.publicProfile ||
      plant._count.issueItems > 0 ||
      plant._count.returnItems > 0 ||
      plant._count.inventoryMovements > 0
    ) {
      throw new ConflictException("Referenced plant cannot be deleted");
    }
    await this.prisma.plant.delete({ where: { id } });
    return { id, deleted: true };
  }
}
