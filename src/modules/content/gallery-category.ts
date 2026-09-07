import { GalleryCategory } from "@prisma/client";

export const PUBLIC_GALLERY_CATEGORIES = [
  "Nursery",
  "Farm",
  "Gardening",
  "Plants",
] as const;

export type PublicGalleryCategory =
  (typeof PUBLIC_GALLERY_CATEGORIES)[number];

export const PUBLIC_TO_PRISMA_GALLERY_CATEGORY: Record<
  PublicGalleryCategory,
  GalleryCategory
> = {
  Nursery: GalleryCategory.NURSERY,
  Farm: GalleryCategory.FARM,
  Gardening: GalleryCategory.GARDENING,
  Plants: GalleryCategory.PLANTS,
};

export const PRISMA_TO_PUBLIC_GALLERY_CATEGORY: Record<
  GalleryCategory,
  PublicGalleryCategory
> = {
  [GalleryCategory.NURSERY]: "Nursery",
  [GalleryCategory.FARM]: "Farm",
  [GalleryCategory.GARDENING]: "Gardening",
  [GalleryCategory.PLANTS]: "Plants",
};
