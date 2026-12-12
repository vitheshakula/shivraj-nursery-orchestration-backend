import { applyDecorators } from "@nestjs/common";
import { IsString, Matches } from "class-validator";

/** 1-128 characters. Accepts UUIDs and the mobile app's "<microseconds>-<number>" ids. */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const IsRequestId = () =>
  applyDecorators(
    IsString(),
    Matches(REQUEST_ID_PATTERN, {
      message:
        "requestId must be 1-128 characters: letters, numbers, '.', '_', ':' or '-'",
    }),
  );
