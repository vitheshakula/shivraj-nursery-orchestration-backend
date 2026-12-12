import { BadRequestException } from "@nestjs/common";

/** A mandatory human reason or reference for an audited financial operation: trimmed, 1-500 characters. */
export function requireReason(value: unknown): string {
  const reason = typeof value === "string" ? value.trim() : "";
  if (reason.length < 1 || reason.length > 500) {
    throw new BadRequestException("reason is required and must be at most 500 characters");
  }
  return reason;
}
