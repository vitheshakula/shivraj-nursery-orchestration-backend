-- Shared platform foundation. Review before applying; historical actor fields remain nullable.

ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'MANAGER';

CREATE TYPE "UserStatus" AS ENUM ('ACTIVE', 'DISABLED');
CREATE TYPE "EnquiryType" AS ENUM ('CONTACT', 'BULK_ORDER');
CREATE TYPE "EnquiryStatus" AS ENUM ('NEW', 'IN_PROGRESS', 'RESOLVED', 'CLOSED');

ALTER TABLE "User"
  ADD COLUMN "status" "UserStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "lastLoginAt" TIMESTAMP(3),
  ADD COLUMN "lastActiveAt" TIMESTAMP(3);

ALTER TABLE "Vendor"
  ADD COLUMN "createdBy" TEXT,
  ADD COLUMN "updatedBy" TEXT;

ALTER TABLE "Category"
  ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "createdBy" TEXT;

ALTER TABLE "Plant"
  ADD COLUMN "createdBy" TEXT,
  ADD COLUMN "updatedBy" TEXT;

ALTER TABLE "IssueItem" ADD COLUMN "createdBy" TEXT;
ALTER TABLE "ReturnItem" ADD COLUMN "createdBy" TEXT;
ALTER TABLE "Payment" ADD COLUMN "createdBy" TEXT;

