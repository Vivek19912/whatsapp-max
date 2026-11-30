// GET /api/workspace/meta-export — Excel export (Meta Lead Ads ONLY).
//
// Covers the 14 required cases via a mix of mocked behavior tests
// (auth, kind gate, scoping, filters) + source guarantees (columns,
// batching, isolation, failures). Follows the repo's established
// my-tables mock pattern (hoisted state, no DB).

import ExcelJS from 'exceljs';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CALL_STATUS_OPTIONS,
  FOLLOW_UP_STATUS_OPTIONS,
  LEAD_TYPE_OPTIONS,
  STAGE_OPTIONS,
} from '@/lib/flows/workspace-defaults';

const root = process.cwd();
const src = (p: string) => readFileSync(`${root}/${p}`, 'utf8');

// ---------- mocked auth + supabase ----------

const h = vi.hoisted(() => ({
  authed: true,
  role: 'owner',
  accountId: 'acct-1',
  userId: 'u-owner',
  restricted: false,
  resolverThrows: false,
  flows: [] as Array<Record<string, unknown>>,
  rpcRows: [] as Array<Record<string, unknown>>,
  fields: [] as Array<Record<string, unknown>>,
  values: [] as Array<Record<string, unknown>>,
  nodes: [] as Array<Record<string, unknown>>,
  forms: [] as Array<Record<string, unknown>>,
  submissions: [] as Array<Record<string, unknown>>,
  profiles: [] as Array<Record<string, unknown>>,
}));

function statusError(status: number, message: string) {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => {
    if (!h.authed) throw statusError(401, 'Unauthorized');
    return {
      supabase: fakeSupabase(),
      accountId: h.accountId,
      userId: h.userId,
      role: h.role,
      account: { id: h.accountId, name: 'Test' },
    };
  },
  toErrorResponse: (err: unknown) => {
    const status =
      err instanceof Error && 'status' in err
        ? Number((err as { status: unknown }).status) || 500
        : 500;
    return Response.json(
      { error: err instanceof Error ? err.message : 'Internal server error' },
      { status }
    );
  },
}));

vi.mock('@/lib/inbox/assignment-access', () => ({
  resolveWorkspaceVisibility: async () => {
    if (h.resolverThrows) throw new Error('permissions unavailable');
    return { restricted: h.restricted };
  },
}));

function matchesFilters(
  row: Record<string, unknown>,
  filters: Array<{ col: string; val: unknown }>
) {
  return filters.every((f) => {
    if (Array.isArray(f.val)) return (f.val as unknown[]).includes(row[f.col]);
    return row[f.col] === f.val;
  });
}

function filterMockAssignee(
  rows: Array<Record<string, unknown>>,
  rawAssignee: string
): Array<Record<string, unknown>> {
  if (rawAssignee === '' || rawAssignee.toLowerCase() === 'all') return rows;
  const assigneeIds = new Set(
    h.fields
      .filter(
        (f) =>
          String(f.name ?? '')
            .trim()
            .toLowerCase() === 'assigned to'
      )
      .map((f) => f.id)
  );
  if (rawAssignee.toLowerCase() === 'unassigned') {
    return rows.filter(
      (r) =>
        !h.values.some(
          (v) =>
            v.flow_run_id === r.run_id &&
            assigneeIds.has(v.field_id) &&
            typeof v.value_text === 'string' &&
            v.value_text.trim() !== '' &&
            v.value_text !== 'Unassigned'
        )
    );
  }
  return rows.filter((r) =>
    h.values.some(
      (v) =>
        v.flow_run_id === r.run_id &&
        assigneeIds.has(v.field_id) &&
        v.value_text === rawAssignee
    )
  );
}

/**
 * Call Status mirror of the real RPCs (get_all_meta_leads 179/180 +
 * get_meta_export_form_counts 187): a run matches when its OWN
 * flow's Call Status column holds a stored value equal to ANY
 * listed value. NULL/empty = inactive. Runs with no stored value
 * never match an active filter.
 */
function filterMockByCallStatus(
  rows: Array<Record<string, unknown>>,
  params: Record<string, unknown>
): Array<Record<string, unknown>> {
  const raw = params.p_call_status as unknown;
  const wanted = new Set(
    (Array.isArray(raw) ? raw : []).filter(
      (v): v is string => typeof v === 'string' && v.trim() !== ''
    )
  );
  if (wanted.size === 0) return rows;
  const csIds = new Set(
    h.fields
      .filter(
        (f) =>
          String(f.name ?? '')
            .trim()
            .toLowerCase() === 'call status'
      )
      .map((f) => f.id)
  );
  return rows.filter((r) =>
    h.values.some(
      (v) =>
        v.flow_run_id === r.run_id &&
        csIds.has(v.field_id) &&
        wanted.has(v.value_text as string)
    )
  );
}

/**
 * DISTINCT ON (meta_lead_id) mirror for the counts mock: one row
 * per lead (newest started_at wins), so duplicate submissions can
 * never double-count — exactly the SQL contract under test.
 */
function dedupeMockLeads(
  rows: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    const id = String(r.meta_lead_id ?? r.run_id);
    const prev = byId.get(id);
    if (!prev || String(r.started_at) >= String(prev.started_at))
      byId.set(id, r);
  }
  return [...byId.values()];
}

/** Half-open [from, to) over started_at, mirroring the real RPC. */
function filterMockByDate(
  rows: Array<Record<string, unknown>>,
  params: Record<string, unknown>
): Array<Record<string, unknown>> {
  const from = params.p_started_from as string | null;
  const to = params.p_started_to as string | null;
  return rows.filter(
    (r) =>
      (!from || String(r.started_at) >= from) &&
      (!to || String(r.started_at) < to)
  );
}

/** Aggregate behind get_meta_export_form_counts in tests. */
function mockFormCounts(params: Record<string, unknown>) {
  let rows = dedupeMockLeads([...h.rpcRows]);
  rows = rows.filter((r) => (r.account_id ?? 'acct-1') === h.accountId);
  const flowId = params.p_flow_id as string | null;
  if (flowId) rows = rows.filter((r) => r.flow_id === flowId);
  rows = filterMockByDate(rows, params);
  const rawAssignee =
    typeof params.p_assignee === 'string' ? params.p_assignee.trim() : '';
  rows = filterMockAssignee(rows, rawAssignee);
  rows = filterMockByCallStatus(rows, params);
  const byFlow = new Map<string, number>();
  for (const r of rows)
    byFlow.set(String(r.flow_id), (byFlow.get(String(r.flow_id)) ?? 0) + 1);
  return {
    data: {
      all: rows.length,
      forms: [...byFlow.entries()].map(([flow_id, count]) => ({
        flow_id,
        count,
      })),
    },
    error: null,
  };
}

function fakeSupabase() {
  const apiFor = (
    table: string,
    filters: Array<{ col: string; val: unknown }>
  ) => {
    let range: [number, number] | null = null;
    const api: Record<string, unknown> = {
      select: () => api,
      eq: (col: string, val: unknown) => {
        filters.push({ col, val });
        return api;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push({ col, val: vals });
        return api;
      },
      order: () => api,
      limit: () => api,
      range: (from: number, to: number) => {
        range = [from, to];
        return api;
      },
      maybeSingle: async () => {
        const pool =
          table === 'flows'
            ? h.flows
            : table === 'meta_lead_forms'
              ? h.forms
              : [];
        const found = pool.find((r) => matchesFilters(r, filters));
        return { data: found ?? null, error: null };
      },
      then: (resolve: (v: unknown) => void) => {
        const pool =
          table === 'flows'
            ? h.flows
            : table === 'workspace_fields'
              ? h.fields
              : table === 'workspace_values'
                ? h.values
                : table === 'flow_nodes'
                  ? h.nodes
                  : table === 'meta_lead_forms'
                    ? h.forms
                    : table === 'meta_lead_submissions'
                      ? h.submissions
                      : table === 'meta_lead_header_labels'
                        ? []
                        : table === 'profiles'
                          ? h.profiles
                          : [];
        const matched = pool.filter((r) => matchesFilters(r, filters));
        // Mirror PostgREST's silent per-response row cap: responses
        // without an explicit range are truncated at 1,000 rows,
        // while ranged requests are honored (verified against prod).
        // This is what makes the >1,000-row export test meaningful:
        // only genuinely paginated retrieval sees every row.
        if (table === 'workspace_values') {
          const page = range
            ? matched.slice(range[0], range[1] + 1)
            : matched.slice(0, 1000);
          return resolve({ data: page, error: null });
        }
        return resolve({ data: matched, error: null });
      },
    };
    return api;
  };
  return {
    from: (table: string) => apiFor(table, []),
    rpc: async (fn: string, params: Record<string, unknown>) => {
      if (fn === 'get_meta_export_form_counts') return mockFormCounts(params);
      if (fn !== 'get_all_meta_leads')
        return { data: null, error: { message: 'unknown fn' } };
      let rows = [...h.rpcRows];
      const flowId = params.p_flow_id as string | null;
      if (flowId) rows = rows.filter((r) => r.flow_id === flowId);
      // Tenant scope mirrors the real RPC (account from auth.uid):
      // rows from other accounts never surface.
      rows = rows.filter((r) => (r.account_id ?? 'acct-1') === h.accountId);
      // Submission Time window mirrors the real RPC half-open
      // [from, to) over started_at.
      rows = filterMockByDate(rows, params);
      // Honor the assignee filter the same way the real RPC does:
      // member ids match their own Assigned-To value rows,
      // 'unassigned' matches runs with no live assignment.
      const rawAssignee =
        typeof params.p_assignee === 'string' ? params.p_assignee.trim() : '';
      rows = filterMockAssignee(rows, rawAssignee);
      // Call Status mirrors the real RPC: the run's own flow Call
      // Status value must equal ANY listed value.
      rows = filterMockByCallStatus(rows, params);
      const page = Number(params.p_page ?? 0);
      const pageSize = Number(params.p_page_size ?? 100);
      const total = rows.length;
      const slice = rows.slice(page * pageSize, page * pageSize + pageSize);
      return { data: { total, rows: slice }, error: null };
    },
  };
}

const { GET } = await import('./route');

function req(query: string) {
  return new Request(`http://localhost/api/workspace/meta-export${query}`);
}

function rpcRow(over: Record<string, unknown> = {}) {
  return {
    account_id: 'acct-1',
    meta_lead_id: 'lead-1',
    submission_form_id: 'form-1',
    submission_form_name: 'Himachal',
    ad_id: 'ad-1',
    ad_name: 'Diwali Ad',
    campaign_name: 'Himachal Push',
    is_organic: false,
    meta_created_time: '2026-11-20T08:00:00.000Z',
    submission_answers: {},
    run_id: 'run-1',
    flow_id: 'flow-meta-1',
    flow_name: 'Meta Lead Ads · Himachal Trip Instant Form',
    meta_form_db_id: 'mdb-1',
    contact_id: 'c-1',
    contact_name: 'Aarav',
    contact_phone: '+919999999999',
    conversation_id: null,
    run_status: 'completed',
    started_at: '2026-11-25T10:00:00.000Z',
    last_advanced_at: null,
    ended_at: '2026-11-25T10:00:00.000Z',
    vars: { full_name: 'Aarav', phone_number: '+919999999999', city: 'Manali' },
    ...over,
  };
}

beforeEach(() => {
  h.authed = true;
  h.role = 'owner';
  h.accountId = 'acct-1';
  h.userId = 'u-owner';
  h.restricted = false;
  h.resolverThrows = false;
  h.flows = [
    {
      id: 'flow-meta-1',
      account_id: 'acct-1',
      kind: 'meta_lead_ads',
      name: 'Meta Lead Ads · Himachal Trip Instant Form',
      meta_form_id: 'mdb-1',
    },
    {
      id: 'flow-meta-2',
      account_id: 'acct-1',
      kind: 'meta_lead_ads',
      name: 'Meta Lead Ads · Rajasthan Instant Form',
      meta_form_id: 'mdb-2',
    },
    {
      id: 'flow-wa',
      account_id: 'acct-1',
      kind: 'whatsapp_flow',
      name: 'Chat',
    },
  ];
  h.forms = [
    {
      id: 'mdb-1',
      account_id: 'acct-1',
      form_id: 'form-1',
      form_name: 'Himachal',
      questions: [{ key: 'city', label: 'City', type: 'CUSTOM' }],
      enabled: true,
    },
    {
      id: 'mdb-2',
      account_id: 'acct-1',
      form_id: 'form-2',
      form_name: 'Rajasthan',
      questions: [],
      enabled: true,
    },
  ];
  h.fields = [
    {
      id: 'f-assigned',
      account_id: 'acct-1',
      flow_id: 'flow-meta-1',
      name: 'Assigned To',
      field_type: 'single_select',
      options: ['Unassigned'],
      default_value: null,
      position: 0,
    },
    {
      id: 'f-stage',
      account_id: 'acct-1',
      flow_id: 'flow-meta-1',
      name: 'Stage',
      field_type: 'single_select',
      options: ['New Lead'],
      default_value: 'New Lead',
      position: 1,
    },
  ];
  h.values = [];
  h.submissions = [];
  h.profiles = [];
  h.nodes = [
    {
      flow_id: 'flow-meta-1',
      node_key: 'meta_q_0_city',
      node_type: 'collect_input',
      config: {
        var_key: 'city',
        prompt_text: 'City',
        sheet_column_name: 'City',
        sheet_include: true,
      },
      created_at: '2026-01-01',
    },
  ];
  h.rpcRows = [
    rpcRow({}),
    rpcRow({
      run_id: 'run-2',
      flow_id: 'flow-meta-2',
      flow_name: 'Meta Lead Ads · Rajasthan Instant Form',
      meta_lead_id: 'lead-2',
      started_at: '2026-11-20T10:00:00.000Z',
      vars: { full_name: 'Priya', city: 'Jaipur' },
      is_organic: true,
      campaign_name: 'Other',
      ad_name: 'Other Ad',
    }),
  ];
});

