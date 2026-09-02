-- CreateEnum
CREATE TYPE "ProductType" AS ENUM ('POTTING_MIX', 'GARDEN_SOIL', 'ORGANIC_COMPOST', 'MANURE', 'FERTILIZER', 'COCOPEAT', 'MULCH', 'OTHER');

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "availabilityLabel" TEXT,
ADD COLUMN     "type" "ProductType" NOT NULL DEFAULT 'OTHER';
