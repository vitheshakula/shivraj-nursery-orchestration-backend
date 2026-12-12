import { Injectable } from '@nestjs/common';
import { InventoryMovementType, LedgerEntryType, Prisma, SessionStatus } from '@prisma/client';
import { PrismaService } from '../../config/prisma.service';
import { mapMoney, moneyToNumber } from '../../common/money/money';
import { summarizeByPlant } from '../../common/money/lots';

const ZERO = new Prisma.Decimal(0);

// A closed session's billed amount is its SESSION_DUE charge plus any signed SESSION_CHARGE_CORRECTION (the
// original entry itself is never edited). Opening balances are carried-in debt, not revenue.
const BILLED_TYPES = [LedgerEntryType.SESSION_DUE, LedgerEntryType.SESSION_CHARGE_CORRECTION];
// Cash collected = payments received net of reversals of recorded payments. A reversal is not a collection,
// so the figure is floored at zero (e.g. a reversal today of an earlier payment on a day with no receipts).
const COLLECTION_TYPES = [LedgerEntryType.PAYMENT_RECEIVED, LedgerEntryType.PAYMENT_REVERSAL];
const netCollections = (sum: Prisma.Decimal | null | undefined) => {
  const net = (sum ?? ZERO).negated();
  return net.lt(0) ? ZERO : net;
};

type ClosedSessionInfo = {
  id: string;
  vendorId: string;
  closedAt: Date;
  vendor: {
    id: string;
    name: string;
    balance: Prisma.Decimal;
  };
};