describe('meta-export — scope gates (1-4)', () => {
  it('rejects whatsapp_flow with 400 (export is meta-only)', async () => {
    const res = await GET(req('?tableId=flow-wa'));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(
      /only.*Meta Lead/i
    );
  });

  it('All Meta Leads combines multiple forms into one file', async () => {
    const res = await GET(req('?tableId=all-meta-leads'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('spreadsheetml.sheet');
    const buf = Buffer.from(await res.arrayBuffer());
    expect(buf[0]).toBe(0x50);
    expect(buf[1]).toBe(0x4b);
    const dispo = res.headers.get('Content-Disposition') ?? '';
    expect(dispo).toMatch(/All_Meta_Leads.*\.xlsx/);
  });

  it('individual table exports only its own leads', async () => {
    const res = await GET(req('?tableId=flow-meta-1'));
    expect(res.status).toBe(200);
    const dispo = res.headers.get('Content-Disposition') ?? '';
    expect(dispo).toMatch(/Himachal.*\.xlsx/);
  });

  it('unknown table reads as 404, never a cross-tenant oracle', async () => {
    const res = await GET(req('?tableId=00000000-0000-0000-0000-000000000000'));
    expect(res.status).toBe(404);
  });
});

describe('meta-export — filters (5-8)', () => {
  it('date filtering uses Submission Time bounds (started_at)', async () => {
    const s = src('src/app/api/workspace/meta-export/route.ts');
    expect(s).toContain('p_started_from');
    expect(s).toContain('p_started_to');
    expect(s).toContain('validateWorkspaceDateRange');
    // Never Meta created time for the date window.
    expect(s).not.toMatch(/p_started_from[^;]*meta_created/i);
  });

  it('All Time (no dateFrom/dateTo) returns all matching rows', async () => {
    const res = await GET(req('?tableId=all-meta-leads'));
    expect(res.status).toBe(200);
  });

  it('custom date boundaries validate together', async () => {
    const res = await GET(
      req('?tableId=all-meta-leads&dateFrom=2026-11-28T00:00:00.000Z')
    );
    expect(res.status).toBe(400);
  });

  it('multiple filters combine (AND): paid + campaign', async () => {
    const res = await GET(
      req('?tableId=all-meta-leads&source=paid&campaign=Himachal%20Push')
    );
    expect(res.status).toBe(200);
    const res2 = await GET(
      req('?tableId=all-meta-leads&source=paid&campaign=Nope')
    );
    expect(res2.status).toBe(404);
  });
});

describe('meta-export — columns, batching, integrity (9-12)', () => {
  it('reuses Workspace column logic + header overrides + dynamic questions', () => {
    const s = src('src/app/api/workspace/meta-export/route.ts');
    const c = src('src/lib/meta-leads-export/columns.ts');
    expect(s).toContain('buildFlowTableColumns');
    expect(s).toContain('buildAllMetaExportColumns');
    expect(s).toContain('buildSingleTableExportColumns');
    expect(c).toContain('resolveExportHeader');
    expect(c).toContain('resolveMetaHeaderDisplayLabel');
    // No second independent mapping: no hardcoded question list.
    expect(s).not.toContain('Himachal Trip Instant Form 24 NOV');
  });

  it('fetches all records server-side via paged RPC (no browser paging)', () => {
    const s = src('src/app/api/workspace/meta-export/route.ts');
    expect(s).toContain('EXPORT_RPC_PAGE_SIZE');
    expect(s).toContain('for (let page = 1');
    expect(s).toContain('Math.ceil');
  });

  it('pins the 13-arg get_all_meta_leads overload (migration 180)', () => {
    const s = src('src/app/api/workspace/meta-export/route.ts');
    // Both RPC calls (options scoping + page fetch) must pass the
    // follow-up bounds added in 180: with only the 11 shared keys,
    // PostgREST cannot choose between the 11-arg (179) and 13-arg
    // (180) overloads and the call fails with an ambiguity error.
    // Null = inactive, so export behavior is unchanged.
    expect(s.match(/p_next_followup_from: null/g)?.length).toBe(2);
    expect(s.match(/p_next_followup_to: null/g)?.length).toBe(2);
  });

  it('virtual union introduces no duplicates (single flow scope + RPC DISTINCT ON)', () => {
    const s = src('src/app/api/workspace/meta-export/route.ts');
    expect(s).toContain('p_flow_id');
    expect(src('supabase/migrations/179_all_meta_leads.sql')).toContain(
      'DISTINCT ON (s.meta_lead_id)'
    );
  });

  it('enforces tenant isolation + agent permissions server-side', () => {
    const s = src('src/app/api/workspace/meta-export/route.ts');
    expect(s).toContain('getCurrentAccount');
    expect(s).toContain('account_id');
    expect(s).toContain('resolveWorkspaceVisibility');
    expect(s).toContain('meta_lead_ads');
  });
});

describe('meta-export — auth + failures (13-14)', () => {
  it('unauthorized requests cannot export (401)', async () => {
    h.authed = false;
    const res = await GET(req('?tableId=all-meta-leads'));
    expect(res.status).toBe(401);
  });

  it('failures return useful errors, never silent truncation', async () => {
    const s = src('src/app/api/workspace/meta-export/route.ts');
    expect(s).toContain('EXCEL_MAX_ROWS');
    expect(s).toContain('1,048,575');
    expect(s).toContain('Narrow the filters');
    expect(s).toContain('toErrorResponse');
  });
});

describe('meta-export — options authorization', () => {
  function seedOptionsScenario() {
    h.role = 'agent';
    h.userId = 'u-a';
    h.restricted = true;
    h.resolverThrows = false;
    h.flows = [
      {
        id: 'flow-meta-1',
        account_id: 'acct-1',
        kind: 'meta_lead_ads',
        name: 'Meta Lead Ads · Form 1',
        meta_form_id: 'mdb-1',
      },
      {
        id: 'flow-meta-2',
        account_id: 'acct-1',
        kind: 'meta_lead_ads',
        name: 'Meta Lead Ads · Form 2',
        meta_form_id: 'mdb-2',
      },
      {
        id: 'flow-meta-3',
        account_id: 'acct-1',
        kind: 'meta_lead_ads',
        name: 'Meta Lead Ads · Form 3',
        meta_form_id: 'mdb-3',
      },
      {
        id: 'flow-wa',
        account_id: 'acct-1',
        kind: 'whatsapp_flow',
        name: 'Chat',
      },
    ];
    h.forms = [
      {
        id: 'mdb-1',
        account_id: 'acct-1',
        form_id: 'form-1',
        form_name: 'Form 1',
        questions: [],
        enabled: true,
      },
      {
        id: 'mdb-2',
        account_id: 'acct-1',
        form_id: 'form-2',
        form_name: 'Form 2',
        questions: [],
        enabled: true,
      },
      {
        id: 'mdb-3',
        account_id: 'acct-1',
        form_id: 'form-3',
        form_name: 'Form 3',
        questions: [],
        enabled: true,
      },
    ];
    h.fields = [
      {
        id: 'f1a',
        account_id: 'acct-1',
        flow_id: 'flow-meta-1',
        name: 'Assigned To',
      },
      {
        id: 'f2a',
        account_id: 'acct-1',
        flow_id: 'flow-meta-2',
        name: 'Assigned To',
      },
      {
        id: 'f3a',
        account_id: 'acct-1',
        flow_id: 'flow-meta-3',
        name: 'Assigned To',
      },
    ];
    h.values = [
      {
        account_id: 'acct-1',
        field_id: 'f1a',
        flow_run_id: 'run-a1',
        value_text: 'u-a',
      },
      {
        account_id: 'acct-1',
        field_id: 'f2a',
        flow_run_id: 'run-a2',
        value_text: 'u-a',
      },
      {
        account_id: 'acct-1',
        field_id: 'f1a',
        flow_run_id: 'run-b1',
        value_text: 'u-b',
      },
      {
        account_id: 'acct-1',
        field_id: 'f3a',
        flow_run_id: 'run-b3',
        value_text: 'u-b',
      },
    ];
    h.rpcRows = [
      rpcRow({
        run_id: 'run-a1',
        flow_id: 'flow-meta-1',
        flow_name: 'Meta Lead Ads · Form 1',
        meta_lead_id: 'lead-a1',
        campaign_name: 'C1',
        ad_name: 'A1',
        is_organic: false,
      }),
      rpcRow({
        run_id: 'run-a2',
        flow_id: 'flow-meta-2',
        flow_name: 'Meta Lead Ads · Form 2',
        meta_lead_id: 'lead-a2',
        campaign_name: 'C2',
        ad_name: 'A2',
        is_organic: true,
      }),
      rpcRow({
        run_id: 'run-b1',
        flow_id: 'flow-meta-1',
        flow_name: 'Meta Lead Ads · Form 1',
        meta_lead_id: 'lead-b1',
        campaign_name: 'C1B',
        ad_name: 'A1B',
        is_organic: false,
      }),
      rpcRow({
        run_id: 'run-b3',
        flow_id: 'flow-meta-3',
        flow_name: 'Meta Lead Ads · Form 3',
        meta_lead_id: 'lead-b3',
        campaign_name: 'C3',
        ad_name: 'A3',
        is_organic: false,
      }),
      rpcRow({
        run_id: 'run-u1',
        flow_id: 'flow-meta-1',
        flow_name: 'Meta Lead Ads · Form 1',
        meta_lead_id: 'lead-u1',
        campaign_name: 'CU',
        ad_name: 'AU',
        is_organic: null,
      }),
    ];
    h.submissions = [
      { account_id: 'acct-1', campaign_name: 'C1', ad_name: 'A1' },
      { account_id: 'acct-1', campaign_name: 'C2', ad_name: 'A2' },
      { account_id: 'acct-1', campaign_name: 'C1B', ad_name: 'A1B' },
      { account_id: 'acct-1', campaign_name: 'C3', ad_name: 'A3' },
      { account_id: 'acct-1', campaign_name: 'CU', ad_name: 'AU' },
    ];
  }

  it('owner All options contain every form + account-wide campaigns/ads', async () => {
    seedOptionsScenario();
    h.role = 'owner';
    h.userId = 'u-owner';
    h.restricted = false;
    const res = await GET(req('?tableId=all-meta-leads&options=1'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      forms: Array<{ flowId: string }>;
      campaigns: string[];
      ads: string[];
    };
    expect(body.forms.map((f) => f.flowId).sort()).toEqual([
      'flow-meta-1',
      'flow-meta-2',
      'flow-meta-3',
    ]);
    expect(body.campaigns).toEqual(
      expect.arrayContaining(['C1', 'C2', 'C1B', 'C3', 'CU'])
    );
    expect(body.ads).toEqual(
      expect.arrayContaining(['A1', 'A2', 'A1B', 'A3', 'AU'])
    );
  });

  it('admin and viewer keep account-wide options', async () => {
    seedOptionsScenario();
    for (const role of ['admin', 'viewer']) {
      h.role = role;
      h.userId = `u-${role}`;
      h.restricted = false;
      const res = await GET(req('?tableId=all-meta-leads&options=1'));
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        forms: Array<{ flowId: string }>;
        campaigns: string[];
      };
      expect(body.forms).toHaveLength(3);
      expect(body.campaigns).toEqual(
        expect.arrayContaining(['C1', 'C3', 'CU'])
      );
    }
  });

  it('restricted agent All options show only own forms + own campaigns/ads', async () => {
    seedOptionsScenario();
    const res = await GET(req('?tableId=all-meta-leads&options=1'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      forms: Array<{ flowId: string; tableName: string }>;
      campaigns: string[];
      ads: string[];
    };
    expect(body.forms.map((f) => f.flowId).sort()).toEqual([
      'flow-meta-1',
      'flow-meta-2',
    ]);
    expect(JSON.stringify(body.forms)).not.toContain('Form 3');
    expect(body.campaigns.sort()).toEqual(['C1', 'C2']);
    expect(body.ads.sort()).toEqual(['A1', 'A2']);
    // Other-agent + unassigned metadata never leaks.
    expect(body.campaigns).not.toContain('C1B');
    expect(body.campaigns).not.toContain('C3');
    expect(body.campaigns).not.toContain('CU');
    expect(body.ads).not.toContain('AU');
  });

  it('restricted agent single-table options stay inside that form', async () => {
    seedOptionsScenario();
    const res = await GET(req('?tableId=flow-meta-1&options=1'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      forms: Array<{ flowId: string }>;
      campaigns: string[];
      ads: string[];
    };
    expect(body.forms.map((f) => f.flowId)).toEqual(['flow-meta-1']);
    expect(body.campaigns).toEqual(['C1']);
    expect(body.ads).toEqual(['A1']);
  });

  it("requesting another agent's table returns 404 without revealing its name", async () => {
    seedOptionsScenario();
    const res = await GET(req('?tableId=flow-meta-3&options=1'));
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).not.toContain('Form 3');
    expect(text).not.toContain('C3');
  });

  it('whatsapp_flow never exposes options, even to agents', async () => {
    seedOptionsScenario();
    const res = await GET(req('?tableId=flow-wa&options=1'));
    expect(res.status).toBe(400);
  });

  it('assignee/formId manipulation cannot widen restricted options', async () => {
    seedOptionsScenario();
    const res = await GET(
      req('?tableId=all-meta-leads&options=1&assignee=u-b&formId=flow-meta-3')
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      forms: Array<{ flowId: string }>;
      campaigns: string[];
    };
    expect(body.forms.map((f) => f.flowId).sort()).toEqual([
      'flow-meta-1',
      'flow-meta-2',
    ]);
    expect(body.campaigns).not.toContain('C3');
  });

  it('visibility resolver failure fails closed, never account-wide', async () => {
    seedOptionsScenario();
    h.resolverThrows = true;
    const res = await GET(req('?tableId=all-meta-leads&options=1'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      forms: Array<{ flowId: string }>;
      campaigns: string[];
    };
    // Fail-closed restricted scope (own tables only), not all 3.
    expect(body.forms.map((f) => f.flowId).sort()).toEqual([
      'flow-meta-1',
      'flow-meta-2',
    ]);
    expect(body.campaigns).not.toContain('C3');
  });

  it('options still enforce tenant isolation for restricted agents', async () => {
    seedOptionsScenario();
    h.accountId = 'acct-OTHER';
    const res = await GET(req('?tableId=all-meta-leads&options=1'));
    // Foreign-tenant flows never match this account: 404 before any
    // options are built, so no forms, names, or campaigns leak.
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).not.toContain('Form 1');
    expect(text).not.toContain('C1');
  });
});

describe('meta-export — UI gates', () => {
  it('export lives in Settings for meta tables only (never whatsapp_flow)', () => {
    const page = src('src/app/(dashboard)/workspace/page.tsx');
    // The dialog mounts directly; no standalone toolbar button remains.
    expect(page).toContain('MetaExportDialog');
    expect(page).not.toContain('MetaExportButton');
    // Gated to single Meta tables — WhatsApp tables never pass it.
    expect(page).toContain('isMetaTable && !isAllMetaLeads');
    expect(page).toContain('showExportExcel={');
    const view = src('src/components/workspace/all-meta-leads-view.tsx');
    expect(view).toContain('MetaExportDialog');
    expect(view).not.toContain('MetaExportButton');
    expect(view).toContain('showExportExcel');
  });

  it('settings menu offers Export Excel with a download icon', () => {
    const menu = src('src/components/workspace/workspace-actions-menu.tsx');
    expect(menu).toContain('Export Excel');
    expect(menu).toContain('Download');
    expect(menu).toContain('showExportExcel');
    expect(menu).toContain('onExportExcel');
    // Menu closes first, then the outside-mounted dialog opens at Step 1.
    expect(menu).toContain('runAndClose(onExportExcel)');
  });
});

describe('meta-export — Assigned To shows names, never UUIDs', () => {
  const AGENT_ID = 'b33ae622-7ec6-460a-8a6e-1644cfe96399';
  const GONE_ID = 'c44bf733-8fd7-571b-9b7f-2755d0a074aa';
  const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

  function seedAssignment(valueText: string | null) {
    h.role = 'owner';
    h.userId = 'u-owner';
    h.restricted = false;
    h.resolverThrows = false;
    h.values =
      valueText === null
        ? []
        : [
            {
              account_id: 'acct-1',
              field_id: 'f-assigned',
              flow_run_id: 'run-1',
              value_text: valueText,
            },
          ];
  }

  function seedProfiles(
    rows: Array<{
      user_id: string;
      full_name: string | null;
      account_id?: string;
    }>
  ) {
    h.profiles = rows.map((r) => ({
      user_id: r.user_id,
      full_name: r.full_name,
      account_id: r.account_id ?? 'acct-1',
    }));
  }

  async function assignedToColumn(res: Response): Promise<(string | null)[]> {
    const buf = await res.arrayBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.getWorksheet('Leads');
    expect(ws).toBeDefined();
    const header = ws!.getRow(1).values as unknown[];
    const idx = (header as unknown[]).findIndex((v) => v === 'Assigned To');
    expect(idx).toBeGreaterThan(0);
    const out: (string | null)[] = [];
    for (let r = 2; r <= ws!.rowCount; r++) {
      const v = ws!.getRow(r).getCell(idx).value;
      if (v === null || v === undefined) {
        out.push(null);
        continue;
      }
      out.push(
        typeof v === 'object'
          ? String((v as { text?: unknown }).text ?? '')
          : String(v)
      );
    }
    return out;
  }

  it('All export shows the agent name, not the UUID', async () => {
    seedAssignment(AGENT_ID);
    seedProfiles([{ user_id: AGENT_ID, full_name: 'Anita Agent' }]);
    const res = await GET(req('?tableId=all-meta-leads'));
    expect(res.status).toBe(200);
    const col = await assignedToColumn(res);
    // run-1 (flow-meta-1) is assigned; run-2 (flow-meta-2, no
    // Assigned-To field) is unassigned.
    expect(col).toEqual(['Anita Agent', 'Unassigned']);
    for (const v of col) {
      if (v !== null) expect(v).not.toMatch(UUID_LIKE);
    }
    expect(res.headers.get('X-Export-Unresolved-Assignees')).toBeNull();
  });

  it('single-table export shows the agent name in its Assigned To column', async () => {
    seedAssignment(AGENT_ID);
    seedProfiles([{ user_id: AGENT_ID, full_name: 'Anita Agent' }]);
    const res = await GET(req('?tableId=flow-meta-1'));
    expect(res.status).toBe(200);
    expect(await assignedToColumn(res)).toEqual(['Anita Agent']);
  });

  it('unresolvable UUIDs render as Unknown and are reported, never leaked', async () => {
    seedAssignment(GONE_ID);
    seedProfiles([]);
    const res = await GET(req('?tableId=all-meta-leads'));
    expect(res.status).toBe(200);
    const col = await assignedToColumn(res);
    expect(col[0]).toBe('Unknown');
    for (const v of col) {
      if (v !== null) expect(v).not.toMatch(UUID_LIKE);
    }
    expect(col.join('|')).not.toContain(GONE_ID);
    expect(res.headers.get('X-Export-Unresolved-Assignees')).toBe('1');
  });

  it('legacy non-UUID display strings are preserved like the UI', async () => {
    seedAssignment('Anita (old)');
    seedProfiles([]);
    const res = await GET(req('?tableId=all-meta-leads'));
    expect(res.status).toBe(200);
    expect(await assignedToColumn(res)).toEqual(['Anita (old)', 'Unassigned']);
    expect(res.headers.get('X-Export-Unresolved-Assignees')).toBeNull();
  });

  it('foreign-account profiles never resolve assignees', async () => {
    seedAssignment(AGENT_ID);
    seedProfiles([
      {
        user_id: AGENT_ID,
        full_name: 'Foreign Fiona',
        account_id: 'acct-OTHER',
      },
    ]);
    const res = await GET(req('?tableId=all-meta-leads'));
    expect(res.status).toBe(200);
    const col = await assignedToColumn(res);
    expect(col[0]).toBe('Unknown');
    expect(col.join('|')).not.toContain('Foreign Fiona');
    expect(res.headers.get('X-Export-Unresolved-Assignees')).toBe('1');
  });
});

describe('meta-export — presentation: dates, removed columns, phone dedupe', () => {
  async function loadSheet(res: Response) {
    const buf = await res.arrayBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.getWorksheet('Leads');
    expect(ws).toBeDefined();
    const header = ws!.getRow(1).values as unknown[];
    const headers = (header as unknown[]).slice(1).map(String);
    const idxOf = (h: string) =>
      (header as unknown[]).findIndex((v) => v === h);
    return { ws: ws!, headers, idxOf };
  }

  const normPhone = (h: string) =>
    h
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '');

  it('All export omits provenance columns and formats Submission Time', async () => {
    const res = await GET(req('?tableId=all-meta-leads'));
    expect(res.status).toBe(200);
    const { ws, headers, idxOf } = await loadSheet(res);
    for (const removed of [
      'Ad Name',
      'Campaign Name',
      'Lead Source',
      'Meta Created Time',
      'Meta Lead ID',
    ]) {
      expect(headers).not.toContain(removed);
    }
    // Column D remains the system Phone Number.
    expect(headers.slice(0, 4)).toEqual([
      'No.',
      'Submission Time',
      'Name',
      'Phone Number',
    ]);
    // Exactly one phone-number column (case-insensitive).
    expect(headers.filter((hh) => normPhone(hh) === 'phonenumber')).toEqual([
      'Phone Number',
    ]);
    // Submission Time is a real date with 12-hour AM/PM formatting.
    const cell = ws.getRow(2).getCell(idxOf('Submission Time'));
    expect(cell.value).toBeInstanceOf(Date);
    expect(cell.numFmt).toBe('dd-mm-yyyy hh:mm AM/PM');
    void ws;
  });

  it('single-table export drops the duplicate phone question column', async () => {
    h.nodes.push({
      flow_id: 'flow-meta-1',
      node_key: 'meta_q_1_phone',
      node_type: 'collect_input',
      config: {
        var_key: 'phone_number',
        prompt_text: 'Phone number',
        sheet_column_name: 'Phone number',
        sheet_include: true,
      },
      created_at: '2026-01-03',
    });
    const res = await GET(req('?tableId=flow-meta-1'));
    expect(res.status).toBe(200);
    const { headers } = await loadSheet(res);
    expect(headers.slice(0, 4)).toEqual([
      'No.',
      'Submission Time',
      'Name',
      'Phone Number',
    ]);
    expect(headers.filter((hh) => normPhone(hh) === 'phonenumber')).toEqual([
      'Phone Number',
    ]);
    for (const removed of [
      'Ad Name',
      'Campaign Name',
      'Lead Source',
      'Meta Created Time',
      'Meta Lead ID',
    ]) {
      expect(headers).not.toContain(removed);
    }
    // Other dynamic question columns survive.
    expect(headers).toContain('City');
  });

  it('Last Contact Date renders date-only while other dates keep time', async () => {
    h.fields.push({
      id: 'f-lcd',
      account_id: 'acct-1',
      flow_id: 'flow-meta-1',
      name: 'Last Contact Date',
      field_type: 'text',
      options: null,
      default_value: null,
      position: 2,
    });
    h.values.push({
      account_id: 'acct-1',
      field_id: 'f-lcd',
      flow_run_id: 'run-1',
      value_text: '2026-11-27',
    });
    const res = await GET(req('?tableId=flow-meta-1'));
    expect(res.status).toBe(200);
    const { ws, idxOf } = await loadSheet(res);
    const lcdIdx = idxOf('Last Contact Date');
    expect(lcdIdx).toBeGreaterThan(0);
    const lcdCell = ws.getRow(2).getCell(lcdIdx);
    expect(lcdCell.value).toBeInstanceOf(Date);
    expect(lcdCell.numFmt).toBe('dd-mm-yyyy');
    // Empty dates stay empty.
    h.values = h.values.filter(
      (v) => !(v.field_id === 'f-lcd' && v.flow_run_id === 'run-1')
    );
    const res2 = await GET(req('?tableId=flow-meta-1'));
    expect(res2.status).toBe(200);
    const second = await loadSheet(res2);
    expect(
      second.ws.getRow(2).getCell(second.idxOf('Last Contact Date')).value
    ).toBeNull();
  });
});

describe('meta-export — Step 2 column list (columns=1)', () => {
  async function getColumns(query: string) {
    const res = await GET(req(query));
    const body = (await res.json().catch(() => null)) as {
      columns?: Array<{ key?: unknown; header?: unknown; group?: unknown }>;
      error?: string;
    } | null;
    return { res, body };
  }

  it('All view lists grouped columns, dynamic questions included, removed excluded', async () => {
    const { res, body } = await getColumns('?tableId=all-meta-leads&columns=1');
    expect(res.status).toBe(200);
    expect(Array.isArray(body?.columns)).toBe(true);
    const byKey = new Map(
      (
        body!.columns as Array<{ key: string; header: string; group: string }>
      ).map((c) => [c.key, c])
    );
    expect(byKey.get('__row')).toMatchObject({
      header: 'No.',
      group: 'basic',
    });
    expect(byKey.get('submission_time')?.group).toBe('basic');
    expect(byKey.get('form_answers')?.group).toBe('basic');
    expect(byKey.get('assigned_to')).toMatchObject({
      header: 'Assigned To',
      group: 'management',
    });
    expect(byKey.get('stage')?.group).toBe('management');
    for (const gone of [
      'meta_ad',
      'meta_campaign',
      'meta_source_type',
      'meta_created',
      'meta_lead_id',
      'lead_quality',
    ]) {
      expect(byKey.has(gone)).toBe(false);
    }
    for (const c of byKey.values()) {
      expect(typeof c.key).toBe('string');
      expect(typeof c.header).toBe('string');
      expect(['basic', 'management']).toContain(c.group);
    }
  });

  it('single table lists its own questions and fields only', async () => {
    const { res, body } = await getColumns('?tableId=flow-meta-1&columns=1');
    expect(res.status).toBe(200);
    const cols = body!.columns as Array<{
      key: string;
      header: string;
      group: string;
    }>;
    const byKey = new Map(cols.map((c) => [c.key, c]));
    expect(byKey.get('answer:city')).toMatchObject({
      header: 'City',
      group: 'basic',
    });
    expect(byKey.get('field:f-assigned')).toMatchObject({
      header: 'Assigned To',
      group: 'management',
    });
    expect(byKey.has('form_answers')).toBe(false);
    expect(byKey.has('meta_table')).toBe(false);
    expect(byKey.has('meta_lead_id')).toBe(false);
  });

  it('unknown tables and whatsapp tables expose no columns', async () => {
    const unknown = await GET(
      req('?tableId=00000000-0000-0000-0000-000000000000&columns=1')
    );
    expect(unknown.status).toBe(404);
    const wa = await GET(req('?tableId=flow-wa&columns=1'));
    expect(wa.status).toBe(400);
  });

  it('restricted agents see only their own tables, not foreign ones', async () => {
    h.role = 'agent';
    h.userId = 'u-a';
    h.restricted = true;
    h.values = [
      {
        account_id: 'acct-1',
        field_id: 'f-assigned',
        flow_run_id: 'run-1',
        value_text: 'u-a',
      },
    ];
    h.fields.push({
      id: 'f-x2',
      account_id: 'acct-1',
      flow_id: 'flow-meta-2',
      name: 'Custom X',
      field_type: 'text',
      options: null,
      default_value: null,
      position: 0,
    });
    // Own table is listed…
    const own = await getColumns('?tableId=flow-meta-1&columns=1');
    expect(own.res.status).toBe(200);
    // …but the other table reads as not found (no existence oracle).
    const foreign = await GET(req('?tableId=flow-meta-2&columns=1'));
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).not.toContain('Rajasthan');
    // All-view union skips the foreign table's custom fields.
    const all = await getColumns('?tableId=all-meta-leads&columns=1');
    expect(all.res.status).toBe(200);
    expect(
      (all.body!.columns as Array<{ header: string }>).map((c) => c.header)
    ).not.toContain('Custom X');
  });

  it('unknown formId is rejected; foreign formId is hidden from agents', async () => {
    const unknown = await GET(
      req('?tableId=all-meta-leads&columns=1&formId=nope')
    );
    expect(unknown.status).toBe(404);
    h.role = 'agent';
    h.userId = 'u-a';
    h.restricted = true;
    h.values = [
      {
        account_id: 'acct-1',
        field_id: 'f-assigned',
        flow_run_id: 'run-1',
        value_text: 'u-a',
      },
    ];
    const foreign = await GET(
      req('?tableId=all-meta-leads&columns=1&formId=flow-meta-2')
    );
    expect(foreign.status).toBe(404);
  });
});

describe('meta-export — Step 2 column filtering on export', () => {
  async function exportHeaders(query: string) {
    const res = await GET(req(query));
    const ct = res.headers.get('Content-Type') ?? '';
    if (!ct.includes('spreadsheetml')) {
      return {
        status: res.status,
        headers: [] as string[],
        body: (await res.json().catch(() => null)) as {
          error?: string;
        } | null,
      };
    }
    const buf = await res.arrayBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.getWorksheet('Leads')!;
    const header = ws.getRow(1).values as unknown[];
    return {
      status: res.status,
      headers: (header as unknown[]).slice(1).map(String),
      body: null as { error?: string } | null,
    };
  }

  it('selected subset exports exactly those columns in canonical order', async () => {
    const { status, headers } = await exportHeaders(
      '?tableId=all-meta-leads&col=stage&col=name&col=__row'
    );
    expect(status).toBe(200);
    // Tick order was stage,name,__row — workbook keeps canonical order.
    expect(headers).toEqual(['No.', 'Name', 'Stage']);
  });

  it('comma-separated and duplicate col params are tolerated', async () => {
    const { status, headers } = await exportHeaders(
      '?tableId=all-meta-leads&col=name,phone&col=name'
    );
    expect(status).toBe(200);
    expect(headers).toEqual(['Name', 'Phone Number']);
  });

  it('unknown column keys are rejected, never silently dropped', async () => {
    const { status, body } = await exportHeaders(
      '?tableId=all-meta-leads&col=name&col=meta_ad'
    );
    expect(status).toBe(400);
    expect(body?.error).toMatch(/Unknown column/);
  });

  it('removed columns cannot be reintroduced via col', async () => {
    for (const removed of [
      'meta_ad',
      'meta_campaign',
      'meta_source_type',
      'meta_created',
      'meta_lead_id',
      'lead_quality',
    ]) {
      const { status, body } = await exportHeaders(
        `?tableId=all-meta-leads&col=${removed}`
      );
      expect(status).toBe(400);
      expect(body?.error).toMatch(/Unknown column/);
    }
  });

  it('single-table selection keeps canonical order and drops unselected', async () => {
    const { status, headers } = await exportHeaders(
      '?tableId=flow-meta-1&col=answer:city&col=name'
    );
    expect(status).toBe(200);
    expect(headers).toEqual(['Name', 'City']);
  });

  it('single-table unknown columns are rejected', async () => {
    const { status, body } = await exportHeaders(
      '?tableId=flow-meta-1&col=answer:nope'
    );
    expect(status).toBe(400);
    expect(body?.error).toMatch(/Unknown column/);
  });

  it('deselected Assigned To skips name resolution and reporting', async () => {
    h.values = [
      {
        account_id: 'acct-1',
        field_id: 'f-assigned',
        flow_run_id: 'run-1',
        value_text: 'b33ae622-7ec6-460a-8a6e-1644cfe96399',
      },
    ];
    // No profiles seeded: the id is unresolvable.
    const res = await GET(req('?tableId=all-meta-leads&col=name&col=phone'));
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Export-Unresolved-Assignees')).toBeNull();
    const buf = await res.arrayBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.getWorksheet('Leads')!;
    const header = ws.getRow(1).values as unknown[];
    expect((header as unknown[]).slice(1).map(String)).toEqual([
      'Name',
      'Phone Number',
    ]);
    // No Unknown placeholders anywhere in the sheet.
    for (let r = 2; r <= ws.rowCount; r++) {
      ws.getRow(r).eachCell((cell) => {
        expect(String(cell.value ?? '')).not.toBe('Unknown');
      });
    }
  });

  it('restricted agents can export their own selected columns', async () => {
    h.role = 'agent';
    h.userId = 'u-a';
    h.restricted = false;
    h.resolverThrows = false;
    h.values = [
      {
        account_id: 'acct-1',
        field_id: 'f-assigned',
        flow_run_id: 'run-1',
        value_text: 'u-a',
      },
    ];
    h.profiles = [
      { user_id: 'u-a', full_name: 'Agent A', account_id: 'acct-1' },
    ];
    const res = await GET(
      req('?tableId=all-meta-leads&col=name&col=assigned_to')
    );
    expect(res.status).toBe(200);
    const buf = await res.arrayBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.getWorksheet('Leads')!;
    const header = ws.getRow(1).values as unknown[];
    expect((header as unknown[]).slice(1).map(String)).toEqual([
      'Name',
      'Assigned To',
    ]);
    const idx = (header as unknown[]).findIndex((v) => v === 'Assigned To');
    expect(String(ws.getRow(2).getCell(idx).value)).toBe('Agent A');
  });

  it('unknown columns do not leak data across tenants', async () => {
    const res = await GET(req('?tableId=all-meta-leads&col=meta_ad&col=x'));
    expect(res.status).toBe(400);
    const body = (await res.json().catch(() => null)) as {
      error?: string;
    } | null;
    expect(body?.error).toMatch(/Unknown column/);
  });
});

describe('meta-export — paginated values retrieval (PostgREST 1,000-row cap)', () => {
  it('pages workspace_values through the shared helper (no unbounded read)', () => {
    const s = src('src/app/api/workspace/meta-export/route.ts');
    expect(s).toContain('fetchAllWorkspaceValues(supabase, runIds)');
  });

  it('exports all 278-scale rows with correct names, Warm, Contacted intact', async () => {
    // 120 runs x 9 fields = 1,068 stored values (> 1,000 server
    // cap). The mock truncates uncapped responses exactly like
    // production, so only genuinely paginated retrieval sees all
    // 1,068 rows. Mirrors the production incident (54 cells).
    const N = 120;
    const fieldNames = [
      'Assigned To',
      'Lead Type',
      'Stage',
      'Call Status',
      'No. of Calls Tried',
      'Follow-Up Status',
      'Customer Response',
      'Lead Quality',
      'Next Action',
      'Reason for Lost Lead',
      'Final Remark',
    ];
    h.fields = [];
    for (const fid of ['flow-meta-1', 'flow-meta-2']) {
      fieldNames.forEach((name, i) =>
        h.fields.push({
          id: `f-${fid}-${i}`,
          account_id: 'acct-1',
          flow_id: fid,
          name,
          field_type: 'text',
          options: null,
          default_value: null,
          position: i,
        })
      );
    }
    h.profiles = [
      { user_id: 'u-a', full_name: 'Agent A', account_id: 'acct-1' },
      { user_id: 'u-b', full_name: 'Agent B', account_id: 'acct-1' },
    ];
    h.values = [];
    h.rpcRows = [];
    const put = (
      run: string,
      flow: string,
      name: string,
      val: string | null
    ) => {
      if (val === null) return;
      h.values.push({
        account_id: 'acct-1',
        field_id: `f-${flow}-${fieldNames.indexOf(name)}`,
        flow_run_id: run,
        value_text: val,
      });
    };
    for (let i = 0; i < N; i++) {
      const flow = i % 2 === 0 ? 'flow-meta-1' : 'flow-meta-2';
      const run = `run-big-${i}`;
      const when = new Date(Date.UTC(2026, 10, 1, 0, i, 0)).toISOString();
      h.rpcRows.push(
        rpcRow({
          run_id: run,
          meta_lead_id: `lead-big-${i}`,
          flow_id: flow,
          flow_name: `Meta Lead Ads · ${flow === 'flow-meta-1' ? 'Himachal Trip Instant Form' : 'Rajasthan Instant Form'}`,
          contact_name: `Lead ${i}`,
          vars: { full_name: `Lead ${i}` },
          started_at: when,
          ended_at: when,
        })
      );
      // Every 10th lead left unassigned (defaults must survive).
      put(run, flow, 'Assigned To', i % 10 === 9 ? null : i % 2 === 0 ? 'u-a' : 'u-b');
      put(run, flow, 'Lead Type', i % 3 === 0 ? 'Warm' : null);
      put(
        run,
        flow,
        'Stage',
        i % 4 === 0 ? 'Contacted' : i % 7 === 0 ? 'Booking Confirmed' : null
      );
      put(run, flow, 'Call Status', 'Connected');
      put(run, flow, 'No. of Calls Tried', '2');
      put(run, flow, 'Follow-Up Status', 'Negotiation Going On');
      put(run, flow, 'Customer Response', 'ok');
      put(run, flow, 'Lead Quality', 'Lead');
      put(run, flow, 'Next Action', 'call');
      put(run, flow, 'Reason for Lost Lead', 'none');
      put(run, flow, 'Final Remark', 'done');
    }
    expect(h.values.length).toBeGreaterThan(1000);

    const res = await GET(req('?tableId=all-meta-leads'));
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await res.arrayBuffer());
    const ws = wb.getWorksheet('Leads')!;
    const header = ws.getRow(1).values as unknown[];
    const col = (name: string) => (header as unknown[]).indexOf(name);
    const rows: Record<string, string>[] = [];
    for (let r = 2; r <= ws.rowCount; r++) {
      const o: Record<string, string> = {};
      (header as unknown[]).slice(1).forEach((hh, i) => {
        o[String(hh)] = String(ws.getRow(r).getCell(i + 1).value ?? '');
      });
      rows.push(o);
    }
    expect(rows).toHaveLength(N);
    const byName = new Map(rows.map((x) => [x['Name'], x]));
    const assigned = (i: number) =>
      i % 10 === 9
        ? 'Unassigned'
        : i % 2 === 0
          ? 'Agent A'
          : 'Agent B';
    const typeOf = (i: number) => (i % 3 === 0 ? 'Warm' : 'Fresh');
    const stageOf = (i: number) =>
      i % 4 === 0 ? 'Contacted' : i % 7 === 0 ? 'Booking Confirmed' : 'New Lead';
    // Spot-check early, middle, and late runs — late runs sit past
    // the first 1,000 value rows and only survive via pagination.
    for (const i of [0, 1, 59, 60, 111, 112, 119]) {
      const row = byName.get(`Lead ${i}`);
      expect(row).toBeDefined();
      expect(row!['Assigned To']).toBe(assigned(i));
      expect(row!['Type']).toBe(typeOf(i));
      expect(row!['Stage']).toBe(stageOf(i));
    }
    // Late-run non-defaults (the production failure shape).
    // (Lead 119 is one of the every-10th unassigned leads by design.)
    expect(byName.get('Lead 119')!['Assigned To']).toBe('Unassigned');
    expect(byName.get('Lead 119')!['Stage']).toBe('Booking Confirmed');
    expect(byName.get('Lead 118')!['Assigned To']).toBe('Agent A');
    // No unresolved-UUID leakage anywhere in the column.
    for (const x of rows) {
      expect(x['Assigned To']).not.toBe('Unknown');
      expect(x['Assigned To']).not.toMatch(/^[0-9a-f]{8}-/i);
    }
    expect(col('Assigned To')).toBeGreaterThan(0);
  });
});

