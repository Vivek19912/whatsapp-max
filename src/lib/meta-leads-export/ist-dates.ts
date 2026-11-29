// ============================================================
// Meta Leads Export — Asia/Kolkata wall-clock for Excel dates.
//
// Excel has no timezone concept: it displays a serial's wall-clock
// components verbatim. ExcelJS serializes via d.getTime() (pure
// UTC milliseconds), so writing the raw UTC instant displays UTC
// wall time — 5:30 behind what Workspace shows in India.
//
// The fix: write a Date whose UTC fields equal the Asia/Kolkata
// wall-clock components of the original instant. The serial then
// encodes IST wall time and Excel renders it directly — still a
// genuine Date value, so chronological sorting and filtering keep
// working (IST has no DST, so the shift is strictly monotonic).
//
// Explicit IANA zone via Intl (same convention as the Workspace
// IST formatters) — never the server's local timezone, never a
// hardcoded offset. Pure and total: null/undefined/"" and invalid
// inputs pass through untouched for the caller to handle.
// ============================================================

/** IANA zone every exported wall-clock reading uses. */
export const EXPORT_TIME_ZONE = 'Asia/Kolkata';

function istWallParts(value: Date): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} | null {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: EXPORT_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(value);
  } catch {
    // Unknown zone data (minimal-ICU runtimes): no conversion
    // rather than a wrong one. Callers keep prior behavior.
    return null;
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const nums = [
    Number(get('year')),
    Number(get('month')),
    Number(get('day')),
    Number(get('hour')),
    Number(get('minute')),
    Number(get('second')),
  ];
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const [year, month, day, hour, minute, second] = nums;
  return { year, month, day, hour, minute, second };
}

/**
 * Shift a UTC instant to its Asia/Kolkata wall-clock representation
 * as a Date (UTC fields == IST wall fields). Invalid or missing
 * inputs pass through untouched.
 */
export function toExcelISTWallClock(
  value: Date | null | undefined
): Date | null | undefined {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return value;
  const parts = istWallParts(value);
  if (!parts) return value;
  return new Date(
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      value.getUTCMilliseconds()
    )
  );
}

/**
 * Format an instant exactly as the export displays it
 * (`dd-mm-yyyy hh:mm AM/PM` in Asia/Kolkata). Test/display helper
 * mirroring the workbook's number formats — never written to cells
 * (cells keep genuine Date values).
 */
export function formatISTForExport(value: Date | null | undefined): string {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return '';
  const shifted = toExcelISTWallClock(value);
  if (!(shifted instanceof Date)) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = pad(shifted.getUTCDate());
  const month = pad(shifted.getUTCMonth() + 1);
  const year = shifted.getUTCFullYear();
  let hour = shifted.getUTCHours();
  const period = hour >= 12 ? 'PM' : 'AM';
  hour = hour % 12 === 0 ? 12 : hour % 12;
  return `${day}-${month}-${year} ${pad(hour)}:${pad(shifted.getUTCMinutes())} ${period}`;
}

/** Asia/Kolkata wall-clock components for direct serial encoding. */
export interface ISTWallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

export type ParsedExportDateTime =
  | { kind: 'instant'; date: Date }
  | { kind: 'istWall'; wall: ISTWallClock }
  | null;

/**
 * Interpret one stored value for Excel export.
 *
 * - Real Dates and zoned strings (ISO `Z`/offsets, explicit UTC/GMT
 *   suffixes) are exact UTC instants (schedule dialogs store
 *   canonical UTC ISO) → shift to IST with toExcelISTWallClock.
 * - Bare `YYYY-MM-DD HH:mm` / `YYYY-MM-DD HH.mm` readings with no
 *   zone info are already wall-clock readings (the Workspace UI
 *   reads them as local wall time): returned as-is so they are
 *   never shifted twice. Explicit `Z`/`UTC`/`GMT`/offset suffixes
 *   keep instant semantics.
 * - Anything else (including numbers, booleans, garbage) returns
 *   null so callers keep the verbatim-text fallback.
 *
 * Pure and deterministic: no server-local timezone involved.
 */
export function parseExportDateTime(value: unknown): ParsedExportDateTime {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : { kind: 'instant', date: value };
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return null;
  const bare =
    /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2})[:.](\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(
      text
    );
  if (bare) {
    const wall: ISTWallClock = {
      year: Number(bare[1]),
      month: Number(bare[2]),
      day: Number(bare[3]),
      hour: Number(bare[4]),
      minute: Number(bare[5]),
      second: Number(bare[6] ?? '0'),
      millisecond:
        bare[7] === undefined ? 0 : Number((bare[7] + '000').slice(0, 3)),
    };
    if (!isValidWallClock(wall)) return null;
    return { kind: 'istWall', wall };
  }
  const instant = new Date(text);
  if (Number.isNaN(instant.getTime())) return null;
  return { kind: 'instant', date: instant };
}

/** Guard against rollover dates such as February 30. */
function isValidWallClock(wall: ISTWallClock): boolean {
  const { year, month, day, hour, minute, second, millisecond } = wall;
  if (
    !(
      Number.isFinite(year) &&
      Number.isFinite(month) &&
      Number.isFinite(day) &&
      Number.isFinite(hour) &&
      Number.isFinite(minute) &&
      Number.isFinite(second) &&
      Number.isFinite(millisecond)
    )
  ) {
    return false;
  }
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    millisecond < 0 ||
    millisecond > 999
  ) {
    return false;
  }
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(hour, minute, second, millisecond);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day &&
    probe.getUTCHours() === hour &&
    probe.getUTCMinutes() === minute &&
    probe.getUTCSeconds() === second
  );
}

/** Build a genuine Excel serial Date from IST wall-clock parts. */
export function istWallClockToDate(wall: ISTWallClock): Date {
  const out = new Date(0);
  out.setUTCFullYear(wall.year, wall.month - 1, wall.day);
  out.setUTCHours(wall.hour, wall.minute, wall.second, wall.millisecond);
  return out;
}
