import { BadRequestException, Injectable } from '@nestjs/common';
import { InventoryMovementType, LedgerEntryType, Prisma, SessionStatus } from '@prisma/client';
import { PrismaService } from '../../config/prisma.service';
import { mapMoney, moneyToNumber } from '../../common/money/money';
import { summarizeByPlant } from '../../common/money/lots';
import {
  IstRange,
  REPORTING_TIMEZONE,
  istDayStart,
  istPeriod,
  istRangeFromDates,
} from '../../common/dates/ist';

const ZERO = new Prisma.Decimal(0);
const DAY_MS = 24 * 60 * 60 * 1000;

// Reporting definitions (all period totals are by the date of the LEDGER EVENT, in Asia/Kolkata):
//  - gross billed revenue     = SESSION_DUE amounts (the original charge, never edited)
//  - billed corrections       = signed SESSION_CHARGE_CORRECTION amounts recorded in the period
//  - adjusted billed revenue  = gross + corrections
//  - payments received        = PAYMENT_RECEIVED amounts (stored negative; reported positive)
//  - payment reversals        = PAYMENT_REVERSAL amounts (stored positive)
//  - net recorded collections = received - reversals; negative when earlier payments are reversed. Recorded
//                               business collections, not verified physical cash.
//  - opening balances         = carried-in debt: neither revenue nor collections.
const BILLED_TYPES = [LedgerEntryType.SESSION_DUE, LedgerEntryType.SESSION_CHARGE_CORRECTION];
const FINANCIAL_TYPES = [
  LedgerEntryType.SESSION_DUE,
  LedgerEntryType.SESSION_CHARGE_CORRECTION,
  LedgerEntryType.PAYMENT_RECEIVED,
  LedgerEntryType.PAYMENT_REVERSAL,
  LedgerEntryType.OPENING_BALANCE,
];
/** PAYMENT_RECEIVED (negative) + PAYMENT_REVERSAL (positive) summed is minus the net collections. */
const COLLECTION_TYPES = [LedgerEntryType.PAYMENT_RECEIVED, LedgerEntryType.PAYMENT_REVERSAL];
const netCollections = (sum: Prisma.Decimal | null | undefined) => (sum ?? ZERO).negated();

