import { createHash, randomUUID } from "crypto";
import { HttpStatus } from "@nestjs/common";
import { IdempotentOperationType, Prisma } from "@prisma/client";
import { DomainError, DomainErrorCode } from "../errors/domain-error";

type TxClient = Prisma.TransactionClient;

export const REQUIRE_REQUEST_ID_ENV = "IDEMPOTENCY_REQUIRE_REQUEST_ID";

/** Unset, empty or "false": request ids stay optional. "true": mandatory. Anything else is a misconfiguration. */
export function readRequireRequestId(env: NodeJS.ProcessEnv = process.env) {
  const value = env[REQUIRE_REQUEST_ID_ENV]?.trim().toLowerCase();
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new Error(`${REQUIRE_REQUEST_ID_ENV} must be "true" or "false"`);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalize(item)));
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) sorted[key] = canonicalize(item);
    }
    return sorted;
  }
  return value;
}

/**
 * SHA-256 of the operation plus an explicit intent object (target ids and every input that
 * changes persisted data, with the service's effective defaults applied). Object key order does
 * not matter, array order does, an omitted field differs from an explicit null, and strings are
 * never trimmed. requestId is never part of the intent.
 */
export function canonicalPayloadHash(
  operation: IdempotentOperationType,
  intent: unknown,
) {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize({ v: 1, operation, intent })))
    .digest("hex");
}

export interface IdempotencyBinding {
  operation: IdempotentOperationType;
  requestId: string | undefined;
  actorId: string;
  intent: unknown;
}

export async function runIdempotent<T extends object>(
  tx: TxClient,
  binding: IdempotencyBinding,
  callback: () => Promise<T>,
): Promise<T> {
  const { operation, requestId, actorId, intent } = binding;

  if (!requestId) {
    if (readRequireRequestId()) {
      throw new DomainError(
        DomainErrorCode.RequestIdRequired,
        "A requestId is required for this operation",
      );
    }
    return callback();
  }

  await acquireRequestLock(tx, requestId);

  const payloadHash = canonicalPayloadHash(operation, intent);
  const existing = await tx.idempotencyRecord.findUnique({
    where: { requestId },
  });

  if (existing) {
    // Legacy rows (no actor or hash) can never be verified, so they never match. The message is
    // deliberately generic: it must not reveal which part differed or anything about the original.
    if (
      existing.operation !== operation ||
      existing.actorId !== actorId ||
      existing.payloadHash === null ||
      existing.payloadHash !== payloadHash
    ) {
      throw new DomainError(
        DomainErrorCode.RequestIdReused,
        "This request ID cannot be used for this request",
        HttpStatus.CONFLICT,
      );
    }

    if (existing.response) {
      return existing.response as T;
    }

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
      actorId,
      payloadHash,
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
