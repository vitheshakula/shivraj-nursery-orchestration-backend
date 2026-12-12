import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../../config/prisma.service";
import { CreateVendorDto } from "./dto/create-vendor.dto";
import { UpdateVendorDto } from "./dto/update-vendor.dto";
import { LedgerEntryType, SessionStatus } from "@prisma/client";
import { mapMoney, moneyToNumber } from "../../common/money/money";
import { sumLineTotals, summarizeByPlant } from "../../common/money/lots";

@Injectable()
export class VendorService {
  constructor(private readonly prisma: PrismaService) {}

  async create(createVendorDto: CreateVendorDto, actorId: string) {
    const vendor = await this.prisma.vendor.create({
      data: { ...createVendorDto, createdBy: actorId, updatedBy: actorId },
    });
    return mapMoney(vendor, "balance");
  }

  async findAll() {
    const vendors = await this.prisma.vendor.findMany({
      orderBy: { createdAt: "desc" },
    });
    return vendors.map((vendor) => mapMoney(vendor, "balance"));
  }

  async findOne(id: string) {
    return mapMoney(await this.findOneRow(id), "balance");
  }

  private async findOneRow(id: string) {
    const vendor = await this.prisma.vendor.findUnique({
      where: { id },
    });

    if (!vendor) {
      throw new NotFoundException(`Vendor with id ${id} not found`);
    }

    return vendor;
  }

  async update(id: string, updateVendorDto: UpdateVendorDto, actorId: string) {
    await this.findOneRow(id);

    const vendor = await this.prisma.vendor.update({
      where: { id },
      data: { ...updateVendorDto, updatedBy: actorId },
    });
    return mapMoney(vendor, "balance");
  }

  async remove(id: string) {
    const vendor = await this.findOneRow(id);

    const [sessionCount, paymentCount] = await this.prisma.$transaction([
      this.prisma.session.count({ where: { vendorId: id } }),
      this.prisma.payment.count({ where: { vendorId: id } }),
    ]);

    if (sessionCount > 0 || paymentCount > 0) {
      throw new BadRequestException(
        "Vendor with session or payment history cannot be deleted",
      );
    }

    await this.prisma.vendor.delete({
      where: { id },
    });

    return {
      id: vendor.id,
      deleted: true,
    };
  }

  async getSessionHistory(vendorId: string) {
    await this.findOneRow(vendorId);

    const sessions = await this.prisma.session.findMany({
      where: { vendorId },
      orderBy: { createdAt: "desc" },
      include: {
        issueItems: {
          select: { plantId: true, quantity: true, unitPrice: true, lotSeq: true },
        },
        returnItems: { select: { plantId: true, quantity: true } },
        ledgerEntries: {
          where: { type: LedgerEntryType.SESSION_DUE },
          select: { amount: true },
        },
      },
    });

    return sessions.map((session) => {
      const lines = [...summarizeByPlant(session.issueItems, session.returnItems).values()];
      const totalIssued = lines.reduce((sum, line) => sum + line.issued, 0);
      const totalReturned = lines.reduce((sum, line) => sum + line.returned, 0);
      // Closed: the charge written to the ledger at close, never repriced. Active: captured prices, FIFO.
      const bill =
        session.status === SessionStatus.CLOSED
          ? (session.ledgerEntries[0]?.amount ?? null)
          : lines.some((line) => line.overReturn)
            ? null
            : sumLineTotals(lines);

      return {
        id: session.id,
        status: session.status,
        createdAt: session.createdAt,
        closedAt: session.closedAt,
        totalIssued,
        totalReturned,
        totalSold: Math.max(totalIssued - totalReturned, 0),
        totalBill: bill === null ? null : moneyToNumber(bill),
      };
    });
  }

  async getLedgerHistory(vendorId: string, limit = 100) {
    await this.findOneRow(vendorId);

    const entries = await this.prisma.ledgerEntry.findMany({
      where: { vendorId },
      include: {
        session: {
          select: {
            id: true,
            status: true,
            createdAt: true,
            closedAt: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: Math.max(1, Math.min(limit, 500)),
    });
    return entries.map((entry) => mapMoney(entry, "amount"));
  }

  async getPaymentTimeline(vendorId: string, limit = 100) {
    await this.findOneRow(vendorId);

    const payments = await this.prisma.payment.findMany({
      where: { vendorId },
      orderBy: { createdAt: "desc" },
      take: Math.max(1, Math.min(limit, 500)),
    });
    return payments.map((payment) => mapMoney(payment, "amount"));
  }
}