@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  async getDashboardSummary() {
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);

    const [closedToday, activeSessions, vendorsWithBalance] = await this.prisma.$transaction([
      this.prisma.session.findMany({
        where: {
          status: SessionStatus.CLOSED,
          closedAt: {
            gte: startOfDay,
            lt: endOfDay,
          },
        },
        select: {
          id: true,
        },
      }),
      this.prisma.session.count({
        where: {
          status: SessionStatus.ACTIVE,
        },
      }),
      this.prisma.vendor.count({
        where: {
          balance: {
            gt: 0,
          },
        },
      }),
    ]);

    // Billed revenue is the SESSION_DUE charge written when each session closed, never a repricing.
    const billed = await this.prisma.ledgerEntry.aggregate({
      where: {
        type: { in: BILLED_TYPES },
        sessionId: { in: closedToday.map((session) => session.id) },
      },
      _sum: { amount: true },
    });

    return {
      totalSales: moneyToNumber(billed._sum.amount ?? ZERO),
      activeSessions,
      vendorsWithBalance,
      date: startOfDay,
    };
  }

  async getMonthlySales() {
    const analytics = await this.buildClosedSessionAnalytics();
    const revenueByMonth = new Map<string, Prisma.Decimal>();

    for (const session of analytics.sessions) {
      const monthKey = this.formatMonthKey(session.closedAt);
      const currentRevenue = revenueByMonth.get(monthKey) ?? ZERO;
      revenueByMonth.set(monthKey, currentRevenue.plus(analytics.revenueBySession.get(session.id) ?? ZERO));
    }

    return Array.from(revenueByMonth.entries())
      .map(([month, revenue]) => ({
        month,
        revenue: moneyToNumber(revenue),
      }))
      .sort((left, right) => left.month.localeCompare(right.month));
  }

  async getTopPlants() {
    const analytics = await this.buildClosedSessionAnalytics();

    return Array.from(analytics.soldByPlant.entries())
      .map(([plantId, soldQuantity]) => {
        const plant = analytics.plants.get(plantId);

        return {
          plantId,
          name: plant?.name ?? 'Unknown',
          totalSoldQuantity: soldQuantity,
        };
      })
      .sort((left, right) => {
        if (right.totalSoldQuantity !== left.totalSoldQuantity) {
          return right.totalSoldQuantity - left.totalSoldQuantity;
        }

        return (analytics.revenueByPlant.get(right.plantId) ?? ZERO)
          .comparedTo(analytics.revenueByPlant.get(left.plantId) ?? ZERO);
      });
  }

  async getVendorPerformance() {
    const analytics = await this.buildClosedSessionAnalytics();
    const performanceByVendor = new Map<
      string,
      {
        vendorId: string;
        vendorName: string;
        lifetimeRevenue: Prisma.Decimal;
        currentOutstandingBalance: Prisma.Decimal;
      }
    >();

    for (const session of analytics.sessions) {
      const existing = performanceByVendor.get(session.vendorId) ?? {
        vendorId: session.vendor.id,
        vendorName: session.vendor.name,
        lifetimeRevenue: ZERO,
        currentOutstandingBalance: session.vendor.balance,
      };

      existing.lifetimeRevenue = existing.lifetimeRevenue.plus(analytics.revenueBySession.get(session.id) ?? ZERO);
      performanceByVendor.set(session.vendorId, existing);
    }

    return Array.from(performanceByVendor.values())
      .sort((left, right) => right.lifetimeRevenue.comparedTo(left.lifetimeRevenue))
      .map((vendor) => mapMoney(vendor, 'lifetimeRevenue', 'currentOutstandingBalance'));
  }

  async getOperationalReport() {
    const { startOfDay, endOfDay } = this.getTodayBounds();

    const [
      issuedToday,
      returnedToday,
      collectionsToday,
      outstandingVendors,
      topIssuedGroups,
    ] = await this.prisma.$transaction([
      this.prisma.issueItem.aggregate({
        where: {
          createdAt: {
            gte: startOfDay,
            lt: endOfDay,
          },
        },
        _sum: { quantity: true },
      }),
      this.prisma.returnItem.aggregate({
        where: {
          createdAt: {
            gte: startOfDay,
            lt: endOfDay,
          },
        },
        _sum: { quantity: true },
      }),
      this.prisma.ledgerEntry.aggregate({
        where: {
          type: { in: COLLECTION_TYPES },
          createdAt: {
            gte: startOfDay,
            lt: endOfDay,
          },
        },
        _sum: { amount: true },
      }),
      this.prisma.vendor.findMany({
        where: {
          balance: {
            gt: 0,
          },
        },
        select: {
          id: true,
          name: true,
          phone: true,
          balance: true,
        },
        orderBy: { balance: 'desc' },
      }),
      this.prisma.issueItem.groupBy({
        by: ['plantId'],
        where: {
          createdAt: {
            gte: startOfDay,
            lt: endOfDay,
          },
        },
        _sum: { quantity: true },
        orderBy: {
          _sum: {
            quantity: 'desc',
          },
        },
        take: 10,
      }),
    ]);

    const topPlantIds = topIssuedGroups.map((item) => item.plantId);
    const plants = await this.prisma.plant.findMany({
      where: { id: { in: topPlantIds } },
      select: { id: true, name: true, vendorPrice: true },
    });
    const plantMap = new Map(plants.map((plant) => [plant.id, plant]));

    return {
      date: startOfDay,
      todayIssuedQuantity: issuedToday._sum.quantity ?? 0,
      todayReturnedQuantity: returnedToday._sum.quantity ?? 0,
      todayCollections: moneyToNumber(netCollections(collectionsToday._sum.amount)),
      vendorOutstandingSummary: {
        vendorCount: outstandingVendors.length,
        totalOutstanding: moneyToNumber(
          outstandingVendors.reduce((sum, vendor) => sum.plus(vendor.balance), ZERO),
        ),
        vendors: outstandingVendors.map((vendor) => mapMoney(vendor, 'balance')),
      },
      topMovingInventoryItems: topIssuedGroups.map((item) => {
        const plant = plantMap.get(item.plantId);
        return {
          plantId: item.plantId,
          name: plant?.name ?? 'Unknown',
          issuedQuantity: item._sum?.quantity ?? 0,
          vendorPrice: plant ? moneyToNumber(plant.vendorPrice) : 0,
        };
      }),
    };
  }

  async getOperationalInsights(days = 7, lowStockThreshold = 5, largeBalanceThreshold = 1000) {
    const safeDays = Math.max(1, Math.min(days, 90));
    const safeLowStockThreshold = Math.max(0, lowStockThreshold);
    const safeLargeBalanceThreshold = Math.max(0, largeBalanceThreshold);
    const now = new Date();
    const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - safeDays + 1);
    const today = this.getTodayBounds();
    const staleBefore = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30);

    const [
      lowStockItems,
      movementGroups,
      adjustmentGroups,
      stagnantItems,
      largeBalanceVendors,
      todayCollections,
      activeSessions,
    ] = await this.prisma.$transaction([
      this.prisma.plant.findMany({
        // Unverified plants are excluded: their recorded stock is not a confirmed shortage.
        where: { stockStatus: 'TRACKED', currentStock: { lte: safeLowStockThreshold } },
        select: {
          id: true,
          name: true,
          currentStock: true,
          stockStatus: true,
          vendorPrice: true,
        },
        orderBy: [{ currentStock: 'asc' }, { name: 'asc' }],
        take: 10,
      }),
      this.prisma.inventoryMovement.groupBy({
        by: ['itemId', 'type'],
        where: { createdAt: { gte: since } },
        _sum: { quantity: true },
        _count: { _all: true },
        orderBy: [{ itemId: 'asc' }, { type: 'asc' }],
      }),
      this.prisma.inventoryMovement.groupBy({
        by: ['itemId'],
        where: {
          type: { in: [InventoryMovementType.ADJUSTMENT, InventoryMovementType.DAMAGE] },
          createdAt: { gte: since },
        },
        _count: { _all: true },
        _sum: { quantity: true },
        orderBy: { _count: { itemId: 'desc' } },
        take: 10,
      }),
      this.prisma.plant.findMany({
        where: {
          currentStock: { gt: safeLowStockThreshold },
          inventoryMovements: {
            none: { createdAt: { gte: staleBefore } },
          },
        },
        select: {
          id: true,
          name: true,
          currentStock: true,
          updatedAt: true,
        },
        orderBy: [{ currentStock: 'desc' }, { name: 'asc' }],
        take: 10,
      }),
      this.prisma.vendor.findMany({
        where: { balance: { gte: safeLargeBalanceThreshold } },
        select: {
          id: true,
          name: true,
          phone: true,
          balance: true,
          updatedAt: true,
        },
        orderBy: { balance: 'desc' },
        take: 10,
      }),
      this.prisma.ledgerEntry.aggregate({
        where: {
          type: { in: COLLECTION_TYPES },
          createdAt: { gte: today.startOfDay, lt: today.endOfDay },
        },
        _sum: { amount: true },
      }),
      this.prisma.session.count({ where: { status: SessionStatus.ACTIVE } }),
    ]);

    const reconciliationRisk = await Promise.all([
      this.prisma.plant.count({
        where: {
          currentStock: {
            not: 0,
          },
          inventoryMovements: {
            none: {},
          },
        },
      }),
      this.prisma.vendor.count({
        where: {
          balance: { not: 0 },
          ledgerEntries: { none: {} },
        },
      }),
    ]);

    const unverifiedPlantCount = await this.prisma.plant.count({
      where: { stockStatus: 'UNVERIFIED' },
    });

    const plantIds = [
      ...new Set([
        ...movementGroups.map((item) => item.itemId),
        ...adjustmentGroups.map((item) => item.itemId),
      ]),
    ];
    const plants = await this.prisma.plant.findMany({
      where: { id: { in: plantIds } },
      select: { id: true, name: true, currentStock: true },
    });
    const plantMap = new Map(plants.map((plant) => [plant.id, plant]));

    const movementByPlant = new Map<
      string,
      { itemId: string; name: string; issued: number; returned: number; netMovement: number; movementCount: number }
    >();

    for (const group of movementGroups) {
      const plant = plantMap.get(group.itemId);
      const current = movementByPlant.get(group.itemId) ?? {
        itemId: group.itemId,
        name: plant?.name ?? 'Unknown',
        issued: 0,
        returned: 0,
        netMovement: 0,
        movementCount: 0,
      };

      const quantity = group._sum?.quantity ?? 0;
      if (group.type === InventoryMovementType.ISSUE_OUT) {
        current.issued += Math.abs(quantity);
      }
      if (group.type === InventoryMovementType.RETURN_IN) {
        current.returned += quantity;
      }
      current.netMovement += quantity;
      current.movementCount += this.readGroupCount(group._count);
      movementByPlant.set(group.itemId, current);
    }

    const topMovingItems = Array.from(movementByPlant.values())
      .sort((left, right) => right.issued - left.issued)
      .slice(0, 10);

    const movementSpikeItems = topMovingItems.filter((item) => item.issued >= 25);

    const repeatedAdjustments = adjustmentGroups.map((item) => {
      const plant = plantMap.get(item.itemId);
      return {
        itemId: item.itemId,
        name: plant?.name ?? 'Unknown',
        adjustmentCount: this.readGroupCount(item._count),
        netAdjustment: item._sum?.quantity ?? 0,
      };
    });

    const alerts = [
      ...lowStockItems.map((item) => ({
        type: 'LOW_STOCK',
        severity: item.currentStock === 0 ? 'HIGH' : 'MEDIUM',
        message: `${item.name} stock is ${item.currentStock}`,
        refId: item.id,
      })),
      ...largeBalanceVendors.map((vendor) => ({
        type: 'LARGE_BALANCE',
        severity: 'MEDIUM',
        message: `${vendor.name} outstanding is ${moneyToNumber(vendor.balance)}`,
        refId: vendor.id,
      })),
      ...repeatedAdjustments
        .filter((item) => item.adjustmentCount >= 2)
        .map((item) => ({
          type: 'REPEATED_ADJUSTMENT',
          severity: 'MEDIUM',
          message: `${item.name} adjusted ${item.adjustmentCount} times`,
          refId: item.itemId,
        })),
      ...movementSpikeItems.map((item) => ({
        type: 'MOVEMENT_SPIKE',
        severity: 'LOW',
        message: `${item.name} issued ${item.issued} in ${safeDays} days`,
        refId: item.itemId,
      })),
    ];

    return {
      windowDays: safeDays,
      generatedAt: now,
      dailySnapshot: {
        activeSessions,
        todayCollections: moneyToNumber(netCollections(todayCollections._sum.amount)),
        lowStockCount: lowStockItems.length,
        largeBalanceCount: largeBalanceVendors.length,
        reconciliationRiskCount: reconciliationRisk[0] + reconciliationRisk[1],
      },
      alerts: alerts.slice(0, 20),
      inventory: {
        lowStockItems: lowStockItems.map((item) => mapMoney(item, 'vendorPrice')),
        unverifiedPlantCount,
        topMovingItems,
        movementSpikeItems,
        repeatedAdjustments,
        stagnantItems,
      },
      vendors: {
        largeBalanceVendors: largeBalanceVendors.map((vendor) => mapMoney(vendor, 'balance')),
      },
    };
  }

  private async buildClosedSessionAnalytics() {
    const sessions = await this.prisma.session.findMany({
      where: {
        status: SessionStatus.CLOSED,
        closedAt: { not: null },
      },
      select: {
        id: true,
        vendorId: true,
        closedAt: true,
        vendor: {
          select: {
            id: true,
            name: true,
            balance: true,
          },
        },
      },
      orderBy: { closedAt: 'asc' },
    });

    const normalizedSessions: ClosedSessionInfo[] = sessions
      .filter((session): session is typeof session & { closedAt: Date } => session.closedAt !== null)
      .map((session) => ({
        id: session.id,
        vendorId: session.vendorId,
        closedAt: session.closedAt,
        vendor: session.vendor,
      }));

    if (normalizedSessions.length === 0) {
      return {
        sessions: normalizedSessions,
        plants: new Map<string, { name: string }>(),
        soldByPlant: new Map<string, number>(),
        revenueByPlant: new Map<string, Prisma.Decimal>(),
        revenueBySession: new Map<string, Prisma.Decimal>(),
      };
    }

    const sessionIds = normalizedSessions.map((session) => session.id);

    const [issueRows, returnedGroups, charges] = await this.prisma.$transaction([
      this.prisma.issueItem.findMany({
        where: { sessionId: { in: sessionIds } },
        select: { sessionId: true, plantId: true, quantity: true, unitPrice: true, lotSeq: true },
      }),
      this.prisma.returnItem.groupBy({
        by: ['sessionId', 'plantId'],
        where: { sessionId: { in: sessionIds } },
        orderBy: [{ sessionId: 'asc' }, { plantId: 'asc' }],
        _sum: { quantity: true },
      }),
      this.prisma.ledgerEntry.findMany({
        where: { type: { in: BILLED_TYPES }, sessionId: { in: sessionIds } },
        select: { sessionId: true, amount: true },
      }),
    ]);

    const plantIds = [...new Set(issueRows.map((item) => item.plantId))];
    const plants = await this.prisma.plant.findMany({
      where: { id: { in: plantIds } },
      select: { id: true, name: true },
    });
    const plantMap = new Map(plants.map((plant) => [plant.id, { name: plant.name }]));

    // Billed revenue per session is the closing charge in the ledger. A session without one contributes nothing.
    const revenueBySession = new Map<string, Prisma.Decimal>();
    for (const charge of charges) {
      if (charge.sessionId) {
        revenueBySession.set(charge.sessionId, (revenueBySession.get(charge.sessionId) ?? ZERO).plus(charge.amount));
      }
    }

    // Per-plant sold units and revenue use captured issue prices (FIFO); legacy unpriced lots add quantity only.
    const issuesBySession = new Map<string, typeof issueRows>();
    for (const row of issueRows) {
      issuesBySession.set(row.sessionId, [...(issuesBySession.get(row.sessionId) ?? []), row]);
    }
    const returnsBySession = new Map<string, Array<{ plantId: string; quantity: number }>>();
    for (const group of returnedGroups) {
      returnsBySession.set(group.sessionId, [
        ...(returnsBySession.get(group.sessionId) ?? []),
        { plantId: group.plantId, quantity: group._sum?.quantity ?? 0 },
      ]);
    }

    const soldByPlant = new Map<string, number>();
    const revenueByPlant = new Map<string, Prisma.Decimal>();
    for (const sessionId of sessionIds) {
      const lines = summarizeByPlant(issuesBySession.get(sessionId) ?? [], returnsBySession.get(sessionId) ?? []);
      for (const [plantId, line] of lines) {
        if (!plantMap.has(plantId)) {
          continue;
        }
        soldByPlant.set(plantId, (soldByPlant.get(plantId) ?? 0) + Math.max(line.sold, 0));
        revenueByPlant.set(plantId, (revenueByPlant.get(plantId) ?? ZERO).plus(line.total ?? ZERO));
      }
    }

    return {
      sessions: normalizedSessions,
      plants: plantMap,
      soldByPlant,
      revenueByPlant,
      revenueBySession,
    };
  }

  private readGroupCount(count: true | { _all?: number } | undefined) {
    return typeof count === 'object' ? count._all ?? 0 : 0;
  }

  private formatMonthKey(date: Date) {
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  private getTodayBounds() {
    const now = new Date();
    return {
      startOfDay: new Date(now.getFullYear(), now.getMonth(), now.getDate()),
      endOfDay: new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1),
    };
  }
}
