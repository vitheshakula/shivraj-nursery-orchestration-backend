-- Additive only: one new table. No existing table or row is changed.

-- CreateTable
CREATE TABLE "HeroSlide" (
    "id" TEXT NOT NULL,
    "mediaAssetId" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "focalX" DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    "focalY" DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HeroSlide_pkey" PRIMARY KEY ("id"),
    -- Added by hand: Prisma cannot express CHECK constraints.
    CONSTRAINT "HeroSlide_sortOrder_check" CHECK ("sortOrder" >= 0),
    CONSTRAINT "HeroSlide_focalX_check" CHECK ("focalX" >= 0 AND "focalX" <= 1),
    CONSTRAINT "HeroSlide_focalY_check" CHECK ("focalY" >= 0 AND "focalY" <= 1)
);

-- CreateIndex
CREATE UNIQUE INDEX "HeroSlide_mediaAssetId_key" ON "HeroSlide"("mediaAssetId");

-- CreateIndex
CREATE INDEX "HeroSlide_enabled_sortOrder_idx" ON "HeroSlide"("enabled", "sortOrder");

-- AddForeignKey
ALTER TABLE "HeroSlide" ADD CONSTRAINT "HeroSlide_mediaAssetId_fkey" FOREIGN KEY ("mediaAssetId") REFERENCES "MediaAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