@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Period financial totals. `query` is either a named period or an inclusive from/to calendar-date pair. */
  async getFinancialSummary(query: { period?: string; from?: string; to?: string }, now: Date = new Date()) {
    const hasDates = query.from !== undefined || query.to !== undefined;
    if (query.period !== undefined && hasDates) {
      throw new BadRequestException('Use either period or from/to, not both');
    }
    if (query.period === undefined && !hasDates) {
      throw new BadRequestException('Provide period (today, yesterday, this-week, this-month) or from and to (YYYY-MM-DD)');
    }
    const range = query.period !== undefined ? istPeriod(query.period, now) : istRangeFromDates(query.from, query.to);
    return { period: this.describe(range, query.period), ...(await this.summarize(range)) };
  }

  private describe(range: IstRange, label?: string) {
    return {
      label: label ?? 'custom',
      from: range.from,
      to: range.to,
      start: range.start.toISOString(),
      end: range.end.toISOString(),
      timezone: REPORTING_TIMEZONE,
    };
  }

  private async summarize(range: IstRange) {
    const groups = await this.prisma.ledgerEntry.groupBy({
      by: ['type'],
      where: { type: { in: FINANCIAL_TYPES }, createdAt: { gte: range.start, lt: range.end } },
      orderBy: { type: 'asc' },
      _sum: { amount: true },
    });
    const sum = (type: LedgerEntryType) => groups.find((group) => group.type === type)?._sum.amount ?? ZERO;

    const gross = sum(LedgerEntryType.SESSION_DUE);
    const corrections = sum(LedgerEntryType.SESSION_CHARGE_CORRECTION);
    const received = sum(LedgerEntryType.PAYMENT_RECEIVED).negated();
    const reversals = sum(LedgerEntryType.PAYMENT_REVERSAL);
    return {
      grossBilledRevenue: moneyToNumber(gross),
      billedCorrections: moneyToNumber(corrections),
      adjustedBilledRevenue: moneyToNumber(gross.plus(corrections)),
      paymentsReceived: moneyToNumber(received),
      paymentReversals: moneyToNumber(reversals),
      netRecordedCollections: moneyToNumber(received.minus(reversals)),
      openingBalancesRecorded: moneyToNumber(sum(LedgerEntryType.OPENING_BALANCE)),
    };
  }

  /**
   * `totalSales` keeps its name for existing clients but now means adjusted billed revenue recorded today (IST);
   * it is a billing figure, not money collected (see netRecordedCollections).
   */
  async getDashboardSummary(now: Date = new Date()) {
    const range = istPeriod('today', now);
    const [financial, activeSessions, vendorsWithBalance] = await Promise.all([
      this.summarize(range),
      this.prisma.session.count({ where: { status: SessionStatus.ACTIVE } }),
      this.prisma.vendor.count({ where: { balance: { gt: 0 } } }),
    ]);

    return {
      totalSales: financial.adjustedBilledRevenue,
      grossBilledRevenue: financial.grossBilledRevenue,
      billedCorrections: financial.billedCorrections,
      adjustedBilledRevenue: financial.adjustedBilledRevenue,
      netRecordedCollections: financial.netRecordedCollections,
      activeSessions,
      vendorsWithBalance,
      date: range.start,
    };
  }

  /** Billed revenue per IST month of the billing event (original charges plus corrections as recorded). */
  async getMonthlySales() {
    const rows = await this.prisma.$queryRaw<Array<{ month: string; gross: string; corrections: string }>>`
      SELECT to_char(("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS "month",
             coalesce(sum("amount") FILTER (WHERE "type" = 'SESSION_DUE'), 0)::text AS "gross",
             coalesce(sum("amount") FILTER (WHERE "type" = 'SESSION_CHARGE_CORRECTION'), 0)::text AS "corrections"
      FROM "LedgerEntry"
      WHERE "type" IN ('SESSION_DUE', 'SESSION_CHARGE_CORRECTION')
      GROUP BY 1
      ORDER BY 1`;
    return rows.map((row) => {
      const gross = new Prisma.Decimal(row.gross);
      const corrections = new Prisma.Decimal(row.corrections);
      return {
        month: row.month,
        revenue: moneyToNumber(gross.plus(corrections)),
        grossBilled: moneyToNumber(gross),
        corrections: moneyToNumber(corrections),
      };
    });
  }

  /**
   * Units sold by plant over CLOSED sessions only (an active session is an estimate, not a result).
   * Revenue uses the prices captured at issue time; it is null when any sold unit has no recorded price.
   * Over-returned history is flagged, never presented as accurate.
   */
  async getTopPlants(limit = 100) {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const sold = await this.buildSoldAnalytics();

    return Array.from(sold.entries())
      .map(([plantId, line]) => ({
        plantId,
        name: line.name,
        totalSoldQuantity: line.sold,
        revenueAtIssuePrice:
          line.hasUnknownPrices || line.hasInvalidReturns ? null : moneyToNumber(line.revenue),
        hasUnknownPrices: line.hasUnknownPrices,
        hasInvalidReturns: line.hasInvalidReturns,
        revenueDecimal: line.revenue,
      }))
      .sort((left, right) => {
        if (right.totalSoldQuantity !== left.totalSoldQuantity) {
          return right.totalSoldQuantity - left.totalSoldQuantity;
        }
        return right.revenueDecimal.comparedTo(left.revenueDecimal);
      })
      .slice(0, safeLimit)
      .map(({ revenueDecimal, ...item }) => item);
  }

  /** Lifetime billed revenue per vendor from the ledger (original charges plus corrections). */
  async getVendorPerformance() {
    const [groups, vendors] = await Promise.all([
      this.prisma.ledgerEntry.groupBy({
        by: ['vendorId', 'type'],
        where: { type: { in: BILLED_TYPES } },
        orderBy: [{ vendorId: 'asc' }, { type: 'asc' }],
        _sum: { amount: true },
      }),
      this.prisma.vendor.findMany({ select: { id: true, name: true, balance: true, isActive: true } }),
    ]);

    const byVendor = new Map<string, { gross: Prisma.Decimal; corrections: Prisma.Decimal }>();
    for (const group of groups) {
      const entry = byVendor.get(group.vendorId) ?? { gross: ZERO, corrections: ZERO };
      const amount = group._sum.amount ?? ZERO;
      if (group.type === LedgerEntryType.SESSION_DUE) entry.gross = amount;
      else entry.corrections = amount;
      byVendor.set(group.vendorId, entry);
    }

    return vendors
      .filter((vendor) => byVendor.has(vendor.id))
      .map((vendor) => {
        const { gross, corrections } = byVendor.get(vendor.id) as { gross: Prisma.Decimal; corrections: Prisma.Decimal };
        return {
          vendorId: vendor.id,
          vendorName: vendor.name,
          lifetimeRevenue: gross.plus(corrections),
          grossBilled: gross,
          corrections,
          currentOutstandingBalance: vendor.balance,
          isActive: vendor.isActive,
        };
      })
      .sort((left, right) => right.lifetimeRevenue.comparedTo(left.lifetimeRevenue))
      .map((vendor) => mapMoney(vendor, 'lifetimeRevenue', 'grossBilled', 'corrections', 'currentOutstandingBalance'));
  }

  async getOperationalReport(now: Date = new Date()) {
    const range = istPeriod('today', now);
    const startOfDay = range.start;
    const endOfDay = range.end;

    const [issuedToday, returnedToday, financial, outstandingVendors, topIssuedGroups] =
      await Promise.all([
        this.prisma.issueItem.aggregate({
          where: { createdAt: { gte: startOfDay, lt: endOfDay } },
          _sum: { quantity: true },
        }),
        this.prisma.returnItem.aggregate({
          where: { createdAt: { gte: startOfDay, lt: endOfDay } },
          _sum: { quantity: true },
        }),
        this.summarize(range),
        this.prisma.vendor.findMany({
          where: { balance: { gt: 0 } },
          select: { id: true, name: true, phone: true, balance: true, isActive: true },
          orderBy: { balance: 'desc' },
        }),
        this.prisma.issueItem.groupBy({
          by: ['plantId'],
          where: { createdAt: { gte: startOfDay, lt: endOfDay } },
          _sum: { quantity: true },
          orderBy: { _sum: { quantity: 'desc' } },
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
      // Net of reversals; negative when earlier payments were reversed today. Recorded, not verified cash.
      todayCollections: financial.netRecordedCollections,
      todayPaymentsReceived: financial.paymentsReceived,
      todayPaymentReversals: financial.paymentReversals,
      vendorOutstandingSummary: {
        vendorCount: outstandingVendors.length,
        totalOutstanding: moneyToNumber(
          outstandingVendors.reduce((sum, vendor) => sum.plus(vendor.balance), ZERO),
        ),
        vendors: outstandingVendors.map((vendor) => mapMoney(vendor, 'balance')),
      },
      topMovingInventoryItems: topIssuedGroups.map((item) => {
        const plant = plantMap.get(item.plantId);
        const currentVendorPrice = plant ? moneyToNumber(plant.vendorPrice) : 0;
        return {
          plantId: item.plantId,
          name: plant?.name ?? 'Unknown',
          issuedQuantity: item._sum?.quantity ?? 0,
          // Today's catalogue price, not the price the units were issued at. `vendorPrice` is kept for older clients.
          vendorPrice: currentVendorPrice,
          currentVendorPrice,
        };
      }),
    };
  }

  async getOperationalInsights(days = 7, lowStockThreshold = 5, largeBalanceThreshold = 1000, now: Date = new Date()) {
    const safeDays = Math.max(1, Math.min(days, 90));
    const safeLowStockThreshold = Math.max(0, lowStockThreshold);
    const safeLargeBalanceThreshold = Math.max(0, largeBalanceThreshold);
    const todayStart = istDayStart(now);
    const since = new Date(todayStart.getTime() - (safeDays - 1) * DAY_MS);
    const today = istPeriod('today', now);
    const staleBefore = new Date(todayStart.getTime() - 30 * DAY_MS);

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
          createdAt: { gte: today.start, lt: today.end },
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

  /** Sold units and issue-price revenue per plant over CLOSED sessions, with explicit data-quality flags. */
  private async buildSoldAnalytics() {
    const [issueRows, returnedGroups] = await this.prisma.$transaction([
      this.prisma.issueItem.findMany({
        where: { session: { status: SessionStatus.CLOSED } },
        select: { sessionId: true, plantId: true, quantity: true, unitPrice: true, lotSeq: true },
      }),
      this.prisma.returnItem.groupBy({
        by: ['sessionId', 'plantId'],
        where: { session: { status: SessionStatus.CLOSED } },
        orderBy: [{ sessionId: 'asc' }, { plantId: 'asc' }],
        _sum: { quantity: true },
      }),
    ]);

    const plantIds = [...new Set(issueRows.map((item) => item.plantId))];
    const plants = await this.prisma.plant.findMany({
      where: { id: { in: plantIds } },
      select: { id: true, name: true },
    });
    const names = new Map(plants.map((plant) => [plant.id, plant.name]));

    const issuesBySession = new Map<string, typeof issueRows>();
    for (const row of issueRows) {
      const list = issuesBySession.get(row.sessionId) ?? [];
      list.push(row);
      issuesBySession.set(row.sessionId, list);
    }
    const returnsBySession = new Map<string, Array<{ plantId: string; quantity: number }>>();
    for (const group of returnedGroups) {
      const list = returnsBySession.get(group.sessionId) ?? [];
      list.push({ plantId: group.plantId, quantity: group._sum?.quantity ?? 0 });
      returnsBySession.set(group.sessionId, list);
    }

    const result = new Map<
      string,
      { name: string; sold: number; revenue: Prisma.Decimal; hasUnknownPrices: boolean; hasInvalidReturns: boolean }
    >();
    for (const sessionId of issuesBySession.keys()) {
      const lines = summarizeByPlant(issuesBySession.get(sessionId) ?? [], returnsBySession.get(sessionId) ?? []);
      for (const [plantId, line] of lines) {
        const name = names.get(plantId);
        if (name === undefined) continue; // plant never issued in a closed session
        const entry = result.get(plantId) ?? {
          name,
          sold: 0,
          revenue: ZERO,
          hasUnknownPrices: false,
          hasInvalidReturns: false,
        };
        if (line.overReturn) {
          entry.hasInvalidReturns = true; // contributes no units or revenue, and says so
        } else {
          entry.sold += line.sold;
          if (line.total === null) entry.hasUnknownPrices = true;
          else entry.revenue = entry.revenue.plus(line.total);
        }
        result.set(plantId, entry);
      }
    }
    return result;
  }

  private readGroupCount(count: true | { _all?: number } | undefined) {
    return typeof count === 'object' ? count._all ?? 0 : 0;
  }
}
