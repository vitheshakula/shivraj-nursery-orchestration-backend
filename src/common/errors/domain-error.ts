import { HttpException, HttpStatus } from "@nestjs/common";

export enum DomainErrorCode {
  SessionAlreadyClosed = "SESSION_ALREADY_CLOSED",
  InvalidSessionState = "INVALID_SESSION_STATE",
  InsufficientStock = "INSUFFICIENT_STOCK",
  InvalidStockOperation = "INVALID_STOCK_OPERATION",
  StaleInventoryState = "STALE_INVENTORY_STATE",
  DuplicateRequest = "DUPLICATE_REQUEST",
  OverpaymentNotAllowed = "OVERPAYMENT_NOT_ALLOWED",
  InvalidReturnQuantity = "INVALID_RETURN_QUANTITY",
  NotFound = "NOT_FOUND",
  PlantNotFound = "PLANT_NOT_FOUND",
  RequestIdReused = "REQUEST_ID_REUSED",
  RequestIdRequired = "REQUEST_ID_REQUIRED",
  MoneyRangeExceeded = "MONEY_RANGE_EXCEEDED",
  QuantityRangeExceeded = "QUANTITY_RANGE_EXCEEDED",
  IssuePriceUnknown = "ISSUE_PRICE_UNKNOWN",
  VendorInactive = "VENDOR_INACTIVE",
  VendorHasActiveSession = "VENDOR_HAS_ACTIVE_SESSION",
  OpeningBalanceNotAllowed = "OPENING_BALANCE_NOT_ALLOWED",
  PaymentAlreadyReversed = "PAYMENT_ALREADY_REVERSED",
  CorrectionNotAllowed = "CORRECTION_NOT_ALLOWED",
}

export class DomainError extends HttpException {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    status: HttpStatus = HttpStatus.BAD_REQUEST,
  ) {
    super({ code, message }, status);
  }
}