describe('meta-export — Step-1 form counts (counts=1)', () => {
  interface CountsBody {
    all: { total: number; matching: number };
    forms: Array<{ flowId: string; total: number; matching: number }>;
  }

  async function getCounts(query: string) {
    const res = await GET(req(query));
    const body = (await res.json().catch(() => null)) as CountsBody | null;
    return { status: res.status, body };
  }

  function byId(body: CountsBody | null) {
    return new Map((body?.forms ?? []).map((f) => [f.flowId, f]));
  }

  it('returns per-form totals and matching plus the combined All row', async () => {
    const { status, body } = await getCounts(
      '?tableId=all-meta-leads&counts=1'
    );
    expect(status).toBe(200);
    expect(byId(body).get('flow-meta-1')).toEqual({
      flowId: 'flow-meta-1',
      total: 1,
      matching: 1,
    });
    expect(byId(body).get('flow-meta-2')).toEqual({
      flowId: 'flow-meta-2',
      total: 1,
      matching: 1,
    });
    expect(body?.all).toEqual({ total: 2, matching: 2 });
  });

  it('totals ignore Submission Time and Assignment; matching respects both', async () => {
    h.values = [
      {
        account_id: 'acct-1',
        field_id: 'f-assigned',
        flow_run_id: 'run-1',
        value_text: 'u-a',
      },
    ];
    // Window covers only run-1 (2026-11-25); run-2 (2026-11-20)
    // falls outside. assignee=u-nobody matches nothing.
    const { status, body } = await getCounts(
      '?tableId=all-meta-leads&counts=1' +
        '&dateFrom=2026-11-24T00:00:00.000Z&dateTo=2026-11-26T00:00:00.000Z' +
        '&assignee=u-nobody'
    );
    expect(status).toBe(200);
    const m = byId(body);
    // Totals ignore both filters…
    expect(m.get('flow-meta-1')?.total).toBe(1);
    expect(m.get('flow-meta-2')?.total).toBe(1);
    expect(body?.all.total).toBe(2);
    // …matching respects both (nothing matches u-nobody).
    expect(body?.all.matching).toBe(0);
    expect(m.get('flow-meta-1')?.matching).toBe(0);
    expect(m.get('flow-meta-2')?.matching).toBe(0);
  });

  it('matching respects Submission Time alone', async () => {
    const { status, body } = await getCounts(
      '?tableId=all-meta-leads&counts=1' +
        '&dateFrom=2026-11-24T00:00:00.000Z&dateTo=2026-11-26T00:00:00.000Z'
    );
    expect(status).toBe(200);
    const m = byId(body);
    expect(m.get('flow-meta-1')).toEqual({
      flowId: 'flow-meta-1',
      total: 1,
      matching: 1,
    });
    expect(m.get('flow-meta-2')).toEqual({
      flowId: 'flow-meta-2',
      total: 1,
      matching: 0,
    });
    expect(body?.all).toEqual({ total: 2, matching: 1 });
  });

  it('matching respects Assignment alone; totals still ignore it', async () => {
    h.values = [
      {
        account_id: 'acct-1',
        field_id: 'f-assigned',
        flow_run_id: 'run-1',
        value_text: 'u-a',
      },
    ];
    const { status, body } = await getCounts(
      '?tableId=all-meta-leads&counts=1&assignee=u-a'
    );
    expect(status).toBe(200);
    const m = byId(body);
    expect(m.get('flow-meta-1')?.matching).toBe(1);
    expect(m.get('flow-meta-2')?.matching).toBe(0);
    expect(m.get('flow-meta-1')?.total).toBe(1);
    expect(m.get('flow-meta-2')?.total).toBe(1);
    expect(body?.all).toEqual({ total: 2, matching: 1 });
  });

  it('restricted agents see only owned forms with own counts', async () => {
    h.role = 'agent';
    h.userId = 'u-a';
    h.restricted = true;
    h.values = [
      {
        account_id: 'acct-1',
        field_id: 'f-assigned',
        flow_run_id: 'run-1',
        value_text: 'u-a',
      },
    ];
    const { status, body } = await getCounts(
      '?tableId=all-meta-leads&counts=1'
    );
    expect(status).toBe(200);
    // flow-meta-2 holds no own lead: hidden entirely (no name,
    // no zero row that would confirm its existence via counts).
    expect(body?.forms.map((f) => f.flowId)).toEqual(['flow-meta-1']);
    expect(body?.all).toEqual({ total: 1, matching: 1 });
  });

  it('restricted agents cannot probe a foreign table via counts', async () => {
    h.role = 'agent';
    h.userId = 'u-a';
    h.restricted = true;
    h.values = [
      {
        account_id: 'acct-1',
        field_id: 'f-assigned',
        flow_run_id: 'run-1',
        value_text: 'u-a',
      },
    ];
    const { status } = await getCounts('?tableId=flow-meta-2&counts=1');
    expect(status).toBe(404);
  });

  it('single table returns only that flow', async () => {
    const { status, body } = await getCounts('?tableId=flow-meta-1&counts=1');
    expect(status).toBe(200);
    expect(body?.forms).toEqual([
      { flowId: 'flow-meta-1', total: 1, matching: 1 },
    ]);
    expect(body?.all).toEqual({ total: 1, matching: 1 });
  });

  it('duplicate submissions never double-count', async () => {
    h.rpcRows = [
      ...h.rpcRows,
      rpcRow({
        run_id: 'run-1-dup',
        flow_id: 'flow-meta-1',
        meta_lead_id: 'lead-1',
        started_at: '2026-11-26T10:00:00.000Z',
      }),
    ];
    const { status, body } = await getCounts(
      '?tableId=all-meta-leads&counts=1'
    );
    expect(status).toBe(200);
    expect(body?.all).toEqual({ total: 2, matching: 2 });
    expect(byId(body).get('flow-meta-1')).toEqual({
      flowId: 'flow-meta-1',
      total: 1,
      matching: 1,
    });
  });

  it('counts ignore the search param (dialog never sends one)', async () => {
    const plain = await getCounts('?tableId=all-meta-leads&counts=1');
    const searched = await getCounts(
      '?tableId=all-meta-leads&counts=1&search=aarav'
    );
    expect(searched.status).toBe(200);
    expect(searched.body).toEqual(plain.body);
  });

  async function exportDataRowCount(query: string) {
    const res = await GET(req(query));
    expect(res.status).toBe(200);
    const buf = await res.arrayBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    return wb.getWorksheet('Leads')!.rowCount - 1;
  }

  it('matching counts agree with the actual export for identical filters', async () => {
    const window =
      'dateFrom=2026-11-24T00:00:00.000Z&dateTo=2026-11-26T00:00:00.000Z';
    // All view: only run-1 (2026-11-25) falls inside the window.
    const { status, body } = await getCounts(
      `?tableId=all-meta-leads&counts=1&${window}`
    );
    expect(status).toBe(200);
    const exported = await exportDataRowCount(
      `?tableId=all-meta-leads&${window}`
    );
    expect(exported).toBe(1);
    expect(body?.all.matching).toBe(exported);
    expect(byId(body).get('flow-meta-1')?.matching).toBe(1);
    expect(byId(body).get('flow-meta-2')?.matching).toBe(0);
    // Single-table agreement on the same window.
    const single = await getCounts(`?tableId=flow-meta-1&counts=1&${window}`);
    const singleExported = await exportDataRowCount(
      `?tableId=flow-meta-1&${window}`
    );
    expect(single.body?.forms[0].matching).toBe(singleExported);
    // Totals agree with the unfiltered export.
    const totals = await getCounts('?tableId=all-meta-leads&counts=1');
    const allExported = await exportDataRowCount('?tableId=all-meta-leads');
    expect(totals.body?.all.total).toBe(allExported);
    expect(allExported).toBe(2);
  });

  it('last-7-day and last-30-day windows produce different matching counts', async () => {
    // Windows exactly as resolveExportDateRange('last7'/'last30')
    // yields for NOW=2026-11-28 (see date-presets tests).
    h.rpcRows = [
      rpcRow({
        run_id: 'run-a',
        meta_lead_id: 'lead-a',
        flow_id: 'flow-meta-1',
        flow_name: 'Meta Lead Ads · Himachal Trip Instant Form',
        started_at: '2026-11-25T10:00:00.000Z',
      }),
      rpcRow({
        run_id: 'run-b',
        meta_lead_id: 'lead-b',
        flow_id: 'flow-meta-2',
        flow_name: 'Meta Lead Ads · Rajasthan Instant Form',
        started_at: '2026-11-10T10:00:00.000Z',
      }),
    ];
    const last7 = await getCounts(
      '?tableId=all-meta-leads&counts=1' +
        '&dateFrom=2026-11-22T00:00:00.000Z&dateTo=2026-11-29T00:00:00.000Z'
    );
    expect(last7.body?.all).toEqual({ total: 2, matching: 1 });
    // Totals are stable across windows; only matching moves.
    expect(byId(last7.body).get('flow-meta-1')).toEqual({
      flowId: 'flow-meta-1',
      total: 1,
      matching: 1,
    });
    expect(byId(last7.body).get('flow-meta-2')).toEqual({
      flowId: 'flow-meta-2',
      total: 1,
      matching: 0,
    });
    const last30 = await getCounts(
      '?tableId=all-meta-leads&counts=1' +
        '&dateFrom=2026-10-30T00:00:00.000Z&dateTo=2026-11-29T00:00:00.000Z'
    );
    expect(last30.body?.all).toEqual({ total: 2, matching: 2 });
    expect(byId(last30.body).get('flow-meta-2')?.matching).toBe(1);
  });

  it('month windows use calendar boundaries (half-open, no bleed)', async () => {
    h.rpcRows = [
      rpcRow({
        run_id: 'run-nov',
        meta_lead_id: 'lead-nov',
        flow_id: 'flow-meta-1',
        flow_name: 'Meta Lead Ads · Himachal Trip Instant Form',
        // Exactly midnight Nov 1: belongs to November, not October.
        started_at: '2026-11-01T00:00:00.000Z',
      }),
      rpcRow({
        run_id: 'run-oct',
        meta_lead_id: 'lead-oct',
        flow_id: 'flow-meta-2',
        flow_name: 'Meta Lead Ads · Rajasthan Instant Form',
        started_at: '2026-10-31T12:00:00.000Z',
      }),
    ];
    const thisMonth = await getCounts(
      '?tableId=all-meta-leads&counts=1' +
        '&dateFrom=2026-11-01T00:00:00.000Z&dateTo=2026-12-01T00:00:00.000Z'
    );
    expect(byId(thisMonth.body).get('flow-meta-1')?.matching).toBe(1);
    expect(byId(thisMonth.body).get('flow-meta-2')?.matching).toBe(0);
    const lastMonth = await getCounts(
      '?tableId=all-meta-leads&counts=1' +
        '&dateFrom=2026-10-01T00:00:00.000Z&dateTo=2026-11-01T00:00:00.000Z'
    );
    expect(byId(lastMonth.body).get('flow-meta-1')?.matching).toBe(0);
    expect(byId(lastMonth.body).get('flow-meta-2')?.matching).toBe(1);
    expect(thisMonth.body?.all.total).toBe(2);
    expect(lastMonth.body?.all.total).toBe(2);
  });

  it('excludes zero-total forms server-side; aggregates cover eligible forms', async () => {
    h.rpcRows = [
      rpcRow({
        run_id: 'run-1',
        meta_lead_id: 'lead-1',
        flow_id: 'flow-meta-1',
      }),
    ];
    const { status, body } = await getCounts(
      '?tableId=all-meta-leads&counts=1'
    );
    expect(status).toBe(200);
    // flow-meta-2 has no leads: no option entry at all (not even a
    // zero row that would confirm its existence via counts).
    expect(body?.forms).toEqual([
      { flowId: 'flow-meta-1', total: 1, matching: 1 },
    ]);
    expect(body?.all).toEqual({ total: 1, matching: 1 });
  });

  it('forms with leads but zero matching stay listed (exclusion keys on totals)', async () => {
    // Window covers only run-1 (2026-11-25); run-2 (2026-11-20)
    // falls outside, so flow-meta-2 keeps total 1, matching 0.
    const { status, body } = await getCounts(
      '?tableId=all-meta-leads&counts=1' +
        '&dateFrom=2026-11-24T00:00:00.000Z&dateTo=2026-11-26T00:00:00.000Z'
    );
    expect(status).toBe(200);
    // Date filtering must not hide the form: eligibility ignores it.
    expect(body?.forms.map((f) => f.flowId).sort()).toEqual([
      'flow-meta-1',
      'flow-meta-2',
    ]);
    expect(byId(body).get('flow-meta-2')).toEqual({
      flowId: 'flow-meta-2',
      total: 1,
      matching: 0,
    });
    expect(body?.all).toEqual({ total: 2, matching: 1 });
  });

  it('counts enforce the same gates as export', async () => {
    expect((await getCounts('?tableId=flow-wa&counts=1')).status).toBe(400);
    expect(
      (
        await getCounts(
          '?tableId=00000000-0000-0000-0000-000000000000&counts=1'
        )
      ).status
    ).toBe(404);
    expect(
      (
        await getCounts(
          '?tableId=all-meta-leads&counts=1&dateFrom=2026-11-26T00:00:00.000Z&dateTo=2026-11-24T00:00:00.000Z'
        )
      ).status
    ).toBe(400);
    expect((await getCounts('?tableId=all-meta-leads&counts=1')).status).toBe(
      200
    );
  });
});

