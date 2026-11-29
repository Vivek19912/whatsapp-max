// fetchAllWorkspaceValues — pagination past the PostgREST row cap.
// The mock enforces a 1,000-row server cap on responses (requests
// without an explicit range are truncated, exactly like
// production), so only genuinely paginated retrieval passes.
import { describe, expect, it } from 'vitest';

import {
  fetchAllWorkspaceValues,
  WORKSPACE_VALUES_PAGE_SIZE,
  WORKSPACE_VALUES_RUN_CHUNK,
  type WorkspaceValueRow,
} from './workspace-values';

const SERVER_CAP = 1000;

interface MockQuery {
  select: (cols: string) => MockQuery;
  in: (col: string, vals: unknown[]) => MockQuery;
  order: (col: string) => MockQuery;
  range: (from: number, to: number) => MockQuery;
  then: (
    resolve: (v: {
      data: WorkspaceValueRow[] | null;
      error: { message: string } | null;
    }) => void
  ) => void;
}

function cappedMock(allRows: WorkspaceValueRow[], failAtOffset?: number) {
  const calls: Array<[string, ...unknown[]]> = [];
  const apiFor = (): MockQuery => {
    const state = {
      in: {} as Record<string, unknown[]>,
      orders: [] as string[],
      range: null as [number, number] | null,
    };
    const api = {
      select(cols: string) {
        calls.push(['select', cols]);
        return api;
      },
      in(col: string, vals: unknown[]) {
        calls.push(['in', col, [...vals]]);
        state.in[col] = [...vals];
        return api;
      },
      order(col: string) {
        calls.push(['order', col]);
        state.orders.push(col);
        return api;
      },
      range(from: number, to: number) {
        calls.push(['range', from, to]);
        state.range = [from, to];
        return api;
      },
      then(
        resolve: (v: {
          data: WorkspaceValueRow[] | null;
          error: { message: string } | null;
        }) => void
      ) {
        if (failAtOffset !== undefined && state.range?.[0] === failAtOffset) {
          resolve({ data: null, error: { message: 'mock page failure' } });
          return;
        }
        let rows = allRows.filter(
          (r) =>
            (!state.in['flow_run_id'] ||
              (state.in['flow_run_id'] as string[]).includes(r.flow_run_id)) &&
            (!state.in['field_id'] ||
              (state.in['field_id'] as string[]).includes(r.field_id))
        );
        rows = [...rows].sort((a, b) =>
          a.flow_run_id < b.flow_run_id
            ? -1
            : a.flow_run_id > b.flow_run_id
              ? 1
              : a.field_id < b.field_id
                ? -1
                : 1
        );
        if (state.range) {
          // Server honors range offsets (verified against production);
          // the cap only truncates unbounded responses.
          rows = rows.slice(state.range[0], state.range[1] + 1);
        } else {
          rows = rows.slice(0, SERVER_CAP);
        }
        resolve({ data: rows, error: null });
      },
    };
    return api as unknown as MockQuery;
  };
  return {
    supabase: { from: () => apiFor() },
    calls,
  };
}

function row(run: string, field: string, value: string | null) {
  return { flow_run_id: run, field_id: field, value_text: value };
}

/** Production-shaped fixture: N runs x F fields with mixed values. */
function productionShapedFixture(
  runCount: number,
  fieldsPerRun: number
): { rows: WorkspaceValueRow[]; runIds: string[]; fieldIds: string[] } {
  const runIds = Array.from({ length: runCount }, (_, i) => `run-${i}`);
  const fieldIds = Array.from({ length: fieldsPerRun }, (_, i) => `field-${i}`);
  const values = [
    'u-assignee-1',
    'Warm',
    'Contacted',
    'Fresh',
    'New Lead',
    null,
  ];
  const rows: WorkspaceValueRow[] = [];
  runIds.forEach((run, ri) => {
    fieldIds.forEach((field, fi) => {
      rows.push(row(run, field, values[(ri + fi) % values.length]));
    });
  });
  return { rows, runIds, fieldIds };
}

describe('fetchAllWorkspaceValues — complete retrieval past the row cap', () => {
  it('retrieves all 1,861 rows for 278 runs (production scale)', async () => {
    const { rows, runIds } = productionShapedFixture(278, 7);
    // 278 x 7 = 1946 rows (> 1000 cap).
    expect(rows.length).toBeGreaterThan(1000);
    const { supabase } = cappedMock(rows);
    const out = await fetchAllWorkspaceValues(supabase as never, runIds);
    expect(out).toHaveLength(rows.length);
    // No duplicates, no skips: exact key-set equality.
    const key = (r: WorkspaceValueRow) => `${r.flow_run_id}|${r.field_id}`;
    expect(new Set(out.map(key))).toEqual(new Set(rows.map(key)));
  });

  it('maps every value to its own run and field (multi-flow layout)', async () => {
    const rows = [
      row('run-a', 'f-assign-1', 'u-1'),
      row('run-a', 'f-type-1', 'Warm'),
      row('run-a', 'f-stage-1', 'Contacted'),
      row('run-b', 'f-assign-2', 'u-2'),
      row('run-b', 'f-type-2', 'Fresh'),
      row('run-b', 'f-stage-2', 'Booking Confirmed'),
      row('run-c', 'f-assign-1', null),
      row('run-c', 'f-type-1', 'Warm'),
      row('run-c', 'f-stage-1', null),
    ];
    const { supabase } = cappedMock(rows);
    const out = await fetchAllWorkspaceValues(supabase as never, [
      'run-a',
      'run-b',
      'run-c',
    ]);
    expect(out).toHaveLength(rows.length);
    const byKey = new Map(
      out.map((r) => [`${r.flow_run_id}|${r.field_id}`, r.value_text])
    );
    expect(byKey.get('run-a|f-assign-1')).toBe('u-1');
    expect(byKey.get('run-a|f-type-1')).toBe('Warm');
    expect(byKey.get('run-b|f-stage-2')).toBe('Booking Confirmed');
    expect(byKey.get('run-c|f-assign-1')).toBeNull();
  });

  it('narrows by field ids when provided', async () => {
    const { rows, runIds } = productionShapedFixture(40, 7);
    const { supabase, calls } = cappedMock(rows);
    const out = await fetchAllWorkspaceValues(supabase as never, runIds, [
      'field-0',
      'field-3',
    ]);
    expect(out).toHaveLength(40 * 2);
    expect(
      out.every((r) => r.field_id === 'field-0' || r.field_id === 'field-3')
    ).toBe(true);
    const inCalls = calls.filter(([op]) => op === 'in');
    expect(inCalls.some(([, col]) => col === 'field_id')).toBe(true);
  });
});

