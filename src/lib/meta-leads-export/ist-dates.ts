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
