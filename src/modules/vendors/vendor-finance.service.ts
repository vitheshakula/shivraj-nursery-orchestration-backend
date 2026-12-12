import { BadRequestException, HttpStatus, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { IdempotentOperationType, LedgerEntryType, Prisma } from "@prisma/client";
import { PrismaService } from "../../config/prisma.service";
import { DomainError, DomainErrorCode } from "../../common/errors/domain-error";
import { runIdempotent } from "../../common/idempotency/idempotency.util";
import { MAX_MONEY, MIN_PAYMENT, moneyToNumber, toMoney } from "../../common/money/money";
import { requireReason } from "../../common/money/audit-text";

const ZERO = new Prisma.Decimal(0);

function requireRequestId(requestId: unknown): string {
  if (typeof requestId !== "string" || requestId.length === 0) {
    throw new DomainError(DomainErrorCode.RequestIdRequired, "A requestId is required for this operation");
  }
  return requestId;
}

/**
 * Audited vendor balance operations that add to the ledger without rewriting it.
 * Lock order: request advisory lock -> the original ledger row (corrections) -> the Vendor row.
 */
@Injectable()
export class VendorFinanceService {
  private readonly logger = new Logger(VendorFinanceService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * The outstanding amount a vendor already owed before it was onboarded here. Allowed once per vendor
   * (database-enforced) and only while the vendor has no ledger history and a zero balance, so it can
   * never be used to add debt to a vendor with recorded activity.
   */
  async recordOpeningBalance(
    vendorId: string,
    dto: { amount: unknown; reason: unknown; requestId?: string },
    actorId: string,
  ) {
    const requestId = requireRequestId(dto.requestId);
    const amount = toMoney(dto.amount, "amount");
    if (amount.lt(MIN_PAYMENT) || amount.gt(MAX_MONEY)) {
      throw new BadRequestException(`amount must be between 0.01 and ${MAX_MONEY.toFixed(2)}`);
    }
    const reason = requireReason(dto.reason);

    const result = await this.prisma.$transaction(async (tx) =>
      runIdempotent(
        tx,
        {
          operation: IdempotentOperationType.OPENING_BALANCE,
          requestId,
          actorId,
          intent: { vendorId, amount: amount.toNumber(), reason },
        },
        async () => {
          const vendor = await this.lockVendor(tx, vendorId);
          const history = await tx.ledgerEntry.count({ where: { vendorId } });
          if (history > 0 || !vendor.balance.isZero()) {
            throw new DomainError(
              DomainErrorCode.OpeningBalanceNotAllowed,
              "An opening balance can only be recorded once, for a vendor with no financial history",
              HttpStatus.CONFLICT,
            );
          }

          const entry = await tx.ledgerEntry.create({
            data: { vendorId, type: LedgerEntryType.OPENING_BALANCE, amount, notes: reason, createdBy: actorId },
          });
          const updated = await tx.vendor.update({ where: { id: vendorId }, data: { balance: { increment: amount } } });

          return {
            ledgerEntryId: entry.id,
            vendorId,
            type: entry.type,
            amount: moneyToNumber(amount),
            reason,
            createdBy: actorId,
            createdAt: entry.createdAt.toISOString(),
            vendorBalance: moneyToNumber(updated.balance),
          };
        },
      ),
    );

    this.logger.log(`Opening balance recorded: vendorId=${vendorId} ledgerEntryId=${result.ledgerEntryId} amount=${result.amount}`);
    return result;
  }

  /**
   * Corrects the charge of a closed session by appending a signed SESSION_CHARGE_CORRECTION entry that
   * references the original SESSION_DUE entry. The original entry, the session, and the issue and return
   * rows are never modified. Policy (pending owner confirmation): a correction that would take the vendor
   * balance below zero is refused; reverse the already-recorded payment first.
   */
  async correctSessionCharge(
    vendorId: string,
    dto: { ledgerEntryId: unknown; correctedAmount: unknown; reason: unknown; requestId?: string },
    actorId: string,
  ) {
    const requestId = requireRequestId(dto.requestId);
    const ledgerEntryId = typeof dto.ledgerEntryId === "string" && dto.ledgerEntryId.length > 0 && dto.ledgerEntryId.length <= 64 ? dto.ledgerEntryId : null;
    if (!ledgerEntryId) throw new BadRequestException("ledgerEntryId is required");
    const corrected = toMoney(dto.correctedAmount, "correctedAmount");
    if (corrected.lt(0) || corrected.gt(MAX_MONEY)) {
      throw new BadRequestException(`correctedAmount must be between 0 and ${MAX_MONEY.toFixed(2)}`);
    }
    const reason = requireReason(dto.reason);

    const result = await this.prisma.$transaction(async (tx) =>
      runIdempotent(
        tx,
        {
          operation: IdempotentOperationType.SESSION_CHARGE_CORRECTION,
          requestId,
          actorId,
          intent: { vendorId, ledgerEntryId, correctedAmount: corrected.toNumber(), reason },
        },
        async () => {
          // Row lock on the original charge: corrections of one charge are applied one at a time.
          const [original] = await tx.$queryRaw<
            Array<{ id: string; vendorId: string; sessionId: string | null; type: LedgerEntryType; amount: Prisma.Decimal }>
          >`SELECT "id", "vendorId", "sessionId", "type", "amount" FROM "LedgerEntry" WHERE "id" = ${ledgerEntryId} FOR UPDATE`;
          if (!original) throw new NotFoundException("Ledger entry not found");
          if (original.vendorId !== vendorId || original.type !== LedgerEntryType.SESSION_DUE || !original.sessionId) {
            throw new DomainError(
              DomainErrorCode.CorrectionNotAllowed,
              "Only a session charge (SESSION_DUE) of this vendor can be corrected",
              HttpStatus.UNPROCESSABLE_ENTITY,
            );
          }

          const prior = await tx.ledgerEntry.aggregate({ where: { correctsEntryId: original.id }, _sum: { amount: true } });
          const originalCharge = new Prisma.Decimal(original.amount);
          const effectiveBefore = originalCharge.plus(prior._sum.amount ?? ZERO);
          const delta = corrected.minus(effectiveBefore);
          if (delta.isZero()) {
            throw new DomainError(
              DomainErrorCode.CorrectionNotAllowed,
              "The session already has this charge",
              HttpStatus.UNPROCESSABLE_ENTITY,
            );
          }

          // One atomic conditional update: the balance can neither go below zero nor past the maximum.
          const changed = await tx.vendor.updateMany({
            where: delta.gt(0) ? { id: vendorId, balance: { lte: MAX_MONEY.minus(delta) } } : { id: vendorId, balance: { gte: delta.negated() } },
            data: { balance: { increment: delta } },
          });
          if (changed.count !== 1) {
            throw delta.gt(0)
              ? new DomainError(DomainErrorCode.MoneyRangeExceeded, `Vendor balance would exceed ${MAX_MONEY.toFixed(2)}`, HttpStatus.UNPROCESSABLE_ENTITY)
              : new DomainError(
                  DomainErrorCode.CorrectionNotAllowed,
                  "The correction would make the vendor balance negative (the charge appears to be already paid); reverse the affected payment first",
                  HttpStatus.UNPROCESSABLE_ENTITY,
                );
          }

          const entry = await tx.ledgerEntry.create({
            data: {
              vendorId,
              sessionId: original.sessionId,
              type: LedgerEntryType.SESSION_CHARGE_CORRECTION,
              amount: delta,
              correctsEntryId: original.id,
              notes: reason,
              createdBy: actorId,
            },
          });
          const updated = await tx.vendor.findUniqueOrThrow({ where: { id: vendorId }, select: { balance: true } });

          return {
            ledgerEntryId: entry.id,
            originalLedgerEntryId: original.id,
            sessionId: original.sessionId,
            vendorId,
            amount: moneyToNumber(delta),
            originalCharge: moneyToNumber(originalCharge),
            effectiveCharge: moneyToNumber(corrected),
            reason,
            createdBy: actorId,
            createdAt: entry.createdAt.toISOString(),
            vendorBalance: moneyToNumber(updated.balance),
          };
        },
      ),
    );

    this.logger.log(`Session charge corrected: vendorId=${vendorId} ledgerEntryId=${result.ledgerEntryId} delta=${result.amount}`);
    return result;
  }

  private async lockVendor(tx: Prisma.TransactionClient, vendorId: string) {
    const [vendor] = await tx.$queryRaw<Array<{ id: string; balance: Prisma.Decimal }>>`
      SELECT "id", "balance" FROM "Vendor" WHERE "id" = ${vendorId} FOR NO KEY UPDATE`;
    if (!vendor) throw new NotFoundException("Vendor not found");
    return { id: vendor.id, balance: new Prisma.Decimal(vendor.balance) };
  }
}