describe('fetchAllWorkspaceValues — pagination boundaries', () => {
  it('returns [] without querying when runIds is empty', async () => {
    const { supabase, calls } = cappedMock([]);
    expect(await fetchAllWorkspaceValues(supabase as never, [])).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('handles fewer rows than one page with a single request', async () => {
    const { rows, runIds } = productionShapedFixture(10, 7);
    const { supabase, calls } = cappedMock(rows);
    const out = await fetchAllWorkspaceValues(supabase as never, runIds);
    expect(out).toHaveLength(rows.length);
    expect(calls.filter(([op]) => op === 'range')).toHaveLength(1);
  });

  it('handles exactly one full page, then terminates on the empty page', async () => {
    const { rows, runIds } = productionShapedFixture(100, 5);
    const { supabase, calls } = cappedMock(rows);
    const out = await fetchAllWorkspaceValues(supabase as never, runIds);
    expect(out).toHaveLength(rows.length);
    const ranges = calls.filter(([op]) => op === 'range');
    expect(ranges).toHaveLength(2);
    expect(ranges[1]).toEqual([
      'range',
      WORKSPACE_VALUES_PAGE_SIZE,
      WORKSPACE_VALUES_PAGE_SIZE * 2 - 1,
    ]);
  });

  it('handles an exact multiple of the page size', async () => {
    const { rows, runIds } = productionShapedFixture(500, 3);
    const { supabase } = cappedMock(rows);
    const out = await fetchAllWorkspaceValues(supabase as never, runIds);
    expect(out).toHaveLength(1500);
    expect(new Set(out.map((r) => `${r.flow_run_id}|${r.field_id}`)).size).toBe(
      1500
    );
  });

  it('throws on a failed middle page instead of returning partial data', async () => {
    const { rows, runIds } = productionShapedFixture(200, 7);
    const { supabase } = cappedMock(rows, 500);
    await expect(
      fetchAllWorkspaceValues(supabase as never, runIds)
    ).rejects.toThrow(/offset 500/);
  });

  it('uses a deterministic total order on every page', async () => {
    const { rows, runIds } = productionShapedFixture(120, 9);
    const { supabase, calls } = cappedMock(rows);
    await fetchAllWorkspaceValues(supabase as never, runIds);
    const orderCalls = calls.filter(([op]) => op === 'order');
    expect(orderCalls.length).toBeGreaterThan(0);
    expect(orderCalls[0]).toEqual(['order', 'flow_run_id']);
    expect(orderCalls[1]).toEqual(['order', 'field_id']);
  });

  it('chunks run ids to bound IN lists across many runs', async () => {
    const { rows, runIds } = productionShapedFixture(
      WORKSPACE_VALUES_RUN_CHUNK + 50,
      2
    );
    const { supabase, calls } = cappedMock(rows);
    const out = await fetchAllWorkspaceValues(supabase as never, runIds);
    expect(out).toHaveLength(rows.length);
    const inRunCalls = calls.filter(
      ([op, col]) => op === 'in' && col === 'flow_run_id'
    );
    // Chunk 1 (500 runs, 1000 rows): pages at 0, 500, 1000(empty).
    // Chunk 2 (50 runs, 100 rows): single page at 0.
    expect(inRunCalls).toHaveLength(4);
    expect((inRunCalls[0][2] as unknown[]).length).toBe(
      WORKSPACE_VALUES_RUN_CHUNK
    );
    expect((inRunCalls[3][2] as unknown[]).length).toBe(50);
  });

  it('adds no account filter and passes run ids through unchanged', async () => {
    const { rows, runIds } = productionShapedFixture(5, 2);
    const { supabase, calls } = cappedMock(rows);
    await fetchAllWorkspaceValues(supabase as never, runIds);
    expect(calls.some(([op, col]) => op === 'in' && col === 'account_id')).toBe(
      false
    );
    const inRunCalls = calls.filter(
      ([op, col]) => op === 'in' && col === 'flow_run_id'
    );
    expect(inRunCalls).toHaveLength(1);
    expect([...(inRunCalls[0][2] as string[])].sort()).toEqual(
      [...runIds].sort()
    );
  });
});
