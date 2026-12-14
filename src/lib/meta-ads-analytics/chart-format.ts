// Chart day labels: "YYYY-MM-DD" -> "7 Dec". Parsed as a UTC calendar
// date (no timezone shift, no locale dependence) so labels stay correct
// across months, year boundaries, and account timezones. Falls back to
// the raw value when the input is not a valid calendar date.
const CHART_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatChartDay(day: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  if (!m) return day;
  const month = Number(m[2]);
  const date = Number(m[3]);
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(date) || date < 1 || date > 31) return day;
  const dt = new Date(Date.UTC(Number(m[1]), month - 1, date));
  if (dt.getUTCFullYear() !== Number(m[1]) || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== date) return day;
  return `${date} ${CHART_MONTHS[month - 1]}`;
}
