import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  accountId: 'aaaaaaaa-0000-0000-0000-000000000001',
  userId: 'a1111111-0000-0000-0000-000000000001',
  role: 'agent' as string,
  plusEnabled: true,
  summaryRows: [] as Array<Record<string, unknown>>,
  bucketRows: [] as Array<Record<string, unknown>>,
  members: [] as Array<Record<string, unknown>>,
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
}));

function fakeSupabase() {
  const chain = () => {
    const api: Record<string, (...a: never[]) => unknown> = {};
    api.select = () => api;
    api.eq = () => api;
    api.neq = () => api;
    api.order = () => api;
    api.limit = () => api;
    api.maybeSingle = async () => {
      const m = h.members.find((x) => x.user_id === (api as { __uid?: string }).__uid);
      return { data: m ?? null, error: null };
    };
    api.then = (resolve: (v: unknown) => unknown) => resolve({ data: h.members, error: null });
    return api;
  };
  return {
    from: (table: string) => {
      if (table === 'profiles') {
        const api = chain() as Record<string, (...a: never[]) => unknown> & { __uid?: string };
        const origEq = api.eq as (...a: never[]) => unknown;
        api.eq = ((col: string, v: string) => {
          if (col === 'user_id') api.__uid = v;
          return origEq(col as never, v as never);
        }) as (...a: never[]) => unknown;
        return api;
      }
      return chain();
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      h.rpcCalls.push({ fn, args });
      if (fn === 'get_plus_reports_summary') return { data: h.summaryRows, error: null };
      if (fn === 'get_plus_reports_buckets') return { data: h.bucketRows, error: null };
      return { data: null, error: null };
    },
  };
}

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({
    supabase: fakeSupabase(),
    accountId: h.accountId,
    userId: h.userId,
    role: h.role,
  }),
  toErrorResponse: (err: unknown) => Response.json({ error: err instanceof Error ? err.message : 'err' }, { status: 500 }),
}));

vi.mock('@/lib/plus-workspace/access', () => ({
  getPlusFeatureAccess: async () => ({ workspace_enabled: true, plus_enabled: h.plusEnabled }),
  canUsePlusWorkspace: (_a: unknown, role: string) => role !== 'viewer' && h.plusEnabled,
}));

import { GET } from './route';

function req(params: Record<string, string>): Request {
  const q = new URLSearchParams(params);
  return new Request(`http://x/api/plus-workspace/reports?${q.toString()}`);
}

const WIN = { from: '2026-12-06T00:00:00.000Z', to: '2026-12-07T00:00:00.000Z' };

beforeEach(() => {
  h.role = 'agent';
  h.userId = 'a1111111-0000-0000-0000-000000000001';
  h.plusEnabled = true;
  h.rpcCalls = [];
  h.summaryRows = [
    { agent_user_id: h.userId, attempted: 2, connected: 1, not_connected: 1, first_at: '2026-12-06T09:00:00Z', last_at: '2026-12-06T11:00:00Z' },
  ];
  h.bucketRows = [{ bucket: '09', attempted: 1, connected: 1, not_connected: 0 }];
  h.members = [{ user_id: h.userId, full_name: 'Agent One', email: 'a@x.in', account_role: 'agent' }];
});

describe('plus reports auth', () => {
  it('agent is forced to self even when requesting another agent', async () => {
    const res = await GET(req({ ...WIN, agent: 'a2222222-0000-0000-0000-000000000002', tz: 'Asia/Kolkata' }));
    expect(res.status).toBe(200);
    const rpc = h.rpcCalls.find((c) => c.fn === 'get_plus_reports_summary');
    expect(rpc?.args.p_agent_id).toBe(h.userId);
    expect(rpc?.args.p_account_id).toBe(h.accountId);
  });
  it('admin can request team scope and rate is weighted', async () => {
    h.role = 'owner';
    h.summaryRows = [
      { agent_user_id: 'u1', attempted: 2, connected: 2, not_connected: 0, first_at: WIN.from, last_at: WIN.from },
      { agent_user_id: 'u2', attempted: 2, connected: 0, not_connected: 2, first_at: WIN.from, last_at: WIN.from },
    ];
    h.members = [
      { user_id: 'u1', full_name: 'A', email: 'a@x', account_role: 'agent' },
      { user_id: 'u2', full_name: 'B', email: 'b@x', account_role: 'agent' },
      { user_id: 'u3', full_name: 'Zero', email: 'z@x', account_role: 'agent' },
    ];
    const res = await GET(req({ ...WIN, agent: 'all', tz: 'Asia/Kolkata' }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { team: { attempted: number; connected: number; notConnected: number; connectionRate: number }; agents: Array<{ attempted: number; notConnected: number; connectionRate: number | null }> };
    expect(json.team.attempted).toBe(4);
    expect(json.team.connected).toBe(2);
    expect(json.team.notConnected).toBe(2);
    expect(json.team.connectionRate).toBeCloseTo(50);
    expect(json.agents.length).toBe(3);
    expect(json.agents.find((a) => a.attempted === 0)).toBeTruthy();
  });
  it('zero activity returns 0% rate with four zero values', async () => {
    h.role = 'owner';
    h.summaryRows = [];
    h.bucketRows = [];
    h.members = [{ user_id: h.userId, full_name: 'A', email: 'a@x', account_role: 'agent' }];
    const res = await GET(req({ ...WIN, agent: 'all', tz: 'Asia/Kolkata' }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { team: { attempted: number; connected: number; notConnected: number; connectionRate: number } };
    expect(json.team).toEqual({ attempted: 0, connected: 0, notConnected: 0, connectionRate: 0 });
  });
  it('cross-account agent id is rejected', async () => {
    h.role = 'owner';
    h.members = [{ user_id: h.userId, full_name: 'A', email: 'a@x', account_role: 'owner' }];
    const res = await GET(req({ ...WIN, agent: 'ffffffff-0000-0000-0000-000000000001', tz: 'Asia/Kolkata' }));
    expect(res.status).toBe(404);
  });
  it('viewer gets 403', async () => {
    h.role = 'viewer';
    const res = await GET(req({ ...WIN, agent: 'me', tz: 'Asia/Kolkata' }));
    expect(res.status).toBe(403);
  });
});