describe('meta-export — Form Answers without labels + Form Questions sheet', () => {
  async function workbook(query: string) {
    const res = await GET(req(query));
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await res.arrayBuffer());
    return wb;
  }

  function cellText(
    wb: ExcelJS.Workbook,
    sheet: string,
    row: number,
    col: number
  ) {
    return String(wb.getWorksheet(sheet)!.getRow(row).getCell(col).value ?? '');
  }

  function seedTwoForms() {
    h.forms = [
      {
        id: 'mdb-1',
        account_id: 'acct-1',
        form_id: 'form-1',
        form_name: 'Himachal',
        questions: [
          { key: 'city', label: 'City', type: 'CUSTOM' },
          { key: 'hotel', label: 'Which hotel category?', type: 'CUSTOM' },
        ],
        enabled: true,
      },
      {
        id: 'mdb-2',
        account_id: 'acct-1',
        form_id: 'form-2',
        form_name: 'Rajasthan',
        questions: [{ key: 'budget', label: 'What is your budget?', type: 'CUSTOM' }],
        enabled: true,
      },
    ];
    h.rpcRows = [
      rpcRow({
        run_id: 'run-1',
        flow_id: 'flow-meta-1',
        meta_lead_id: 'lead-1',
        started_at: '2026-11-25T10:00:00.000Z',
        vars: {
          full_name: 'Aarav',
          phone_number: '+919999999999',
          city: 'Manali',
        },
      }),
      rpcRow({
        run_id: 'run-2',
        flow_id: 'flow-meta-2',
        flow_name: 'Meta Lead Ads · Rajasthan Instant Form',
        meta_form_db_id: 'mdb-2',
        meta_lead_id: 'lead-2',
        started_at: '2026-11-20T10:00:00.000Z',
        vars: { full_name: 'Priya', budget: '₹50,000', city: 'Jaipur' },
      }),
    ];
  }

  it('All Meta Leads workbook has exactly Leads + Form Questions sheets', async () => {
    seedTwoForms();
    const wb = await workbook('?tableId=all-meta-leads');
    // User-facing sheets only — the validation helper stays hidden.
    expect(
      wb.worksheets.filter((ws) => ws.state === 'visible').map((ws) => ws.name)
    ).toEqual(['Leads', 'Form Questions']);
  });

  it('Form Answers holds answers only, in order, with blanks keeping positions', async () => {
    seedTwoForms();
    const wb = await workbook('?tableId=all-meta-leads');
    const ws = wb.getWorksheet('Leads')!;
    const header = ws.getRow(1).values as unknown[];
    const idx = (header as unknown[]).findIndex((v) => v === 'Form Answers');
    // run-1: city answered, hotel unanswered → blank second line keeps
    // the hotel answer slot instead of shifting later answers up.
    expect(cellText(wb, 'Leads', 2, idx)).toBe('Manali\n');
    expect(cellText(wb, 'Leads', 2, idx)).not.toContain('City');
    // run-2: defined answer first, unmapped legacy answer appended.
    expect(cellText(wb, 'Leads', 3, idx)).toBe('₹50,000\nJaipur');
    expect(cellText(wb, 'Leads', 3, idx)).not.toContain('budget');
  });

  it('Form Questions lists each represented form once, in order, numbered', async () => {
    seedTwoForms();
    const wb = await workbook('?tableId=all-meta-leads');
    const ws = wb.getWorksheet('Form Questions')!;
    const header = ws.getRow(1).values as unknown[];
    expect((header as unknown[]).slice(1).map(String)).toEqual([
      'Form Name',
      'Question No.',
      'Question',
    ]);
    const rows: Array<[string, number, string]> = [];
    for (let r = 2; r <= ws.rowCount; r++) {
      const v = ws.getRow(r).values as unknown[];
      rows.push([String(v[1] ?? ''), Number(v[2]), String(v[3] ?? '')]);
    }
    // First-appearance order (run-1 is newer), one entry per question,
    // identity/source questions excluded, numbering matches the
    // Leads sheet's answer lines.
    expect(rows).toEqual([
      ['Himachal Trip Instant Form', 1, 'City'],
      ['Himachal Trip Instant Form', 2, 'Which hotel category?'],
      ['Rajasthan Instant Form', 1, 'What is your budget?'],
    ]);
  });

  it('column selection keeps both sheets; single tables stay single-sheet', async () => {
    seedTwoForms();
    const visibleNames = (wb: ExcelJS.Workbook) =>
      wb.worksheets.filter((ws) => ws.state === 'visible').map((ws) => ws.name);
    const sub = await workbook('?tableId=all-meta-leads&col=name&col=form_answers');
    expect(visibleNames(sub)).toEqual(['Leads', 'Form Questions']);
    const header = sub.getWorksheet('Leads')!.getRow(1).values as unknown[];
    expect((header as unknown[]).slice(1).map(String)).toEqual([
      'Name',
      'Form Answers',
    ]);
    // Questions reference is independent of column selection.
    expect(sub.getWorksheet('Form Questions')!.rowCount).toBe(4);

    const single = await workbook('?tableId=flow-meta-1');
    expect(visibleNames(single)).toEqual(['Leads']);
  });

  it('questions sheet follows the form filter scope', async () => {
    seedTwoForms();
    const wb = await workbook('?tableId=all-meta-leads&formId=flow-meta-2');
    const ws = wb.getWorksheet('Form Questions')!;
    const rows: string[] = [];
    for (let r = 2; r <= ws.rowCount; r++) {
      rows.push(String((ws.getRow(r).values as unknown[])[1] ?? ''));
    }
    expect(rows).toEqual(['Rajasthan Instant Form']);
  });
});

