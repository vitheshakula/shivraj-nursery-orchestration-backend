import { BadRequestException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { IdempotentOperationType, LedgerEntryType } from "@prisma/client";
import { PrismaService } from "../../config/prisma.service";
import { MAX_MONEY, MIN_PAYMENT, mapMoney, toMoney } from "../../common/money/money";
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
    });
    return payments.map((payment) => mapMoney(payment, "amount"));
  }
}
