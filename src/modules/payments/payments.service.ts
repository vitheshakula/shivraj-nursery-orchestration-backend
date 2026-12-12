import { BadRequestException, HttpStatus, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { IdempotentOperationType, LedgerEntryType, Prisma } from "@prisma/client";
import { PrismaService } from "../../config/prisma.service";
import { MAX_MONEY, MIN_PAYMENT, mapMoney, moneyToNumber, toMoney } from "../../common/money/money";
import { requireReason } from "../../common/money/audit-text";
import { DomainError, DomainErrorCode } from "../../common/errors/domain-error";
import { runIdempotent } from "../../common/idempotency/idempotency.util";
import { CreatePaymentDto } from "./dto/create-payment.dto";

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async create(createPaymentDto: CreatePaymentDto, actorId: string) {
    // The DTO already yields a Decimal; direct service callers may pass a number or string.
    const amount = toMoney(createPaymentDto.amount, "amount");
    if (amount.lt(MIN_PAYMENT) || amount.gt(MAX_MONEY)) {
      throw new BadRequestException("amount must be between 0.01 and 9999999999.99");
    }
    const result = await this.prisma.$transaction(async (tx) =>
      runIdempotent(
        tx,
        {
          operation: IdempotentOperationType.PAYMENT_CREATE,
          requestId: createPaymentDto.requestId,
          actorId,
          intent: {
            vendorId: createPaymentDto.vendorId,
            // JSON-number form keeps the request identity identical to the pre-Decimal build.
            amount: amount.toNumber(),
            mode: createPaymentDto.mode,
          },
        },
        async () => {
          const vendor = await tx.vendor.findUnique({
            where: { id: createPaymentDto.vendorId },
            select: { id: true },
          });

          if (!vendor) {
            throw new NotFoundException("Vendor not found");
          }

          const updateResult = await tx.vendor.updateMany({
            where: {
              id: createPaymentDto.vendorId,
              balance: {
                gte: amount,
              },
            },
            data: {
              balance: {
                decrement: amount,
              },
            },
          });

          if (updateResult.count !== 1) {
            throw new DomainError(
              DomainErrorCode.OverpaymentNotAllowed,
              "Payment amount exceeds vendor outstanding balance",
            );
          }

          const payment = await tx.payment.create({
            data: {
              vendorId: createPaymentDto.vendorId,
              amount,
              mode: createPaymentDto.mode,
              createdBy: actorId,
            },
          });

          await tx.ledgerEntry.create({
            data: {
              vendorId: createPaymentDto.vendorId,
              type: LedgerEntryType.PAYMENT_RECEIVED,
              amount: amount.negated(),
              notes: `Payment received via ${createPaymentDto.mode}`,
              createdBy: actorId,
            },
          });

          const updatedVendor = await tx.vendor.findUniqueOrThrow({
            where: { id: createPaymentDto.vendorId },
          });

          // Numbers are produced here, before the response is stored for replay.
          return {
            payment: mapMoney(payment, "amount"),
            updatedVendor: mapMoney(updatedVendor, "balance"),
          };
        },
      ),
    );

    this.logger.log(
      `Payment created: paymentId=${result.payment.id} vendorId=${result.payment.vendorId} amount=${result.payment.amount} mode=${result.payment.mode}`,
    );

    return {
      ...result.payment,
      vendorBalance: result.updatedVendor.balance,
    };
  }

  /**
   * Full reversal of one recorded payment: the original payment and its ledger entry stay as they are, and a
   * PAYMENT_REVERSAL entry adds the amount back to the vendor's outstanding balance. The database allows one
   * reversal per payment. No refund or external transfer is initiated.
   * Lock order: request advisory lock -> Payment row -> Vendor row.
   */
  async reverse(paymentId: string, dto: { reason: unknown; requestId?: string }, actorId: string) {
    if (typeof dto.requestId !== "string" || dto.requestId.length === 0) {
      throw new DomainError(DomainErrorCode.RequestIdRequired, "A requestId is required for this operation");
    }
    const reason = requireReason(dto.reason);

    const result = await this.prisma.$transaction(async (tx) =>
      runIdempotent(
        tx,
        {
          operation: IdempotentOperationType.PAYMENT_REVERSAL,
          requestId: dto.requestId,
          actorId,
          intent: { paymentId, reason },
        },
        async () => {
          const [payment] = await tx.$queryRaw<Array<{ id: string; vendorId: string; amount: Prisma.Decimal }>>`
            SELECT "id", "vendorId", "amount" FROM "Payment" WHERE "id" = ${paymentId} FOR UPDATE`;
          if (!payment) {
            throw new NotFoundException("Payment not found");
          }

          // Read after the row lock: a concurrent reversal that committed first is visible here, and the
          // unique index on reversesPaymentId is the backstop.
          const already = await tx.ledgerEntry.findUnique({
            where: { reversesPaymentId: paymentId },
            select: { id: true },
          });
          if (already) {
            throw new DomainError(
              DomainErrorCode.PaymentAlreadyReversed,
              "This payment has already been reversed",
              HttpStatus.CONFLICT,
            );
          }

          const amount = new Prisma.Decimal(payment.amount);
          const restored = await tx.vendor.updateMany({
            where: { id: payment.vendorId, balance: { lte: MAX_MONEY.minus(amount) } },
            data: { balance: { increment: amount } },
          });
          if (restored.count !== 1) {
            throw new DomainError(
              DomainErrorCode.MoneyRangeExceeded,
              `Vendor balance would exceed ${MAX_MONEY.toFixed(2)}`,
              HttpStatus.UNPROCESSABLE_ENTITY,
            );
          }

          const entry = await tx.ledgerEntry.create({
            data: {
              vendorId: payment.vendorId,
              type: LedgerEntryType.PAYMENT_REVERSAL,
              amount,
              reversesPaymentId: paymentId,
              notes: reason,
              createdBy: actorId,
            },
          });
          const vendor = await tx.vendor.findUniqueOrThrow({ where: { id: payment.vendorId }, select: { balance: true } });

          return {
            ledgerEntryId: entry.id,
            paymentId,
            vendorId: payment.vendorId,
            amount: moneyToNumber(amount),
            reason,
            createdBy: actorId,
            createdAt: entry.createdAt.toISOString(),
            vendorBalance: moneyToNumber(vendor.balance),
          };
        },
      ),
    );

    this.logger.log(`Payment reversed: paymentId=${paymentId} vendorId=${result.vendorId} amount=${result.amount}`);
    return result;
  }

  async findByVendor(vendorId: string) {
    const vendor = await this.prisma.vendor.findUnique({
      where: { id: vendorId },
    });

    if (!vendor) {
      throw new NotFoundException("Vendor not found");
    }

    const payments = await this.prisma.payment.findMany({
      where: { vendorId },
      orderBy: { createdAt: "desc" },
      include: { reversal: { select: { id: true, createdAt: true } } },
    });
    return payments.map((payment) => mapMoney(payment, "amount"));
  }
}