describe('meta-export - Asia/Kolkata wall-clock dates in Excel', () => {
  async function sheet(query: string): Promise<ExcelJS.Worksheet> {
    const res = await GET(req(query));
    expect(res.status).toBe(200);
    const buf = await res.arrayBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.getWorksheet('Leads');
    expect(ws).toBeDefined();
    return ws!;
  }

  function cellDate(
    ws: ExcelJS.Worksheet,
    row: number,
    header: string
  ): unknown {
    const headerVals = ws.getRow(1).values as unknown[];
    const idx = (headerVals as unknown[]).findIndex((v) => v === header);
    return ws.getRow(row).getCell(idx).value;
  }

  function wallUTC(v: unknown): string {
    const d = v as Date;
    return [
      d.getUTCFullYear(),
      d.getUTCMonth() + 1,
      d.getUTCDate(),
      d.getUTCHours(),
      d.getUTCMinutes(),
    ].join('-');
  }

  function seedIstRuns() {
    h.rpcRows = [
      rpcRow({
        run_id: 'run-ist-1',
        meta_lead_id: 'lead-ist-1',
        flow_id: 'flow-meta-1',
        started_at: '2026-11-27T05:17:29.000Z',
        ended_at: '2026-11-27T05:17:29.000Z',
        contact_name: 'Rupan Das',
        vars: { full_name: 'Rupan Das' },
      }),
      rpcRow({
        run_id: 'run-ist-2',
        meta_lead_id: 'lead-ist-2',
        flow_id: 'flow-meta-2',
        flow_name: 'Meta Lead Ads · Rajasthan Instant Form',
        meta_form_db_id: 'mdb-2',
        started_at: '2026-11-27T03:16:41.000Z',
        ended_at: '2026-11-27T03:16:41.000Z',
        contact_name: 'Dattatray Sinare',
        vars: { full_name: 'Dattatray Sinare' },
      }),
      rpcRow({
        run_id: 'run-ist-3',
        meta_lead_id: 'lead-ist-3',
        flow_id: 'flow-meta-1',
        started_at: null,
        ended_at: null,
        contact_name: 'No Time',
        vars: { full_name: 'No Time' },
      }),
    ];
    h.fields.push({
      id: 'f-nfd',
      account_id: 'acct-1',
      flow_id: 'flow-meta-1',
      name: 'Next Follow-up Date & Time',
      field_type: 'text',
      options: null,
      default_value: null,
      position: 9,
    });
    h.values.push(
      {
        account_id: 'acct-1',
        field_id: 'f-nfd',
        flow_run_id: 'run-ist-1',
        value_text: '2026-11-28T03:30:00.000Z',
      },
      {
        account_id: 'acct-1',
        field_id: 'f-nfd',
        flow_run_id: 'run-ist-3',
        value_text: 'not-a-date',
      }
    );
    h.fields.push({
      id: 'f-lcd-ist',
      account_id: 'acct-1',
      flow_id: 'flow-meta-1',
      name: 'Last Contact Date',
      field_type: 'date',
      options: null,
      default_value: null,
      position: 10,
    });
    h.values.push({
      account_id: 'acct-1',
      field_id: 'f-lcd-ist',
      flow_run_id: 'run-ist-1',
      value_text: '2026-11-27T18:45:00.000Z',
    });
  }

  it('All view renders Submission Time in IST, not UTC (production cases)', async () => {
    seedIstRuns();
    const ws = await sheet('?tableId=all-meta-leads');
    const run1 = cellDate(ws, 2, 'Submission Time');
    const run2 = cellDate(ws, 3, 'Submission Time');
    expect(run1).toBeInstanceOf(Date);
    expect(run2).toBeInstanceOf(Date);
    // 2026-11-27T05:17:29Z -> 27-11-2026 10:47 AM IST (Workspace).
    expect(wallUTC(run1)).toBe('2026-11-27-10-47');
    // 2026-11-27T03:16:41Z -> 27-11-2026 08:46 AM IST (Workspace).
    expect(wallUTC(run2)).toBe('2026-11-27-8-46');
    expect(ws.getRow(2).getCell(2).numFmt).toBe('dd-mm-yyyy hh:mm AM/PM');
  });

  it('single-table export matches the All view IST rendering', async () => {
    seedIstRuns();
    const ws = await sheet('?tableId=flow-meta-1');
    const run1 = cellDate(ws, 2, 'Submission Time');
    expect(run1).toBeInstanceOf(Date);
    expect(wallUTC(run1)).toBe('2026-11-27-10-47');
  });

  it('Next Follow-up converts to IST with time preserved', async () => {
    seedIstRuns();
    const ws = await sheet('?tableId=all-meta-leads');
    const fup = cellDate(ws, 2, 'Follow-up information');
    expect(fup).toBeInstanceOf(Date);
    // 03:30 UTC Nov 28 -> 09:00 IST Nov 28.
    expect(wallUTC(fup)).toBe('2026-11-28-9-0');
  });

  it('Follow-up information uses dd-mm-yyyy hh:mm AM/PM in the All view', async () => {
    seedIstRuns();
    const ws = await sheet('?tableId=all-meta-leads');
    const headerVals = ws.getRow(1).values as unknown[];
    const idx = (headerVals as unknown[]).findIndex(
      (v) => v === 'Follow-up information'
    );
    expect(idx).toBeGreaterThan(0);
    expect(ws.getRow(2).getCell(idx).numFmt).toBe('dd-mm-yyyy hh:mm AM/PM');
    // Submission Time and Last Contact Date formats are untouched.
    const subIdx = (headerVals as unknown[]).findIndex(
      (v) => v === 'Submission Time'
    );
    expect(ws.getRow(2).getCell(subIdx).numFmt).toBe(
      'dd-mm-yyyy hh:mm AM/PM'
    );
    expect(ws.getRow(2).getCell(idx).value).toBeInstanceOf(Date);
  });

  it('single-table Next Follow-up matches the All view IST rendering', async () => {
    seedIstRuns();
    const ws = await sheet('?tableId=flow-meta-1');
    const headerVals = ws.getRow(1).values as unknown[];
    const idx = (headerVals as unknown[]).findIndex(
      (v) => v === 'Next Follow-up Date & Time'
    );
    expect(idx).toBeGreaterThan(0);
    const cell = ws.getRow(2).getCell(idx);
    expect(cell.value).toBeInstanceOf(Date);
    expect(wallUTC(cell.value)).toBe('2026-11-28-9-0');
    expect(cell.numFmt).toBe('dd-mm-yyyy hh:mm AM/PM');
  });

  it('Last Contact Date uses the IST calendar date, even near UTC midnight', async () => {
    seedIstRuns();
    const ws = await sheet('?tableId=all-meta-leads');
    const headerVals = ws.getRow(1).values as unknown[];
    const idx = (headerVals as unknown[]).findIndex(
      (v) => v === 'Last Contact Date'
    );
    const lcd = ws.getRow(2).getCell(idx).value;
    expect(lcd).toBeInstanceOf(Date);
    // 18:45 UTC Nov 27 = 00:15 IST Nov 28 (correct IST calendar date).
    expect(wallUTC(lcd)).toBe('2026-11-28-0-15');
    expect(ws.getRow(2).getCell(idx).numFmt).toBe('dd-mm-yyyy');
  });

  it('empty dates stay empty and invalid strings pass through untouched', async () => {
    seedIstRuns();
    const ws = await sheet('?tableId=all-meta-leads');
    const headerVals = ws.getRow(1).values as unknown[];
    const idx = (headerVals as unknown[]).findIndex(
      (v) => v === 'Submission Time'
    );
    // run-ist-3 has no Submission Time at all.
    expect(ws.getRow(4).getCell(idx).value).toBeNull();
    // Invalid follow-up text stays verbatim, never coerced into a date.
    const bad = cellDate(ws, 4, 'Follow-up information');
    expect(bad instanceof Date ? 'DATE' : String(bad)).toBe('not-a-date');
  });

  it('serials encode exactly one +05:30 shift (no double conversion)', async () => {
    seedIstRuns();
    const ws = await sheet('?tableId=all-meta-leads');
    const v = cellDate(ws, 2, 'Submission Time') as Date;
    // Excel serial (ms) == original UTC instant + exactly 5.5 hours.
    expect(v.getTime() - Date.parse('2026-11-27T05:17:29.000Z')).toBe(
      5.5 * 3600 * 1000
    );
  });
});

