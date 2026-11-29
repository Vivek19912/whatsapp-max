// ============================================================
// Workspace values — complete batched reads.
//
// PostgREST caps every response at ~1,000 rows server-side, with no
// error (verified against production: an 1,861-row result set came
// back as 1,000). Any unbounded workspace_values read silently
// drops rows past the cap, and downstream code then mistakes the
// missing values for genuinely absent ones (rendering Unassigned /
// Fresh / New Lead defaults for data that actually exists).
//
// This helper pages every request to completion with a
// deterministic total order, so callers always see the full set.
// Chunking bounds the IN (...) lists (URL length); paging bounds
// each response below the server cap.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

/** One workspace_values row (the columns export/union reads use). */
export interface WorkspaceValueRow {
  flow_run_id: string;
  field_id: string;
  value_text: string | null;
}

/** Run ids per request: bounds the IN (...) list length. */
export const WORKSPACE_VALUES_RUN_CHUNK = 500;

/**
 * Rows per page: strictly below the PostgREST response cap, so a
 * full page unambiguously means "there may be more" and any short
 * page (including empty) terminates the loop. Exact multiples of
 * the page size terminate on the following empty page.
 */
export const WORKSPACE_VALUES_PAGE_SIZE = 500;

/**
 * Fetch every workspace_values row for the given runs (optionally
 * narrowed to field ids). Never returns a silent partial set: any
 * page failure throws, so callers abort instead of defaulting
 * values that were never successfully retrieved. Pure read path —
 * no writes. Account/RLS scoping comes from the caller's client
 * and the run ids it passes (unchanged contract: no filters are
 * added or removed here).
 */
export async function fetchAllWorkspaceValues(
  supabase: SupabaseClient,
  runIds: readonly string[],
  fieldIds?: readonly string[]
): Promise<WorkspaceValueRow[]> {
  const out: WorkspaceValueRow[] = [];
  if (runIds.length === 0) return out;
  const fieldIdList =
    fieldIds && fieldIds.length > 0 ? [...new Set(fieldIds)] : null;
  for (let i = 0; i < runIds.length; i += WORKSPACE_VALUES_RUN_CHUNK) {
    const runSlice = runIds.slice(i, i + WORKSPACE_VALUES_RUN_CHUNK);
    for (let offset = 0; ; offset += WORKSPACE_VALUES_PAGE_SIZE) {
      let query = supabase
        .from('workspace_values')
        .select('flow_run_id, field_id, value_text')
        .in('flow_run_id', runSlice)
        // Deterministic total order: (field_id, flow_run_id) pairs
        // are unique (the upsert arbiter), so pages can neither skip
        // nor repeat rows.
        .order('flow_run_id')
        .order('field_id')
        .range(offset, offset + WORKSPACE_VALUES_PAGE_SIZE - 1);
      if (fieldIdList) {
        query = query.in('field_id', fieldIdList);
      }
      const { data, error } = await query;
      if (error) {
        throw new Error(
          `Workspace values read failed (offset ${offset}): ${error.message}`
        );
      }
      const page = (data ?? []) as WorkspaceValueRow[];
      out.push(...page);
      if (page.length < WORKSPACE_VALUES_PAGE_SIZE) break;
    }
  }
  return out;
}
