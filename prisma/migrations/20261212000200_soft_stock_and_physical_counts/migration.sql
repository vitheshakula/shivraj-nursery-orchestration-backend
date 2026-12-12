-- Additive only. No row is changed or removed, and no CHECK(currentStock >= 0) is added:
-- recorded stock may be negative.
--
-- Every existing plant becomes UNVERIFIED (the column default); nothing is promoted to TRACKED
-- from its existing recorded quantity. No opening stock or count history is fabricated.
--
-- Production preflight: none required (no uniqueness or data conditions). ALTER TABLE ... ADD COLUMN
-- with a constant default is a metadata-only change on PostgreSQL 11+. The new enum value is added
-- here but not used in this migration, as PostgreSQL requires.

CREATE TYPE "StockStatus" AS ENUM ('UNVERIFIED', 'TRACKED');

ALTER TABLE "Plant" ADD COLUMN "stockStatus" "StockStatus" NOT NULL DEFAULT 'UNVERIFIED';

ALTER TYPE "InventoryMovementType" ADD VALUE 'PHYSICAL_COUNT';

-- Absolute physically counted quantity; NULL for every non-count movement.
ALTER TABLE "InventoryMovement" ADD COLUMN "countedQuantity" INTEGER;
-- Added by hand: Prisma cannot express CHECK constraints.
ALTER TABLE "InventoryMovement" ADD CONSTRAINT "InventoryMovement_countedQuantity_check" CHECK ("countedQuantity" IS NULL OR "countedQuantity" >= 0);
