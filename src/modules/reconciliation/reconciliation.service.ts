import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../config/prisma.service';
import { mapMoney, moneyToNumber } from '../../common/money/money';

@Injectable()
export class ReconciliationService {
  constructor(private readonly prisma: PrismaService) {}

  async getStockReconciliation() {
    const [plants, movementGroups] = await this.prisma.$transaction([
      this.prisma.plant.findMany({
        select: {
          id: true,
          name: true,
          currentStock: true,
          stockStatus: true,
          updatedAt: true,
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.inventoryMovement.groupBy({
        by: ['itemId'],
        orderBy: { itemId: 'asc' },
        _sum: { quantity: true },
        _count: { _all: true },
      }),
    ]);

    const movementStockByItem = new Map(
      movementGroups.map((item) => [item.itemId, item._sum?.quantity ?? 0]),
    );
    const movementCountByItem = new Map(
      movementGroups.map((item) => [item.itemId, typeof item._count === 'object' ? item._count._all ?? 0 : 0]),
    );

    return plants.map((plant) => {
      const movementDerivedStock = movementStockByItem.get(plant.id) ?? 0;
      const discrepancy = plant.currentStock - movementDerivedStock;
      // Negative recorded stock is a valid state (recorded, not physical). Drift means stock and history disagree.
      const hasMovementHistory = (movementCountByItem.get(plant.id) ?? 0) > 0;

      return {
        itemId: plant.id,
        name: plant.name,
        stockStatus: plant.stockStatus,
        storedStock: plant.currentStock,
        movementDerivedStock,
        discrepancy,
        hasDrift: discrepancy !== 0,
        // Missing opening history is reported, never invented.
        hasMovementHistory,
        driftReason: discrepancy === 0 ? null : hasMovementHistory ? 'MOVEMENT_TOTAL_MISMATCH' : 'NO_MOVEMENT_HISTORY',
        updatedAt: plant.updatedAt,
      };
    });
  }

  async getBalanceReconciliation() {
    const [vendors, ledgerGroups] = await this.prisma.$transaction([
      this.prisma.vendor.findMany({
        select: {
          id: true,
          name: true,
          phone: true,
          balance: true,
          updatedAt: true,
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.ledgerEntry.groupBy({
        by: ['vendorId'],
        orderBy: { vendorId: 'asc' },
        _sum: { amount: true },
      }),
    ]);

    const ledgerBalanceByVendor = new Map(
      ledgerGroups.map((item) => [item.vendorId, item._sum?.amount ?? new Prisma.Decimal(0)]),
    );

    return vendors.map((vendor) => {
      const ledgerDerivedBalance = ledgerBalanceByVendor.get(vendor.id) ?? new Prisma.Decimal(0);
      // Exact Decimal comparison: any difference at all is drift, there is no tolerance.
      const discrepancy = vendor.balance.minus(ledgerDerivedBalance);

      return {
        vendorId: vendor.id,
        name: vendor.name,
        phone: vendor.phone,
        storedBalance: moneyToNumber(vendor.balance),
        ledgerDerivedBalance: moneyToNumber(ledgerDerivedBalance),
        discrepancy: moneyToNumber(discrepancy),
        hasDrift: !discrepancy.isZero(),
        updatedAt: vendor.updatedAt,
      };
    });
  }

  async getSummary() {
    const [stock, balances, integrity] = await Promise.all([
      this.getStockReconciliation(),
      this.getBalanceReconciliation(),
      this.getIntegrityChecks(),
    ]);

    const stockDrift = stock.filter((item) => item.hasDrift);
    const balanceDrift = balances.filter((item) => item.hasDrift);

    return {
      stockItemsChecked: stock.length,
      stockDriftCount: stockDrift.length,
      balanceAccountsChecked: balances.length,
      balanceDriftCount: balanceDrift.length,
      integrityIssueCount: integrity.issueCount,
      hasOperationalDrift: stockDrift.length > 0 || balanceDrift.length > 0 || integrity.issueCount > 0,
    };
  }

  /**
   * Read-only diagnostics over ledger, payment, session and return history. Nothing is repaired or changed; each
   * issue names the affected records so a person can decide what to do. Problems the database already forbids
   * (duplicate SESSION_DUE, a second ACTIVE session, a second reversal) are not re-checked.
   */
  async getIntegrityChecks(limitPerCheck = 200) {
    const limit = Math.max(1, Math.min(limitPerCheck, 1000));
    const [
      paymentGroups,
      receiptGroups,
      badReversals,
      lateOpening,
      badOpening,
      missingCharges,
      negativeCharges,
      badOrigins,
      negativeEffective,
      overReturns,
      strangerReturns,
      inactiveActive,
      unknownPrices,
    ] = await Promise.all([
      this.prisma.payment.groupBy({
        by: ['vendorId', 'amount'],
        orderBy: [{ vendorId: 'asc' }, { amount: 'asc' }],
        _count: { _all: true },
      }),
      this.prisma.ledgerEntry.groupBy({
        by: ['vendorId', 'amount'],
        where: { type: 'PAYMENT_RECEIVED' },
        orderBy: [{ vendorId: 'asc' }, { amount: 'asc' }],
        _count: { _all: true },
      }),
      this.prisma.$queryRaw<Array<{ id: string; vendorId: string; paymentId: string | null }>>`
        SELECT r."id", r."vendorId", r."reversesPaymentId" AS "paymentId"
        FROM "LedgerEntry" r LEFT JOIN "Payment" p ON p."id" = r."reversesPaymentId"
        WHERE r."type" = 'PAYMENT_REVERSAL'
          AND (p."id" IS NULL OR p."vendorId" <> r."vendorId" OR p."amount" <> r."amount")
        ORDER BY r."createdAt" LIMIT ${limit}`,
      this.prisma.$queryRaw<Array<{ id: string; vendorId: string }>>`
        SELECT o."id", o."vendorId" FROM "LedgerEntry" o
        WHERE o."type" = 'OPENING_BALANCE' AND EXISTS (
          SELECT 1 FROM "LedgerEntry" x
          WHERE x."vendorId" = o."vendorId" AND x."id" <> o."id" AND x."createdAt" < o."createdAt")
        ORDER BY o."createdAt" LIMIT ${limit}`,
      this.prisma.$queryRaw<Array<{ id: string; vendorId: string }>>`
        SELECT "id", "vendorId" FROM "LedgerEntry"
        WHERE "type" = 'OPENING_BALANCE' AND "amount" <= 0 ORDER BY "createdAt" LIMIT ${limit}`,
      this.prisma.$queryRaw<Array<{ id: string; vendorId: string }>>`
        SELECT s."id", s."vendorId" FROM "Session" s
        WHERE s."status" = 'CLOSED' AND NOT EXISTS (
          SELECT 1 FROM "LedgerEntry" l WHERE l."sessionId" = s."id" AND l."type" = 'SESSION_DUE')
        ORDER BY s."closedAt" LIMIT ${limit}`,
      this.prisma.$queryRaw<Array<{ id: string; vendorId: string; sessionId: string | null }>>`
        SELECT "id", "vendorId", "sessionId" FROM "LedgerEntry"
        WHERE "type" = 'SESSION_DUE' AND "amount" < 0 ORDER BY "createdAt" LIMIT ${limit}`,
      this.prisma.$queryRaw<Array<{ id: string; vendorId: string; sessionId: string | null }>>`
        SELECT c."id", c."vendorId", c."sessionId"
        FROM "LedgerEntry" c LEFT JOIN "LedgerEntry" o ON o."id" = c."correctsEntryId"
        WHERE c."type" = 'SESSION_CHARGE_CORRECTION'
          AND (o."id" IS NULL OR o."type" <> 'SESSION_DUE' OR o."vendorId" <> c."vendorId"
               OR o."sessionId" IS DISTINCT FROM c."sessionId")
        ORDER BY c."createdAt" LIMIT ${limit}`,
      this.prisma.$queryRaw<Array<{ id: string; vendorId: string; sessionId: string | null }>>`
        SELECT d."id", d."vendorId", d."sessionId" FROM "LedgerEntry" d
        WHERE d."type" = 'SESSION_DUE' AND d."amount" + COALESCE((
          SELECT sum(c."amount") FROM "LedgerEntry" c
          WHERE c."correctsEntryId" = d."id" AND c."type" = 'SESSION_CHARGE_CORRECTION'), 0) < 0
          AND EXISTS (SELECT 1 FROM "LedgerEntry" c WHERE c."correctsEntryId" = d."id")
        ORDER BY d."createdAt" LIMIT ${limit}`,
      this.prisma.$queryRaw<Array<{ sessionId: string; plantId: string; vendorId: string }>>`
        SELECT r."sessionId", r."plantId", s."vendorId"
        FROM (SELECT "sessionId", "plantId", sum("quantity") AS q FROM "ReturnItem" GROUP BY 1, 2) r
        JOIN (SELECT "sessionId", "plantId", sum("quantity") AS q FROM "IssueItem" GROUP BY 1, 2) i
          ON i."sessionId" = r."sessionId" AND i."plantId" = r."plantId"
        JOIN "Session" s ON s."id" = r."sessionId"
        WHERE r.q > i.q ORDER BY s."createdAt" LIMIT ${limit}`,
      this.prisma.$queryRaw<Array<{ sessionId: string; plantId: string; vendorId: string }>>`
        SELECT r."sessionId", r."plantId", s."vendorId"
        FROM (SELECT DISTINCT "sessionId", "plantId" FROM "ReturnItem") r
        JOIN "Session" s ON s."id" = r."sessionId"
        WHERE NOT EXISTS (
          SELECT 1 FROM "IssueItem" i WHERE i."sessionId" = r."sessionId" AND i."plantId" = r."plantId")
        ORDER BY s."createdAt" LIMIT ${limit}`,
      this.prisma.$queryRaw<Array<{ id: string; vendorId: string }>>`
        SELECT s."id", s."vendorId" FROM "Session" s JOIN "Vendor" v ON v."id" = s."vendorId"
        WHERE s."status" = 'ACTIVE' AND v."isActive" = false ORDER BY s."createdAt" LIMIT ${limit}`,
      this.prisma.$queryRaw<Array<{ sessionId: string; plantId: string; vendorId: string }>>`
        SELECT DISTINCT i."sessionId", i."plantId", s."vendorId"
        FROM "IssueItem" i JOIN "Session" s ON s."id" = i."sessionId"
        WHERE i."unitPrice" IS NULL LIMIT ${limit}`,
    ]);

    type Severity = 'ERROR' | 'WARNING';
    interface Issue {
      code: string;
      severity: Severity;
      message: string;
      vendorId?: string;
      sessionId?: string;
      plantId?: string;
      ledgerEntryId?: string;
      paymentId?: string;
    }
    const issues: Issue[] = [];
    const add = (issue: Issue) => issues.push(issue);

    // Payments pair with PAYMENT_RECEIVED entries by vendor and exact amount (entries carry no payment id).
    const key = (vendorId: string, amount: Prisma.Decimal) => `${vendorId}|${amount.abs().toFixed(2)}`;
    const paymentsLeft = new Map<string, { vendorId: string; n: number }>();
    for (const g of paymentGroups) {
      paymentsLeft.set(key(g.vendorId, g.amount), { vendorId: g.vendorId, n: typeof g._count === 'object' ? g._count._all ?? 0 : 0 });
    }
    const receiptsLeft = new Map<string, { vendorId: string; n: number }>();
    for (const g of receiptGroups) {
      const k = key(g.vendorId, g.amount);
      const n = typeof g._count === 'object' ? g._count._all ?? 0 : 0;
      const matched = Math.min(n, paymentsLeft.get(k)?.n ?? 0);
      if (matched > 0) (paymentsLeft.get(k) as { n: number }).n -= matched;
      if (n - matched > 0) receiptsLeft.set(k, { vendorId: g.vendorId, n: n - matched });
    }
    const leftoverByVendor = (m: Map<string, { vendorId: string; n: number }>) => {
      const out = new Map<string, number>();
      for (const v of m.values()) if (v.n > 0) out.set(v.vendorId, (out.get(v.vendorId) ?? 0) + v.n);
      return out;
    };
    const unpaid = leftoverByVendor(paymentsLeft);
    const orphan = leftoverByVendor(receiptsLeft);
    for (const vendorId of new Set([...unpaid.keys(), ...orphan.keys()])) {
      if (unpaid.has(vendorId) && orphan.has(vendorId)) {
        add({ code: 'PAYMENT_LEDGER_AMOUNT_MISMATCH', severity: 'ERROR', vendorId, message: 'A payment and its ledger receipt disagree on the amount.' });
      } else if (unpaid.has(vendorId)) {
        add({ code: 'PAYMENT_LEDGER_MISSING', severity: 'ERROR', vendorId, message: 'A payment has no PAYMENT_RECEIVED ledger entry.' });
      } else {
        add({ code: 'PAYMENT_LEDGER_DUPLICATE', severity: 'ERROR', vendorId, message: 'A PAYMENT_RECEIVED ledger entry has no matching payment (duplicate or orphaned).' });
      }
    }
    for (const r of badReversals) add({ code: 'REVERSAL_MISMATCH', severity: 'ERROR', vendorId: r.vendorId, ledgerEntryId: r.id, paymentId: r.paymentId ?? undefined, message: 'Payment reversal does not match a payment of the same vendor and amount.' });
    for (const r of lateOpening) add({ code: 'OPENING_BALANCE_NOT_FIRST', severity: 'ERROR', vendorId: r.vendorId, ledgerEntryId: r.id, message: 'Opening balance was recorded after other ledger activity.' });
    for (const r of badOpening) add({ code: 'OPENING_BALANCE_NOT_POSITIVE', severity: 'ERROR', vendorId: r.vendorId, ledgerEntryId: r.id, message: 'Opening balance is zero or negative.' });
    for (const r of missingCharges) add({ code: 'SESSION_CHARGE_MISSING', severity: 'ERROR', vendorId: r.vendorId, sessionId: r.id, message: 'Closed session has no SESSION_DUE charge.' });
    for (const r of negativeCharges) add({ code: 'SESSION_CHARGE_NEGATIVE', severity: 'ERROR', vendorId: r.vendorId, ledgerEntryId: r.id, sessionId: r.sessionId ?? undefined, message: 'Ordinary session charge is negative.' });
    for (const r of badOrigins) add({ code: 'CORRECTION_INVALID_ORIGINAL', severity: 'ERROR', vendorId: r.vendorId, ledgerEntryId: r.id, sessionId: r.sessionId ?? undefined, message: 'Charge correction does not reference a SESSION_DUE of the same vendor and session.' });
    for (const r of negativeEffective) add({ code: 'CORRECTION_NEGATIVE_CHARGE', severity: 'ERROR', vendorId: r.vendorId, ledgerEntryId: r.id, sessionId: r.sessionId ?? undefined, message: 'Corrections reduce a session charge below zero.' });
    for (const r of overReturns) add({ code: 'RETURN_EXCEEDS_ISSUED', severity: 'ERROR', vendorId: r.vendorId, sessionId: r.sessionId, plantId: r.plantId, message: 'More units were returned than issued for this plant in the session.' });
    for (const r of strangerReturns) add({ code: 'RETURN_PLANT_NOT_ISSUED', severity: 'ERROR', vendorId: r.vendorId, sessionId: r.sessionId, plantId: r.plantId, message: 'A return references a plant never issued in the session.' });
    for (const r of inactiveActive) add({ code: 'INACTIVE_VENDOR_ACTIVE_SESSION', severity: 'WARNING', vendorId: r.vendorId, sessionId: r.id, message: 'Inactive vendor still has an ACTIVE session.' });
    for (const r of unknownPrices) add({ code: 'UNKNOWN_ISSUE_PRICE', severity: 'WARNING', vendorId: r.vendorId, sessionId: r.sessionId, plantId: r.plantId, message: 'Issued before prices were captured; the historical value cannot be calculated.' });

    return { issueCount: issues.length, issues };
  }

  async getAdjustmentHistory(limit = 100) {
    const safeLimit = Math.max(1, Math.min(limit, 500));

    const [inventoryAdjustments, ledgerCorrections] = await this.prisma.$transaction([
      this.prisma.inventoryMovement.findMany({
        where: {
          type: { in: ['ADJUSTMENT', 'DAMAGE'] },
        },
        include: {
          plant: {
            select: {
              id: true,
              name: true,
              currentStock: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: safeLimit,
      }),
      this.prisma.ledgerEntry.findMany({
        where: {
          type: {
            in: [
              'BALANCE_ADJUSTMENT',
              'MANUAL_CORRECTION',
              'REFUND',
              'OPENING_BALANCE',
              'PAYMENT_REVERSAL',
              'SESSION_CHARGE_CORRECTION',
            ],
          },
        },
        include: {
          vendor: {
            select: {
              id: true,
              name: true,
              balance: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: safeLimit,
      }),
    ]);

    return {
      inventoryAdjustments,
      ledgerCorrections: ledgerCorrections.map((entry) => ({
        ...mapMoney(entry, 'amount'),
        vendor: mapMoney(entry.vendor, 'balance'),
      })),
    };
  }
}
