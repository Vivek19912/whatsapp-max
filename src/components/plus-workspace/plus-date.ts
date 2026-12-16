// Workspace Plus display helpers (UI-only formatting; values unchanged).

/** DD/MM/YYYY, hh:mm:ss AM/PM in the viewer's local timezone. */
export function formatPlusDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("en-US", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("day")}/${get("month")}/${get("year")}, ${get("hour")}:${get("minute")}:${get("second")} ${get("dayPeriod")}`;
}

/** Human-readable stage label (stored values never change). */
export function humanizePlusStage(stage: string | null | undefined): string {
  if (!stage) return "—";
  if (stage === "in_progress") return "In Progress";
  if (stage === "converted") return "Converted";
  if (stage === "lost") return "Lost";
  const words = stage.replace(/_/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "—";
}
