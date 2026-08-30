import { randomUUID } from "crypto";
import { HttpStatus } from "@nestjs/common";
import { IdempotentOperationType, Prisma } from "@prisma/client";
import { DomainError, DomainErrorCode } from "../errors/domain-error";

type TxClient = Prisma.TransactionClient;

export async function runIdempotent<T extends object>(
  tx: TxClient,
  operation: IdempotentOperationType,
  requestId: string | undefined,
  callback: () => Promise<T>,
): Promise<T> {
  if (!requestId) {
    return callback();
  }

  await acquireRequestLock(tx, requestId);

  const existing = await tx.idempotencyRecord.findUnique({
    where: { requestId },
  });

  if (existing?.response) {
    return existing.response as T;
  }

  if (existing) {
    throw new DomainError(
      DomainErrorCode.DuplicateRequest,
      "Request is already being processed",
      HttpStatus.CONFLICT,
    );
  }

  await tx.idempotencyRecord.create({
    data: {
      requestId,
      operation,
    },
  });

  const response = await callback();

  await tx.idempotencyRecord.update({
    where: { requestId },
    data: {
      response: JSON.parse(JSON.stringify(response)) as Prisma.InputJsonValue,
    },
  });

  return response;
}

async function acquireRequestLock(tx: TxClient, requestId: string) {
  await tx.$queryRaw<Array<{ locked: number }>>`
    WITH request_lock AS MATERIALIZED (
      SELECT pg_advisory_xact_lock(hashtextextended(${requestId}, 0))
    )
    SELECT 1 AS "locked"
    FROM request_lock
  `;
}

export function createOperationId() {
  return randomUUID();
}