CREATE TABLE "PublicPlantProfile" (
  "id" TEXT NOT NULL,
  "plantId" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "botanicalName" TEXT,
  "shortDescription" TEXT,
  "description" TEXT,
  "careInformation" TEXT,
  "featured" BOOLEAN NOT NULL DEFAULT false,
  "published" BOOLEAN NOT NULL DEFAULT false,
  "retailVisible" BOOLEAN NOT NULL DEFAULT true,
  "bulkVisible" BOOLEAN NOT NULL DEFAULT false,
  "availabilityLabel" TEXT,
  "seoTitle" TEXT,
  "seoDescription" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "publishedAt" TIMESTAMP(3),
  CONSTRAINT "PublicPlantProfile_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Product" (
  "id" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "shortDescription" TEXT,
  "description" TEXT,
  "featured" BOOLEAN NOT NULL DEFAULT false,
  "published" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "publishedAt" TIMESTAMP(3),
  CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "GardeningService" (
  "id" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "shortDescription" TEXT,
  "description" TEXT,
  "featured" BOOLEAN NOT NULL DEFAULT false,
  "published" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "publishedAt" TIMESTAMP(3),
  CONSTRAINT "GardeningService_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SiteSettings" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "siteName" TEXT NOT NULL,
  "tagline" TEXT,
  "phone" TEXT,
  "email" TEXT,
  "address" TEXT,
  "seoTitle" TEXT,
  "seoDescription" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SiteSettings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MediaAsset" (
  "id" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "altText" TEXT,
  "caption" TEXT,
  "mimeType" TEXT,
  "width" INTEGER,
  "height" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MediaAsset_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Enquiry" (
  "id" TEXT NOT NULL,
  "type" "EnquiryType" NOT NULL,
  "status" "EnquiryStatus" NOT NULL DEFAULT 'NEW',
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "enquiryType" TEXT,
  "subject" TEXT,
  "message" TEXT,
  "company" TEXT,
  "customerType" TEXT,
  "requirement" TEXT,
  "approxQuantity" TEXT,
  "deliveryLocation" TEXT,
  "requiredDate" TEXT,
  "notes" TEXT,
  "assignedToId" TEXT,
  "handledById" TEXT,
  "handledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Enquiry_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "_PublicPlantMedia" (
  "A" TEXT NOT NULL,
  "B" TEXT NOT NULL
);

CREATE TABLE "_ProductMedia" (
  "A" TEXT NOT NULL,
  "B" TEXT NOT NULL
);

CREATE TABLE "_GardeningServiceMedia" (
  "A" TEXT NOT NULL,
  "B" TEXT NOT NULL
);

CREATE INDEX "Vendor_createdBy_idx" ON "Vendor"("createdBy");
CREATE INDEX "Vendor_updatedBy_idx" ON "Vendor"("updatedBy");
CREATE INDEX "Category_createdBy_idx" ON "Category"("createdBy");
CREATE INDEX "Plant_createdBy_idx" ON "Plant"("createdBy");
CREATE INDEX "Plant_updatedBy_idx" ON "Plant"("updatedBy");
CREATE INDEX "Session_createdBy_idx" ON "Session"("createdBy");
CREATE INDEX "Session_closedBy_idx" ON "Session"("closedBy");
CREATE INDEX "IssueItem_createdBy_idx" ON "IssueItem"("createdBy");
CREATE INDEX "ReturnItem_createdBy_idx" ON "ReturnItem"("createdBy");
CREATE INDEX "Payment_createdBy_idx" ON "Payment"("createdBy");
CREATE INDEX "LedgerEntry_createdBy_idx" ON "LedgerEntry"("createdBy");
CREATE INDEX "InventoryMovement_createdBy_idx" ON "InventoryMovement"("createdBy");
CREATE UNIQUE INDEX "PublicPlantProfile_plantId_key" ON "PublicPlantProfile"("plantId");
CREATE UNIQUE INDEX "PublicPlantProfile_slug_key" ON "PublicPlantProfile"("slug");
CREATE INDEX "PublicPlantProfile_published_featured_idx" ON "PublicPlantProfile"("published", "featured");
CREATE UNIQUE INDEX "Product_slug_key" ON "Product"("slug");
CREATE INDEX "Product_published_featured_idx" ON "Product"("published", "featured");
CREATE UNIQUE INDEX "GardeningService_slug_key" ON "GardeningService"("slug");
CREATE INDEX "GardeningService_published_featured_idx" ON "GardeningService"("published", "featured");
CREATE INDEX "Enquiry_status_createdAt_idx" ON "Enquiry"("status", "createdAt");
CREATE INDEX "Enquiry_assignedToId_idx" ON "Enquiry"("assignedToId");
CREATE INDEX "Enquiry_handledById_idx" ON "Enquiry"("handledById");
CREATE UNIQUE INDEX "_PublicPlantMedia_AB_unique" ON "_PublicPlantMedia"("A", "B");
CREATE INDEX "_PublicPlantMedia_B_index" ON "_PublicPlantMedia"("B");
CREATE UNIQUE INDEX "_ProductMedia_AB_unique" ON "_ProductMedia"("A", "B");
CREATE INDEX "_ProductMedia_B_index" ON "_ProductMedia"("B");
CREATE UNIQUE INDEX "_GardeningServiceMedia_AB_unique" ON "_GardeningServiceMedia"("A", "B");
CREATE INDEX "_GardeningServiceMedia_B_index" ON "_GardeningServiceMedia"("B");

ALTER TABLE "Vendor" ADD CONSTRAINT "Vendor_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Vendor" ADD CONSTRAINT "Vendor_updatedBy_fkey" FOREIGN KEY ("updatedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Category" ADD CONSTRAINT "Category_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Plant" ADD CONSTRAINT "Plant_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Plant" ADD CONSTRAINT "Plant_updatedBy_fkey" FOREIGN KEY ("updatedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- These pre-existing text audit columns may contain legacy values. NOT VALID
-- preserves history while enforcing the relation for every new/updated row.
ALTER TABLE "Session" ADD CONSTRAINT "Session_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "Session" ADD CONSTRAINT "Session_closedBy_fkey" FOREIGN KEY ("closedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "IssueItem" ADD CONSTRAINT "IssueItem_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ReturnItem" ADD CONSTRAINT "ReturnItem_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "InventoryMovement" ADD CONSTRAINT "InventoryMovement_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "PublicPlantProfile" ADD CONSTRAINT "PublicPlantProfile_plantId_fkey" FOREIGN KEY ("plantId") REFERENCES "Plant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Enquiry" ADD CONSTRAINT "Enquiry_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Enquiry" ADD CONSTRAINT "Enquiry_handledById_fkey" FOREIGN KEY ("handledById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "_PublicPlantMedia" ADD CONSTRAINT "_PublicPlantMedia_A_fkey" FOREIGN KEY ("A") REFERENCES "MediaAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "_PublicPlantMedia" ADD CONSTRAINT "_PublicPlantMedia_B_fkey" FOREIGN KEY ("B") REFERENCES "PublicPlantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "_ProductMedia" ADD CONSTRAINT "_ProductMedia_A_fkey" FOREIGN KEY ("A") REFERENCES "MediaAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "_ProductMedia" ADD CONSTRAINT "_ProductMedia_B_fkey" FOREIGN KEY ("B") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "_GardeningServiceMedia" ADD CONSTRAINT "_GardeningServiceMedia_A_fkey" FOREIGN KEY ("A") REFERENCES "GardeningService"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "_GardeningServiceMedia" ADD CONSTRAINT "_GardeningServiceMedia_B_fkey" FOREIGN KEY ("B") REFERENCES "MediaAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;
