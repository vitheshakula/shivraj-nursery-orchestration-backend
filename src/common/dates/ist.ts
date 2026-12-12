import { BadRequestException } from "@nestjs/common";

/**
 * Operational reporting dates use Asia/Kolkata (UTC+05:30, no daylight saving), independent of the host's
 * timezone. Database timestamps stay UTC; every period is a half-open interval [start, end) of UTC instants.
 * Custom ranges are inclusive calendar dates (YYYY-MM-DD, IST).
 */
export const REPORTING_TIMEZONE = "Asia/Kolkata";
const OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type IstPeriodName = "today" | "yesterday" | "this-week" | "this-month";
export const IST_PERIODS: readonly IstPeriodName[] = ["today", "yesterday", "this-week", "this-month"];

export interface IstRange {
  /** Inclusive UTC instant. */
  start: Date;
  /** Exclusive UTC instant. */
  end: Date;
  /** First and last calendar day (IST) covered, inclusive. */
  from: string;
  to: string;
}

const shifted = (date: Date) => date.getTime() + OFFSET_MS;
const dayIndex = (date: Date) => Math.floor(shifted(date) / DAY_MS);
const fromDayIndex = (index: number) => new Date(index * DAY_MS - OFFSET_MS);

export function istDayStart(date: Date): Date {
  return fromDayIndex(dayIndex(date));
}

/** The IST calendar date (YYYY-MM-DD) of an instant. */
export function istDateString(date: Date): string {
  return new Date(shifted(date)).toISOString().slice(0, 10);
}

export function istMonthKey(date: Date): string {
  return istDateString(date).slice(0, 7);
}

function rangeOfDays(firstDay: number, lastDayInclusive: number): IstRange {
  return {
    start: fromDayIndex(firstDay),
    end: fromDayIndex(lastDayInclusive + 1),
    from: istDateString(fromDayIndex(firstDay)),
    to: istDateString(fromDayIndex(lastDayInclusive)),
  };
}

export function istPeriod(name: string, now: Date = new Date()): IstRange {
  const today = dayIndex(now);
  switch (name) {
    case "today":
      return rangeOfDays(today, today);
    case "yesterday":
      return rangeOfDays(today - 1, today - 1);
    case "this-week": {
      const monday = today - ((today + 3) % 7); // 1970-01-01 was a Thursday
      return rangeOfDays(monday, monday + 6);
    }
    case "this-month": {
      const s = new Date(shifted(now));
      const first = Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), 1) / DAY_MS;
      const next = Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 1) / DAY_MS;
      return rangeOfDays(first, next - 1);
    }
    default:
      throw new BadRequestException(`period must be one of: ${IST_PERIODS.join(", ")}`);
  }
}

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Day index of a strict YYYY-MM-DD date (real calendar dates only), or null. */
function parseCalendarDay(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = CALENDAR_DATE.exec(value);
  if (!match) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(ms).toISOString().slice(0, 10) === value ? ms / DAY_MS : null;
}

export function istRangeFromDates(from: unknown, to: unknown): IstRange {
  const first = parseCalendarDay(from);
  const last = parseCalendarDay(to);
  if (first === null || last === null) {
    throw new BadRequestException("from and to must be calendar dates in the form YYYY-MM-DD");
  }
  if (last < first) {
    throw new BadRequestException("to must not be earlier than from");
  }
  return rangeOfDays(first, last);
}
