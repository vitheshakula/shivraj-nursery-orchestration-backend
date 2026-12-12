import { HttpStatus, Injectable, Logger, NotFoundException } from "@nestjs/common";
import {
  IdempotentOperationType,
  InventoryMovementType,
  LedgerEntryType,
  Prisma,
  SessionStatus,
  StockStatus,
} from "@prisma/client";
import { PrismaService } from "../../config/prisma.service";
import { DomainError, DomainErrorCode } from "../../common/errors/domain-error";
import { runIdempotent } from "../../common/idempotency/idempotency.util";
import { CloseSessionDto } from "./dto/close-session.dto";
import { IssueItemsDto } from "./dto/issue-items.dto";
import { ReturnItemsDto } from "./dto/return-items.dto";
import { StartSessionDto } from "./dto/start-session.dto";

// Partial unique index (see migration 20261212000100): one ACTIVE session per vendor.
const ACTIVE_SESSION_INDEX = "Session_vendorId_active_key";

// Lock order for session mutations, always in this order so transactions cannot deadlock:
//   request advisory lock -> Session row (FOR NO KEY UPDATE) -> Plant rows (ascending id) -> Vendor row.
// FOR NO KEY UPDATE serialises issue/return/close of one session without blocking the key-share
// locks that foreign keys (payments, ledger, issue rows) take on the same Session row.
@Injectable()
export class SessionsService {
  private readonly logger = new Logger(SessionsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async findActiveSessions() {
    const sessions = await this.prisma.session.findMany({
      where: { status: SessionStatus.ACTIVE },
      orderBy: { createdAt: "desc" },
      include: {
        vendor: {
          select: {
            id: true,
            name: true,
            phone: true,
            balance: true,
          },
        },
        issueItems: {
          include: {
            plant: {
              select: {
                vendorPrice: true,
              },
            },
          },
        },
        returnItems: true,
      },
    });

    return sessions.map((session) => {
      const summary = this.calculateSessionTotals(
        session.issueItems,
        session.returnItems,
      );

      return {
        id: session.id,
        vendorId: session.vendorId,
        status: session.status,
        createdAt: session.createdAt,
        vendor: session.vendor,
        totalIssued: summary.totalIssued,
        totalReturned: summary.totalReturned,
        totalBill: summary.totalBill,
      };
    });
  }

  async startSession(data: StartSessionDto, actorId: string) {
    let created = false;

    // One transaction: the optional request-id record, the vendor's active-session lookup and the
    // insert commit together. A replay returns the stored original session, whatever its status now.
    const session = await this.prisma.$transaction(async (tx) =>
      runIdempotent(
        tx,
        {
          operation: IdempotentOperationType.SESSION_START,
          requestId: data.requestId,
          actorId,
          intent: { vendorId: data.vendorId },
        },
        async () => {
          const vendor = await tx.vendor.findUnique({
            where: { id: data.vendorId },
          });

          if (!vendor) {
            throw new NotFoundException("Vendor not found");
          }

          const activeSession = await tx.session.findFirst({
            where: { vendorId: data.vendorId, status: SessionStatus.ACTIVE },
          });

          if (activeSession) {
            return activeSession;
          }

          // PostgreSQL aborts the whole transaction after a unique violation, so the insert runs
          // under a savepoint. If the one-active-session index rejects it, a concurrent start won:
          // roll back to the savepoint and return the winner. Any other error propagates.
          await tx.$executeRaw`SAVEPOINT start_session`;
          try {
            const inserted = await tx.session.create({
              data: {
                vendorId: data.vendorId,
                status: SessionStatus.ACTIVE,
                createdBy: actorId,
              },
            });
            await tx.$executeRaw`RELEASE SAVEPOINT start_session`;
            created = true;
            return inserted;
          } catch (error) {
            if (!this.isActiveSessionConflict(error)) {
              throw error;
            }
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT start_session`;
            const winner = await tx.session.findFirst({
              where: { vendorId: data.vendorId, status: SessionStatus.ACTIVE },
            });
            if (winner) {
              return winner;
            }
            throw error;
          }
        },
      ),
    );

    if (created) {
      this.logger.log(
        `Session started: sessionId=${session.id} vendorId=${session.vendorId}`,
      );
    }

    return session;
  }

  private isActiveSessionConflict(error: unknown) {
    if (
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== "P2002"
    ) {
      return false;
    }
    const target = error.meta?.target;
    return (Array.isArray(target) ? target : [target]).some(
      (name) => name === ACTIVE_SESSION_INDEX || name === "vendorId",
    );
  }

  async issueItems(sessionId: string, dto: IssueItemsDto, actorId: string) {
    return this.prisma.$transaction(async (tx) =>
      runIdempotent(
        tx,
        {
          operation: IdempotentOperationType.ISSUE_ITEMS,
          requestId: dto.requestId,
          actorId,
          // expectedStock is ignored on issuance, so it is not part of the identity.
          intent: {
            sessionId,
            items: dto.items.map((item) => ({
              plantId: item.plantId,
              quantity: item.quantity,
            })),
          },
        },
        async () => {
          await this.ensureSessionCanMutate(tx, sessionId);
          const requestedQuantityByPlant = this.groupQuantitiesByPlant(
            dto.items,
          );
          const plantIds = Object.keys(requestedQuantityByPlant);

          await this.ensurePlantsExist(tx, plantIds);
          // Soft stock: recorded stock never blocks an issue (dto.expectedStock is deprecated
          // for issuance and ignored). The warnings only report what the database now holds.
          const stockWarnings = await this.decrementStockForIssue(
            tx,
            requestedQuantityByPlant,
          );

          const createData = dto.items.map((item) => ({
            sessionId,
            plantId: item.plantId,
            quantity: item.quantity,
            createdBy: actorId,
          }));

          await tx.issueItem.createMany({ data: createData });
          await tx.inventoryMovement.createMany({
            data: Object.entries(requestedQuantityByPlant).map(
              ([plantId, quantity]) => ({
                itemId: plantId,
                sessionId,
                type: InventoryMovementType.ISSUE_OUT,
                quantity: -quantity,
                notes: `Issued in session ${sessionId}`,
                createdBy: actorId,
              }),
            ),
          });

          return {
            sessionId,
            issuedItemsCount: dto.items.length,
            totalIssuedQuantity: Object.values(requestedQuantityByPlant).reduce(
              (sum, quantity) => sum + quantity,
              0,
            ),
            stockWarnings,
          };
        },
      ),
    );
  }

  async returnItems(sessionId: string, dto: ReturnItemsDto, actorId: string) {
    return this.prisma.$transaction(async (tx) =>
      runIdempotent(
        tx,
        {
          operation: IdempotentOperationType.RETURN_ITEMS,
          requestId: dto.requestId,
          actorId,
          intent: {
            sessionId,
            items: dto.items.map((item) => ({
              plantId: item.plantId,
              quantity: item.quantity,
              condition: item.condition,
            })),
          },
        },
        async () => {
          await this.ensureSessionCanMutate(tx, sessionId);
          const requestedReturnByPlant = this.groupQuantitiesByPlant(dto.items);
          const plantIds = Object.keys(requestedReturnByPlant);

          await this.ensurePlantsExist(tx, plantIds);

          const issueItems = await tx.issueItem.findMany({
            where: { sessionId, plantId: { in: plantIds } },
          });

          const returnItems = await tx.returnItem.findMany({
            where: { sessionId, plantId: { in: plantIds } },
          });

          const issuedQuantityByPlant = issueItems.reduce<
            Record<string, number>
          >((acc, item) => {
            acc[item.plantId] = (acc[item.plantId] ?? 0) + item.quantity;
            return acc;
          }, {});

          const returnedQuantityByPlant = returnItems.reduce<
            Record<string, number>
          >((acc, item) => {
            acc[item.plantId] = (acc[item.plantId] ?? 0) + item.quantity;
            return acc;
          }, {});

          for (const plantId of Object.keys(requestedReturnByPlant)) {
            const issued = issuedQuantityByPlant[plantId] ?? 0;
            const alreadyReturned = returnedQuantityByPlant[plantId] ?? 0;
            const requested = requestedReturnByPlant[plantId];

            if (issued === 0) {
              throw new DomainError(
                DomainErrorCode.InvalidReturnQuantity,
                `No issued quantity found for plant ${plantId}`,
              );
            }

            if (alreadyReturned + requested > issued) {
              throw new DomainError(
                DomainErrorCode.InvalidReturnQuantity,
                `Return quantity for plant ${plantId} exceeds issued quantity`,
              );
            }
          }

          const createData = dto.items.map((item) => ({
            sessionId,
            plantId: item.plantId,
            quantity: item.quantity,
            condition: item.condition,
            createdBy: actorId,
          }));

          await tx.returnItem.createMany({ data: createData });
          for (const [plantId, quantity] of this.inLockOrder(
            requestedReturnByPlant,
          )) {
            await tx.plant.update({
              where: { id: plantId },
              data: {
                currentStock: {
                  increment: quantity,
                },
              },
            });
          }
          await tx.inventoryMovement.createMany({
            data: Object.entries(requestedReturnByPlant).map(
              ([plantId, quantity]) => ({
                itemId: plantId,
                sessionId,
                type: InventoryMovementType.RETURN_IN,
                quantity,
                notes: `Returned in session ${sessionId}`,
                createdBy: actorId,
              }),
            ),
          });

          return {
            sessionId,
            returnedItemsCount: dto.items.length,
            totalReturnedQuantity: Object.values(requestedReturnByPlant).reduce(
              (sum, quantity) => sum + quantity,
              0,
            ),
          };
        },
      ),
    );
  }

  async getSessionSummary(sessionId: string) {
    return this.buildSessionSummary(this.prisma, sessionId);
  }

  async closeSession(sessionId: string, dto: CloseSessionDto, actorId: string) {
    const result = await this.prisma.$transaction(async (tx) =>
      runIdempotent(
        tx,
        {
          operation: IdempotentOperationType.SESSION_CLOSE,
          requestId: dto.requestId,
          actorId,
          intent: { sessionId },
        },
        async () => {
          const session = await this.lockSession(tx, sessionId);

          this.assertTransitionAllowed(session.status, SessionStatus.CLOSED);

          const existingCharge = await tx.ledgerEntry.findFirst({
            where: { sessionId, type: LedgerEntryType.SESSION_DUE },
            select: { id: true },
          });
          if (existingCharge) {
            throw new DomainError(
              DomainErrorCode.InvalidSessionState,
              "Session already has a session charge and cannot be billed again",
            );
          }

          const summary = await this.buildSessionSummary(tx, sessionId);
          this.assertNoOverReturn(summary);
          const closedAt = new Date();

          const updatedSession = await tx.session.update({
            where: { id: sessionId },
            data: {
              status: SessionStatus.CLOSED,
              closedAt,
              closedBy: actorId,
            },
          });

          await tx.ledgerEntry.create({
            data: {
              vendorId: session.vendorId,
              sessionId,
              type: LedgerEntryType.SESSION_DUE,
              amount: summary.totalBill,
              notes: `Session ${sessionId} closed`,
              createdBy: actorId,
            },
          });

          const updatedVendor = await tx.vendor.update({
            where: { id: session.vendorId },
            data: {
              balance: {
                increment: summary.totalBill,
              },
            },
          });

          return {
            updatedSession,
            updatedVendor,
            summary,
            vendorId: session.vendorId,
          };
        },
      ),
    );

    this.logger.log(
      `Session closed: sessionId=${result.updatedSession.id} vendorId=${result.vendorId} totalBill=${result.summary.totalBill}`,
    );

    return {
      sessionId: result.updatedSession.id,
      status: result.updatedSession.status,
      closedAt: result.updatedSession.closedAt,
      totalBill: result.summary.totalBill,
      totalSold: result.summary.totalSold,
      vendorBalance: result.updatedVendor.balance,
      plants: result.summary.plants,
    };
  }

  private async buildSessionSummary(
    client: PrismaService | Prisma.TransactionClient,
    sessionId: string,
  ) {
    const [session, issueItems, returnItems] = await Promise.all([
      client.session.findUnique({
        where: { id: sessionId },
        include: {
          vendor: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      }),
      client.issueItem.findMany({
        where: { sessionId },
        include: { plant: true },
      }),
      client.returnItem.findMany({
        where: { sessionId },
        include: { plant: true },
      }),
    ]);

    if (!session) {
      throw new NotFoundException("Session not found");
    }

    const summaryByPlant = new Map<
      string,
      {
        plantId: string;
        name: string;
        vendorPrice: number;
        issued: number;
        returned: number;
      }
    >();

    for (const item of issueItems) {
      const record = summaryByPlant.get(item.plantId) ?? {
        plantId: item.plantId,
        name: item.plant.name,
        vendorPrice: item.plant.vendorPrice,
        issued: 0,
        returned: 0,
      };

      record.issued += item.quantity;
      summaryByPlant.set(item.plantId, record);
    }

    for (const item of returnItems) {
      const record = summaryByPlant.get(item.plantId) ?? {
        plantId: item.plantId,
        name: item.plant.name,
        vendorPrice: item.plant.vendorPrice,
        issued: 0,
        returned: 0,
      };

      record.returned += item.quantity;
      summaryByPlant.set(item.plantId, record);
    }

    const plantSummaries = Array.from(summaryByPlant.values()).map((entry) => {
      const sold = entry.issued - entry.returned;
      return {
        plantId: entry.plantId,
        name: entry.name,
        issued: entry.issued,
        returned: entry.returned,
        sold,
        unitPrice: entry.vendorPrice,
        total: sold * entry.vendorPrice,
      };
    });

    const totalIssued = plantSummaries.reduce(
      (sum, item) => sum + item.issued,
      0,
    );
    const totalReturned = plantSummaries.reduce(
      (sum, item) => sum + item.returned,
      0,
    );
    const totalSold = plantSummaries.reduce((sum, item) => sum + item.sold, 0);
    const totalBill = plantSummaries.reduce((sum, item) => sum + item.total, 0);

    return {
      sessionId,
      vendor: session.vendor,
      status: session.status,
      createdAt: session.createdAt,
      closedAt: session.closedAt,
      totalIssued,
      totalReturned,
      totalSold,
      totalBill,
      plants: plantSummaries,
    };
  }

  // Takes the row lock before the state is read, so the status checked here cannot change
  // until this transaction ends. Under READ COMMITTED the locking read returns the latest
  // committed row, including a close that finished while this call was waiting.
  private async lockSession(tx: Prisma.TransactionClient, sessionId: string) {
    const [session] = await tx.$queryRaw<
      Array<{ id: string; vendorId: string; status: SessionStatus }>
    >`SELECT "id", "vendorId", "status" FROM "Session" WHERE "id" = ${sessionId} FOR NO KEY UPDATE`;

    if (!session) {
      throw new NotFoundException("Session not found");
    }

    return session;
  }

  private async ensureSessionCanMutate(
    tx: Prisma.TransactionClient,
    sessionId: string,
  ) {
    const session = await this.lockSession(tx, sessionId);

    if (session.status !== SessionStatus.ACTIVE) {
      throw new DomainError(
        session.status === SessionStatus.CLOSED
          ? DomainErrorCode.SessionAlreadyClosed
          : DomainErrorCode.InvalidSessionState,
        "Cannot modify a session that is not active",
      );
    }

    return session;
  }

  private assertTransitionAllowed(
    currentStatus: SessionStatus,
    nextStatus: SessionStatus,
  ) {
    if (
      currentStatus === SessionStatus.ACTIVE &&
      nextStatus === SessionStatus.CLOSED
    ) {
      return;
    }

    if (currentStatus === SessionStatus.CLOSED) {
      throw new DomainError(
        DomainErrorCode.SessionAlreadyClosed,
        "Session is already closed",
      );
    }

    throw new DomainError(
      DomainErrorCode.InvalidSessionState,
      `Cannot transition session from ${currentStatus} to ${nextStatus}`,
    );
  }

  private inLockOrder(quantityByPlant: Record<string, number>) {
    return Object.entries(quantityByPlant).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
  }

  // Historical over-returns are reported, never clamped to zero or billed as a negative amount.
  private assertNoOverReturn(summary: {
    plants: Array<{ plantId: string; sold: number }>;
  }) {
    const invalid = summary.plants.find((plant) => plant.sold < 0);
    if (invalid) {
      throw new DomainError(
        DomainErrorCode.InvalidReturnQuantity,
        `Returned quantity exceeds issued quantity for plant ${invalid.plantId}; correct the session records before closing`,
      );
    }
  }

  private groupQuantitiesByPlant(
    items: Array<{ plantId: string; quantity: number }>,
  ) {
    return items.reduce<Record<string, number>>((acc, item) => {
      acc[item.plantId] = (acc[item.plantId] ?? 0) + item.quantity;
      return acc;
    }, {});
  }

  // Atomic decrement per plant, in ascending plant id (the documented lock order). The returned row
  // is the database's own result, so concurrent issues cannot make the warning disagree with stock.
  private async decrementStockForIssue(
    client: Prisma.TransactionClient,
    requestedQuantityByPlant: Record<string, number>,
  ) {
    const stockWarnings: Array<{
      plantId: string;
      stockStatus: StockStatus;
      recordedStockBefore: number;
      recordedStockAfter: number;
    }> = [];

    for (const [plantId, quantity] of this.inLockOrder(
      requestedQuantityByPlant,
    )) {
      const plant = await client.plant.update({
        where: { id: plantId },
        data: { currentStock: { decrement: quantity } },
        select: { currentStock: true, stockStatus: true },
      });

      // Only a physically counted plant can truthfully be "short"; unverified stock is unknown.
      if (plant.stockStatus === StockStatus.TRACKED && plant.currentStock < 0) {
        stockWarnings.push({
          plantId,
          stockStatus: plant.stockStatus,
          recordedStockBefore: plant.currentStock + quantity,
          recordedStockAfter: plant.currentStock,
        });
      }
    }

    return stockWarnings;
  }

  private calculateSessionTotals(
    issueItems: Array<{
      plantId: string;
      quantity: number;
      plant: { vendorPrice: number };
    }>,
    returnItems: Array<{ plantId: string; quantity: number }>,
  ) {
    const issuedByPlant = issueItems.reduce<
      Record<string, { quantity: number; vendorPrice: number }>
    >((acc, item) => {
      const current = acc[item.plantId] ?? {
        quantity: 0,
        vendorPrice: item.plant.vendorPrice,
      };
      current.quantity += item.quantity;
      acc[item.plantId] = current;
      return acc;
    }, {});

    const returnedByPlant = returnItems.reduce<Record<string, number>>(
      (acc, item) => {
        acc[item.plantId] = (acc[item.plantId] ?? 0) + item.quantity;
        return acc;
      },
      {},
    );

    const totalIssued = issueItems.reduce(
      (sum, item) => sum + item.quantity,
      0,
    );
    const totalReturned = returnItems.reduce(
      (sum, item) => sum + item.quantity,
      0,
    );
    const totalBill = Object.entries(issuedByPlant).reduce((sum, entry) => {
      const plantId = entry[0];
      const issued = entry[1];
      const sold = Math.max(
        issued.quantity - (returnedByPlant[plantId] ?? 0),
        0,
      );
      return sum + sold * issued.vendorPrice;
    }, 0);

    return {
      totalIssued,
      totalReturned,
      totalBill,
    };
  }

  private async ensurePlantsExist(
    client: PrismaService | Prisma.TransactionClient,
    plantIds: string[],
  ) {
    const uniquePlantIds = [...new Set(plantIds)];
    const plants = await client.plant.findMany({
      where: { id: { in: uniquePlantIds } },
      select: { id: true },
    });

    const foundPlantIds = new Set(plants.map((plant) => plant.id));
    const missingPlantId = uniquePlantIds.find(
      (plantId) => !foundPlantIds.has(plantId),
    );

    if (missingPlantId) {
      throw new DomainError(
        DomainErrorCode.PlantNotFound,
        `Plant ${missingPlantId} does not exist`,
        HttpStatus.NOT_FOUND,
      );
    }
  }
}