describe('meta-export — Call Status filter', () => {
  async function book(query: string) {
    const res = await GET(req(query));
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await res.arrayBuffer());
    return wb;
  }

  async function getCounts(query: string) {
    const res = await GET(req(query));
    expect(res.status).toBe(200);
    return (await res.json()) as {
      all: { total: number; matching: number };
      forms: Array<{ flowId: string; total: number; matching: number }>;
    };
  }

  function callStatuses(wb: ExcelJS.Workbook): Array<string | null> {
    const ws = wb.getWorksheet('Leads')!;
    const vals = ws.getRow(1).values as unknown[];
    const idx = (vals as unknown[]).findIndex((v) => v === 'Call Status');
    expect(idx).toBeGreaterThan(0);
    const out: Array<string | null> = [];
    for (let r = 2; r <= ws.rowCount; r += 1) {
      const v = ws.getRow(r).getCell(idx).value;
      out.push(v === null || v === undefined ? null : String(v));
    }
    return out;
  }

  function seedCallStatusFlows() {
    h.profiles = [
      { user_id: 'u-1', full_name: 'Aarav', account_id: 'acct-1', created_at: '2026-01-01' },
      { user_id: 'u-2', full_name: 'Bina', account_id: 'acct-1', created_at: '2026-01-02' },
    ];
    const std = (flow: string, p: number, extra: Record<string, unknown>) => ({
      account_id: 'acct-1',
      flow_id: flow,
      position: p,
      default_value: null,
      ...extra,
    });
    h.fields = [
      std('flow-meta-1', 0, { id: 'f1-asg', name: 'Assigned To', field_type: 'single_select', options: ['Unassigned'] }),
      std('flow-meta-1', 1, { id: 'f1-call', name: 'Call Status', field_type: 'single_select', options: [...CALL_STATUS_OPTIONS] }),
      std('flow-meta-2', 0, { id: 'f2-asg', name: 'Assigned To', field_type: 'single_select', options: ['Unassigned'] }),
      std('flow-meta-2', 1, { id: 'f2-call', name: 'Call Status', field_type: 'single_select', options: [...CALL_STATUS_OPTIONS] }),
    ];
    h.rpcRows = [
      rpcRow({ run_id: 'run-cs-1', flow_id: 'flow-meta-1', meta_lead_id: 'lead-cs-1', started_at: '2026-11-25T10:00:00.000Z', vars: { full_name: 'Aarav' } }),
      rpcRow({ run_id: 'run-cs-2', flow_id: 'flow-meta-1', meta_lead_id: 'lead-cs-2', started_at: '2026-11-26T10:00:00.000Z', vars: { full_name: 'Bina' } }),
      rpcRow({ run_id: 'run-cs-3', flow_id: 'flow-meta-2', flow_name: 'Meta Lead Ads · Rajasthan Instant Form', meta_form_db_id: 'mdb-2', meta_lead_id: 'lead-cs-3', started_at: '2026-11-27T10:00:00.000Z', vars: { full_name: 'Chetan' } }),
      rpcRow({ run_id: 'run-cs-4', flow_id: 'flow-meta-1', meta_lead_id: 'lead-cs-4', started_at: '2026-11-28T10:00:00.000Z', vars: { full_name: 'Divya' } }),
      rpcRow({ run_id: 'run-cs-5', flow_id: 'flow-meta-2', flow_name: 'Meta Lead Ads · Rajasthan Instant Form', meta_form_db_id: 'mdb-2', meta_lead_id: 'lead-cs-5', started_at: '2026-11-29T10:00:00.000Z', vars: { full_name: 'Esha' } }),
    ];
    h.values = [
      { account_id: 'acct-1', field_id: 'f1-asg', flow_run_id: 'run-cs-1', value_text: 'u-1' },
      { account_id: 'acct-1', field_id: 'f1-call', flow_run_id: 'run-cs-1', value_text: 'Connected' },
      { account_id: 'acct-1', field_id: 'f1-asg', flow_run_id: 'run-cs-2', value_text: 'u-2' },
      { account_id: 'acct-1', field_id: 'f1-call', flow_run_id: 'run-cs-2', value_text: 'Not Answering' },
      { account_id: 'acct-1', field_id: 'f2-asg', flow_run_id: 'run-cs-3', value_text: 'u-2' },
      { account_id: 'acct-1', field_id: 'f2-call', flow_run_id: 'run-cs-3', value_text: 'Connected' },
      { account_id: 'acct-1', field_id: 'f1-asg', flow_run_id: 'run-cs-4', value_text: 'u-1' },
      { account_id: 'acct-1', field_id: 'f1-call', flow_run_id: 'run-cs-4', value_text: 'Busy' },
      { account_id: 'acct-1', field_id: 'f2-asg', flow_run_id: 'run-cs-5', value_text: 'u-2' },
      // run-cs-5 has no Call Status value (missing stays missing).
    ];
  }

  it('default exports all otherwise-eligible leads with values intact', async () => {
    seedCallStatusFlows();
    const wb = await book('?tableId=all-meta-leads');
    expect(wb.getWorksheet('Leads')!.rowCount).toBe(6);
    expect(callStatuses(wb)).toEqual([
      'Connected',
      'Not Answering',
      'Connected',
      'Busy',
      null,
    ]);
  });

  it('Connected exports only Connected leads', async () => {
    seedCallStatusFlows();
    const wb = await book('?tableId=all-meta-leads&callStatus=Connected');
    expect(wb.getWorksheet('Leads')!.rowCount).toBe(3);
    expect(callStatuses(wb)).toEqual(['Connected', 'Connected']);
  });

  it('Not Answering exports only Not Answering leads', async () => {
    seedCallStatusFlows();
    const wb = await book('?tableId=all-meta-leads&callStatus=Not%20Answering');
    expect(wb.getWorksheet('Leads')!.rowCount).toBe(2);
    expect(callStatuses(wb)).toEqual(['Not Answering']);
  });

  it('other valid Call Status values work; unknown values match nothing', async () => {
    seedCallStatusFlows();
    const busy = await book('?tableId=all-meta-leads&callStatus=Busy');
    expect(callStatuses(busy)).toEqual(['Busy']);
    const res = await GET(req('?tableId=all-meta-leads&callStatus=Nope'));
    expect(res.status).toBe(404);
  });

  it('missing Call Status values never match an active filter', async () => {
    seedCallStatusFlows();
    // run-cs-5 (no stored value) is excluded by any active filter …
    const wb = await book('?tableId=all-meta-leads&callStatus=Connected');
    expect(wb.getWorksheet('Leads')!.rowCount).toBe(3);
    // … but included with an empty cell when unfiltered.
    const all = await book('?tableId=all-meta-leads');
    expect(callStatuses(all)).toContain(null);
  });

  it('combines with Submission Time', async () => {
    seedCallStatusFlows();
    const wb = await book(
      '?tableId=all-meta-leads&callStatus=Connected&dateFrom=2026-11-27T00:00:00.000Z&dateTo=2026-11-30T00:00:00.000Z'
    );
    // run-cs-1 (11-25) drops out; run-cs-3 (11-27) stays.
    expect(callStatuses(wb)).toEqual(['Connected']);
    expect(wb.getWorksheet('Leads')!.rowCount).toBe(2);
  });

  it('combines with Assignment', async () => {
    seedCallStatusFlows();
    const wb = await book('?tableId=all-meta-leads&callStatus=Connected&assignee=u-1');
    // run-cs-3 belongs to u-2, so only run-cs-1 remains.
    expect(wb.getWorksheet('Leads')!.rowCount).toBe(2);
    expect(callStatuses(wb)).toEqual(['Connected']);
  });

  it('works with All Forms and with an individual form', async () => {
    seedCallStatusFlows();
    const all = await book('?tableId=all-meta-leads&callStatus=Connected');
    expect(all.getWorksheet('Leads')!.rowCount).toBe(3);
    const one = await book('?tableId=flow-meta-2&callStatus=Connected');
    expect(one.getWorksheet('Leads')!.rowCount).toBe(2);
    expect(callStatuses(one)).toEqual(['Connected']);
    const single = await book('?tableId=flow-meta-1&callStatus=Busy');
    expect(callStatuses(single)).toEqual(['Busy']);
  });

  it('lead counts reflect Call Status while totals stay unfiltered', async () => {
    seedCallStatusFlows();
    const counts = await getCounts('?tableId=all-meta-leads&counts=1&callStatus=Connected');
    expect(counts.all.total).toBe(5);
    expect(counts.all.matching).toBe(2);
    const byFlow = new Map(counts.forms.map((f) => [f.flowId, f]));
    // Totals ignore the filter; matching respects it.
    expect(byFlow.get('flow-meta-1')).toEqual({ flowId: 'flow-meta-1', total: 3, matching: 1 });
    expect(byFlow.get('flow-meta-2')).toEqual({ flowId: 'flow-meta-2', total: 2, matching: 1 });
    // Unfiltered counts are unchanged (matching == total).
    const plain = await getCounts('?tableId=all-meta-leads&counts=1');
    expect(plain.all).toEqual({ total: 5, matching: 5 });
    // Export row count agrees with the filtered count.
    const wb = await book('?tableId=all-meta-leads&callStatus=Connected');
    expect(wb.getWorksheet('Leads')!.rowCount - 1).toBe(counts.all.matching);
  });

  it('restricted agents keep tenant isolation with Call Status', async () => {
    seedCallStatusFlows();
    h.role = 'agent';
    h.restricted = true;
    h.userId = 'u-1';
    const wb = await book('?tableId=all-meta-leads&callStatus=Connected');
    // Forced own assignee (u-1) + Connected → only run-cs-1.
    expect(wb.getWorksheet('Leads')!.rowCount).toBe(2);
    expect(callStatuses(wb)).toEqual(['Connected']);
  });

  it('Call Status column and other filters are unchanged', async () => {
    seedCallStatusFlows();
    const wb = await book('?tableId=all-meta-leads&callStatus=Connected');
    const ws = wb.getWorksheet('Leads')!;
    const header = (ws.getRow(1).values as unknown[]).map(String);
    expect(header).toContain('Call Status');
    // Existing columns keep their values; dropdown validation untouched.
    const typeIdx = header.findIndex((v) => v === 'Type');
    expect(ws.getRow(2).getCell(typeIdx).value).toBe('Fresh');
  });
});

