-- AlterTable
ALTER TABLE "MediaAsset" ADD COLUMN "storageKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "MediaAsset_storageKey_key" ON "MediaAsset"("storageKey");
