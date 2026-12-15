// Meta Ads Analytics — shared range limits (browser + server safe).
//
// Single source of truth for the reporting window ceilings so the
// client preset, the API validators, the sync worker, and the SQL
// guards (migration 211) can never drift apart.

/** Meta Ads Insights retention: history older than this is not
 *  available through the API, so "Maximum" never looks further back. */
export const META_ADS_MAX_LOOKBACK_MONTHS = 37;

/** Largest scope any layer accepts, in days. 1200 comfortably covers
 *  the 37-month lookback (~1126 days) while keeping single worker
 *  runs bounded. Mirrors the `> 1200` guards in migration 211. */
export const META_ADS_MAX_RANGE_DAYS = 1200;

/** Largest span fetched in one Meta round-trip. Ranges above this
 *  are walked newest-first inside a single worker claim; publishing
 *  still happens once, atomically, for the whole scope. */
export const META_ADS_FETCH_SLICE_DAYS = 400;

/** Subtract whole calendar months from a YYYY-MM-DD key, clamping
 *  the day (e.g. Mar 31 minus 1 month → Feb 28/29). Pure. */
export function subtractMonths(key: string, months: number): string {
  const m = key.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error("Invalid date key.");
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const idx = y * 12 + (mo - 1) - months;
  const ny = Math.floor(idx / 12);
  const nm = (idx % 12) + 1;
  const dim = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  const nd = Math.min(d, dim);
  const p = (n: number, w: number) => String(n).padStart(w, "0");
  return `${p(ny, 4)}-${p(nm, 2)}-${p(nd, 2)}`;
}

/** Split [from, to] (inclusive YYYY-MM-DD) into ascending slices of
 *  at most maxDays days each. Pure — single-slice input is returned
 *  unchanged so small ranges behave byte-for-byte as before. */
export function splitRangeByDays(from: string, to: string, maxDays: number): Array<{ from: string; to: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
    throw new Error("Invalid range.");
  }
  if (!Number.isInteger(maxDays) || maxDays < 1) throw new Error("Invalid slice size.");
  const out: Array<{ from: string; to: string }> = [];
  let cur = from;
  while (true) {
    const curMs = Date.parse(`${cur}T00:00:00Z`);
    const endMs = curMs + (maxDays - 1) * 86_400_000;
    const end = new Date(endMs).toISOString().slice(0, 10);
    if (end >= to) {
      out.push({ from: cur, to });
      break;
    }
    out.push({ from: cur, to: end });
    cur = new Date(endMs + 86_400_000).toISOString().slice(0, 10);
  }
  return out;
}
