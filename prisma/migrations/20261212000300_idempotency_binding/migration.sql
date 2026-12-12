-- Additive only. No IdempotencyRecord is changed, moved or deleted.
--
-- Existing rows keep requestId (still globally unique) but have NULL actorId and payloadHash. They
-- are "legacy": the application never replays their stored response and never executes their
-- operation again; a request that reuses one gets HTTP 409 REQUEST_ID_REUSED. A legacy conflict can
-- therefore mean the original operation DID commit and its response cannot safely be replayed.
-- Clients must reconcile against server state instead of minting a new request ID and resubmitting.
--
-- No actor foreign key: deleting a user must not erase who made a historical request.
-- Production preflight: none required. The new enum values are not used inside this migration, as
-- PostgreSQL requires.

ALTER TYPE "IdempotentOperationType" ADD VALUE 'SESSION_START';
ALTER TYPE "IdempotentOperationType" ADD VALUE 'PHYSICAL_COUNT';

ALTER TABLE "IdempotencyRecord" ADD COLUMN "actorId" TEXT;
ALTER TABLE "IdempotencyRecord" ADD COLUMN "payloadHash" TEXT;
-- Added by hand: Prisma cannot express CHECK constraints.
ALTER TABLE "IdempotencyRecord" ADD CONSTRAINT "IdempotencyRecord_payloadHash_check" CHECK ("payloadHash" IS NULL OR "payloadHash" ~ '^[0-9a-f]{64}$');
