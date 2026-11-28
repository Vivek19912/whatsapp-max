// ============================================================
// Meta Lead Ads Export — Step-1 form lead counts.
//
// Server computes both integers (GET meta-export?counts=1); this
// module only formats labels and normalizes the response shape.
// Client-provided counts are never trusted: non-finite or
// negative values coerce to 0, unknown keys are dropped.
// ============================================================

export interface FormLeadCounts {
  total: number;
  matching: number;
}

export interface FormCountsResponse {
  all: FormLeadCounts;
  byFlowId: Record<string, FormLeadCounts>;
}

function toCount(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Dropdown suffix for one option, e.g. " (250 total · 85
 * will be exported)". Empty string when counts are unavailable
 * (still loading or fetch failed) so the bare name renders instead
 * of a misleading zero.
 */
export function formatFormCountsSuffix(
  counts: FormLeadCounts | null | undefined
): string {
  if (!counts) return '';
  return ` (${toCount(counts.total)} total · ${toCount(counts.matching)} will be exported)`;
}

/**
 * Normalize a counts=1 response into All + per-flow counts.
 * Only flows the server lists are returned: zero-total forms are
 * excluded server-side and never reintroduced here, so the
 * dropdown can hide them by key presence. Unknown/malformed
 * entries are dropped.
 */
export function normalizeFormCountsResponse(data: unknown): FormCountsResponse {
  const byFlowId: Record<string, FormLeadCounts> = {};
  const forms = (data as { forms?: unknown } | null)?.forms;
  if (Array.isArray(forms)) {
    for (const f of forms) {
      const entry = f as {
        flowId?: unknown;
        total?: unknown;
        matching?: unknown;
      };
      if (typeof entry?.flowId !== 'string' || entry.flowId === '') continue;
      byFlowId[entry.flowId] = {
        total: toCount(entry.total),
        matching: toCount(entry.matching),
      };
    }
  }
  const all = (data as { all?: unknown } | null)?.all as
    { total?: unknown; matching?: unknown } | null | undefined;
  return {
    all: {
      total: toCount(all?.total),
      matching: toCount(all?.matching),
    },
    byFlowId,
  };
}