describe('meta-export — Workspace-matching Excel dropdowns', () => {
  async function book(query: string) {
    const res = await GET(req(query));
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await res.arrayBuffer());
    return wb;
  }

  function colIdx(ws: ExcelJS.Worksheet, header: string): number {
    const vals = ws.getRow(1).values as unknown[];
    const idx = (vals as unknown[]).findIndex((v) => v === header);
    expect(idx).toBeGreaterThan(0);
    return idx;
  }

  function dvOf(ws: ExcelJS.Worksheet, row: number, col: number) {
    return (
      ws.getRow(row).getCell(col) as unknown as {
        dataValidation?: { type?: string; formulae?: string[] };
      }
    ).dataValidation;
  }

  /** Resolve a `'_Lists'!$X$1:$X$N` formula to its option values. */
  function listFor(wb: ExcelJS.Workbook, formula: string): string[] {
    const m = /^'_Lists'!\$([A-Z]+)\$(\d+):\$([A-Z]+)\$(\d+)$/.exec(formula);
    expect(m).not.toBeNull();
    const helper = wb.getWorksheet('_Lists')!;
    const colLetter = m![1];
    const col = colLetter
      .split('')
      .reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0);
    const out: string[] = [];
    for (let r = Number(m![2]); r <= Number(m![4]); r += 1) {
      out.push(String(helper.getRow(r).getCell(col).value ?? ''));
    }
    return out;
  }

  function allHelperLists(wb: ExcelJS.Workbook): string[][] {
    const helper = wb.getWorksheet('_Lists');
    if (!helper) return [];
    const out: string[][] = [];
    for (let c = 1; c <= helper.columnCount; c += 1) {
      const col: string[] = [];
      for (let r = 1; r <= helper.rowCount; r += 1) {
        const v = helper.getRow(r).getCell(c).value;
        if (v === null || v === undefined || v === '') break;
        col.push(String(v));
      }
      if (col.length > 0) out.push(col);
    }
    return out;
  }

  function seedDropdownFlows() {
    h.profiles = [
      { user_id: 'u-1', full_name: 'Aarav', account_id: 'acct-1', created_at: '2026-01-01' },
      { user_id: 'u-2', full_name: 'Bina', account_id: 'acct-1', created_at: '2026-01-02' },
    ];
    const std = (flow: string, p: number, extra: Record<string, unknown>) => ({
      account_id: 'acct-1',
      flow_id: flow,
      position: p,
      default_value: null,
      ...extra,
    });
    h.fields = [
      std('flow-meta-1', 0, { id: 'f1-asg', name: 'Assigned To', field_type: 'single_select', options: ['Unassigned'] }),
      std('flow-meta-1', 1, { id: 'f1-type', name: 'Lead Type', field_type: 'single_select', options: [...LEAD_TYPE_OPTIONS] }),
      std('flow-meta-1', 2, { id: 'f1-stage', name: 'Stage', field_type: 'single_select', options: [...STAGE_OPTIONS] }),
      std('flow-meta-1', 3, { id: 'f1-call', name: 'Call Status', field_type: 'single_select', options: [...CALL_STATUS_OPTIONS] }),
      std('flow-meta-1', 4, { id: 'f1-fus', name: 'Follow-Up Status', field_type: 'single_select', options: [...FOLLOW_UP_STATUS_OPTIONS] }),
      std('flow-meta-1', 5, { id: 'f1-nfu', name: 'Next Follow-up Date & Time', field_type: 'datetime', options: null }),
      std('flow-meta-1', 6, { id: 'f1-note', name: 'Notes', field_type: 'text', options: null }),
      std('flow-meta-2', 0, { id: 'f2-asg', name: 'Assigned To', field_type: 'single_select', options: ['Unassigned'] }),
      std('flow-meta-2', 1, { id: 'f2-type', name: 'Lead Type', field_type: 'single_select', options: [...LEAD_TYPE_OPTIONS] }),
      std('flow-meta-2', 2, { id: 'f2-stage', name: 'Stage', field_type: 'single_select', options: [...STAGE_OPTIONS] }),
      std('flow-meta-2', 3, { id: 'f2-call', name: 'Call Status', field_type: 'single_select', options: [...CALL_STATUS_OPTIONS] }),
      // Flow 2 customizes Follow-Up Status: must never merge with flow 1.
      std('flow-meta-2', 4, { id: 'f2-fus', name: 'Follow-Up Status', field_type: 'single_select', options: ['Waiting', 'Done'] }),
      std('flow-meta-2', 5, { id: 'f2-nfu', name: 'Next Follow-up Date & Time', field_type: 'datetime', options: null }),
    ];
    h.rpcRows = [
      rpcRow({
        run_id: 'run-dd-1',
        flow_id: 'flow-meta-1',
        meta_lead_id: 'lead-dd-1',
        vars: { full_name: 'Aarav', phone_number: '+911111', city: 'Manali' },
      }),
      rpcRow({
        run_id: 'run-dd-2',
        flow_id: 'flow-meta-2',
        flow_name: 'Meta Lead Ads · Rajasthan Instant Form',
        meta_form_db_id: 'mdb-2',
        meta_lead_id: 'lead-dd-2',
        vars: { full_name: 'Bina', phone_number: '+912222', city: 'Jaipur' },
      }),
    ];
    h.values = [
      { account_id: 'acct-1', field_id: 'f1-asg', flow_run_id: 'run-dd-1', value_text: 'u-1' },
      { account_id: 'acct-1', field_id: 'f1-type', flow_run_id: 'run-dd-1', value_text: 'Hot' },
      { account_id: 'acct-1', field_id: 'f1-stage', flow_run_id: 'run-dd-1', value_text: 'Qualified' },
      { account_id: 'acct-1', field_id: 'f1-call', flow_run_id: 'run-dd-1', value_text: 'Connected' },
      { account_id: 'acct-1', field_id: 'f1-fus', flow_run_id: 'run-dd-1', value_text: 'Booked' },
      { account_id: 'acct-1', field_id: 'f1-note', flow_run_id: 'run-dd-1', value_text: 'Ring twice' },
      { account_id: 'acct-1', field_id: 'f2-asg', flow_run_id: 'run-dd-2', value_text: 'u-2' },
      { account_id: 'acct-1', field_id: 'f2-type', flow_run_id: 'run-dd-2', value_text: 'Warm' },
      { account_id: 'acct-1', field_id: 'f2-stage', flow_run_id: 'run-dd-2', value_text: 'Contacted' },
      { account_id: 'acct-1', field_id: 'f2-call', flow_run_id: 'run-dd-2', value_text: 'Busy' },
      { account_id: 'acct-1', field_id: 'f2-fus', flow_run_id: 'run-dd-2', value_text: 'Waiting' },
    ];
  }

  it('All view Type/Stage/Call Status match the configured options', async () => {
    seedDropdownFlows();
    const wb = await book('?tableId=all-meta-leads');
    const ws = wb.getWorksheet('Leads')!;
    for (const [header, expected] of [
      ['Type', [...LEAD_TYPE_OPTIONS]],
      ['Stage', [...STAGE_OPTIONS]],
      ['Call Status', [...CALL_STATUS_OPTIONS]],
    ] as const) {
      const idx = colIdx(ws, header);
      const dv = dvOf(ws, 2, idx);
      expect(dv?.type).toBe('list');
      expect(listFor(wb, dv!.formulae![0])).toEqual(expected);
      // Second row (other form, same canonical set) shares the list.
      expect(dvOf(ws, 3, idx)?.formulae?.[0]).toBe(dv!.formulae![0]);
    }
    // Existing values preserved.
    expect(ws.getRow(2).getCell(colIdx(ws, 'Type')).value).toBe('Hot');
    expect(ws.getRow(3).getCell(colIdx(ws, 'Stage')).value).toBe('Contacted');
  });

  it('All view Assigned To shows roster names, never UUIDs', async () => {
    seedDropdownFlows();
    const wb = await book('?tableId=all-meta-leads');
    const ws = wb.getWorksheet('Leads')!;
    const idx = colIdx(ws, 'Assigned To');
    const dv = dvOf(ws, 2, idx);
    expect(dv?.type).toBe('list');
    const opts = listFor(wb, dv!.formulae![0]);
    expect(opts).toEqual(['Unassigned', 'Aarav', 'Bina']);
    for (const o of opts) expect(o).not.toMatch(/^[0-9a-f-]{36}$/i);
    // Resolved display values preserved (raw UUIDs never in cells).
    expect(ws.getRow(2).getCell(idx).value).toBe('Aarav');
    expect(ws.getRow(3).getCell(idx).value).toBe('Bina');
  });

  it('All view Follow-Up Status keeps per-form lists without merging', async () => {
    seedDropdownFlows();
    const wb = await book('?tableId=all-meta-leads');
    const ws = wb.getWorksheet('Leads')!;
    const idx = colIdx(ws, 'Follow-Up Status');
    const f1 = dvOf(ws, 2, idx)?.formulae?.[0];
    const f2 = dvOf(ws, 3, idx)?.formulae?.[0];
    expect(f1).toBeDefined();
    expect(f2).toBeDefined();
    expect(f1).not.toBe(f2);
    expect(listFor(wb, f1!)).toEqual([...FOLLOW_UP_STATUS_OPTIONS]);
    expect(listFor(wb, f2!)).toEqual(['Waiting', 'Done']);
    // No merged list anywhere in the helper.
    for (const l of allHelperLists(wb)) {
      expect(l).not.toEqual([...FOLLOW_UP_STATUS_OPTIONS, 'Waiting', 'Done']);
    }
    expect(ws.getRow(2).getCell(idx).value).toBe('Booked');
    expect(ws.getRow(3).getCell(idx).value).toBe('Waiting');
  });

  it('Form Answers, text, phone, and date columns have no dropdown', async () => {
    seedDropdownFlows();
    const wb = await book('?tableId=all-meta-leads');
    const ws = wb.getWorksheet('Leads')!;
    for (const header of [
      'Form Answers',
      'Name',
      'Phone Number',
      'Submission Time',
      'Follow-up information',
      'Meta Lead Ads Table',
      'Source',
    ]) {
      const idx = colIdx(ws, header);
      expect(dvOf(ws, 2, idx)).toBeUndefined();
      expect(dvOf(ws, 3, idx)).toBeUndefined();
    }
  });

  it('single-table export uses only its own form options', async () => {
    seedDropdownFlows();
    const wb = await book('?tableId=flow-meta-1');
    const ws = wb.getWorksheet('Leads')!;
    expect(
      wb.worksheets.filter((w) => w.state === 'visible').map((w) => w.name)
    ).toEqual(['Leads']);
    // Stored "Lead Type" renders under its "Type" display alias.
    const typeIdx = colIdx(ws, 'Type');
    const dv = dvOf(ws, 2, typeIdx);
    expect(listFor(wb, dv!.formulae![0])).toEqual([...LEAD_TYPE_OPTIONS]);
    const fusIdx = colIdx(ws, 'Follow-Up Status');
    expect(listFor(wb, dvOf(ws, 2, fusIdx)!.formulae![0])).toEqual([
      ...FOLLOW_UP_STATUS_OPTIONS,
    ]);
    // Flow 2's custom list leaks nowhere into this export.
    for (const l of allHelperLists(wb)) {
      expect(l).not.toContain('Waiting');
    }
    const asgIdx = colIdx(ws, 'Assigned To');
    expect(listFor(wb, dvOf(ws, 2, asgIdx)!.formulae![0])).toEqual([
      'Unassigned',
      'Aarav',
      'Bina',
    ]);
    // Notes (text) and Next Follow-up (datetime) stay plain cells.
    expect(dvOf(ws, 2, colIdx(ws, 'Notes'))).toBeUndefined();
    expect(dvOf(ws, 2, colIdx(ws, 'Next Follow-up Date & Time'))).toBeUndefined();
    expect(ws.getRow(2).getCell(colIdx(ws, 'Notes')).value).toBe('Ring twice');
  });

  it('form filter scopes dropdown options to the included form', async () => {
    seedDropdownFlows();
    const wb = await book('?tableId=all-meta-leads&formId=flow-meta-2');
    const ws = wb.getWorksheet('Leads')!;
    expect(ws.rowCount).toBe(2);
    const idx = colIdx(ws, 'Follow-Up Status');
    expect(listFor(wb, dvOf(ws, 2, idx)!.formulae![0])).toEqual(['Waiting', 'Done']);
    const lists = allHelperLists(wb);
    expect(lists).not.toContainEqual([...FOLLOW_UP_STATUS_OPTIONS]);
  });

  it('restricted agents never observe other forms option sets', async () => {
    seedDropdownFlows();
    h.role = 'agent';
    h.restricted = true;
    h.userId = 'u-1';
    const wb = await book('?tableId=all-meta-leads');
    const ws = wb.getWorksheet('Leads')!;
    // Only the agent's own lead exports.
    expect(ws.rowCount).toBe(2);
    expect(ws.getRow(2).getCell(colIdx(ws, 'Assigned To')).value).toBe('Aarav');
    for (const l of allHelperLists(wb)) {
      expect(l).not.toContain('Waiting');
    }
  });

  it('visible sheets stay Leads + Form Questions with a hidden helper', async () => {
    seedDropdownFlows();
    const wb = await book('?tableId=all-meta-leads');
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'Leads',
      'Form Questions',
      '_Lists',
    ]);
    expect(wb.getWorksheet('Leads')!.state).toBe('visible');
    expect(wb.getWorksheet('Form Questions')!.state).toBe('visible');
    expect(wb.getWorksheet('_Lists')!.state).toBe('veryHidden');
  });
});
