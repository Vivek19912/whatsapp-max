// GET /api/plus-workspace/reports — My Reports aggregation.
//
// Server-side aggregates over SUBMITTED plus_workspace_dispositions
// (208 auth helper + 209 disposition source; never CallVault).
// account_id always derives from the session; agents are forced to self.
// Admins/owners may request agent=all|me|<uuid in account>. Viewers 403.
import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { getPlusFeatureAccess, canUsePlusWorkspace } from '@/lib/plus-workspace/access';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SPAN_DAYS = 366;

function parseBound(v: string | null): number | null {
  const t = v ? Date.parse(v) : Number.NaN;
  return Number.isFinite(t) ? t : null;
}

function resolveTimeZone(raw: string | null): string {
  if (!raw) return 'Asia/Kolkata';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: raw });
    return raw;
  } catch {
    return 'Asia/Kolkata';
  }
}

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const access = await getPlusFeatureAccess(ctx.supabase, ctx.accountId, ctx.userId, ctx.role);
    if (!canUsePlusWorkspace(access, ctx.role)) {
      return NextResponse.json({ error: 'Workspace Plus reports are not enabled for this account.' }, { status: 403 });
    }

    const params = new URL(request.url).searchParams;
    const from = parseBound(params.get('from'));
    const to = parseBound(params.get('to'));
    if (from === null || to === null || !(from < to)) {
      return NextResponse.json({ error: "'from' and 'to' must be valid ISO timestamps with 'from' before 'to'." }, { status: 400 });
    }
    if ((to - from) / 86_400_000 > MAX_SPAN_DAYS) {
      return NextResponse.json({ error: 'Date range must be 366 days or less.' }, { status: 400 });
    }
    const tz = resolveTimeZone(params.get('tz'));
    const fromISO = new Date(from).toISOString();
    const toISO = new Date(to).toISOString();
    const singleDay = (() => {
      try {
        const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(from));
        const t = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(to - 1));
        return f === t;
      } catch {
        return false;
      }
    })();

    let agentParam = params.get('agent')?.trim() || 'me';
    if (ctx.role === 'agent') agentParam = 'me';

    const isTeam = agentParam === 'all';
    const isMe = agentParam === 'me' || agentParam === ctx.userId;
    let targetAgent: string | null = null;
    if (!isTeam && !isMe) {
      if (!UUID_RE.test(agentParam)) {
        return NextResponse.json({ error: "'agent' must be 'all', 'me', or a valid member id." }, { status: 400 });
      }
      if (ctx.role !== 'admin' && ctx.role !== 'owner') {
        return NextResponse.json({ error: 'Not permitted to view other agents.' }, { status: 403 });
      }
      const { data: member } = await ctx.supabase
        .from('profiles')
        .select('user_id')
        .eq('account_id', ctx.accountId)
        .eq('user_id', agentParam)
        .maybeSingle();
      if (!member) return NextResponse.json({ error: 'Agent not found in this account.' }, { status: 404 });
      targetAgent = agentParam;
    }

    const rpcAgent = isTeam ? null : targetAgent ?? (isMe ? ctx.userId : null);

    const [summaryRes, bucketsRes] = await Promise.all([
      ctx.supabase.rpc('get_plus_reports_summary', {
        p_account_id: ctx.accountId,
        p_from: fromISO,
        p_to: toISO,
        p_agent_id: rpcAgent,
      }),
      ctx.supabase.rpc('get_plus_reports_buckets', {
        p_account_id: ctx.accountId,
        p_from: fromISO,
        p_to: toISO,
        p_agent_id: rpcAgent,
        p_granularity: singleDay ? 'hour' : 'day',
        p_tz: tz,
      }),
    ]);
    if (summaryRes.error) throw summaryRes.error;
    if (bucketsRes.error) throw bucketsRes.error;

    const rows = ((summaryRes.data ?? []) as Array<{
      agent_user_id: string; attempted: number | string; connected: number | string;
      not_connected: number | string; first_at: string | null; last_at: string | null;
    }>).map((r) => ({
      agentUserId: r.agent_user_id,
      attempted: Number(r.attempted) || 0,
      connected: Number(r.connected) || 0,
      notConnected: Number(r.not_connected) || 0,
      firstCallAt: r.first_at,
      lastCallAt: r.last_at,
    }));

    const buckets = ((bucketsRes.data ?? []) as Array<{ bucket: string; attempted: number | string; connected: number | string; not_connected: number | string }>)
      .map((b) => ({ bucket: b.bucket, attempted: Number(b.attempted) || 0, connected: Number(b.connected) || 0, notConnected: Number(b.not_connected) || 0 }));

    const byId = new Map(rows.map((r) => [r.agentUserId, r]));

    // Roster for names + zero-activity inclusion (team scope only).
    let roster: Array<{ user_id: string; full_name: string | null; email: string | null; account_role: string }> = [];
    if (isTeam || isMe) {
      const { data: members } = await ctx.supabase
        .from('profiles')
        .select('user_id, full_name, email, account_role')
        .eq('account_id', ctx.accountId)
        .neq('account_role', 'viewer')
        .order('full_name', { ascending: true })
        .limit(200);
      roster = ((members ?? []) as typeof roster).filter((m) => m.account_role === 'owner' || m.account_role === 'admin' || m.account_role === 'agent');
    }
    const names = new Map(roster.map((m) => [m.user_id, m.full_name ?? m.email ?? null]));

    const withRate = (r: { agentUserId: string; attempted: number; connected: number; notConnected: number; firstCallAt: string | null; lastCallAt: string | null }) => ({
      agentUserId: r.agentUserId,
      agentName: names.get(r.agentUserId) ?? null,
      attempted: r.attempted,
      connected: r.connected,
      notConnected: r.notConnected,
      connectionRate: r.attempted > 0 ? (r.connected / r.attempted) * 100 : 0,
      firstCallAt: r.firstCallAt,
      lastCallAt: r.lastCallAt,
    });

    if (isTeam) {
      const agents = roster.map((m) => {
        const r = byId.get(m.user_id);
        if (r) return withRate({ ...r, agentUserId: m.user_id });
        return {
          agentUserId: m.user_id,
          agentName: m.full_name ?? m.email ?? null,
          attempted: 0,
          connected: 0,
          notConnected: 0,
          connectionRate: 0 as number | null,
          firstCallAt: null as string | null,
          lastCallAt: null as string | null,
        };
      });
      const attempted = agents.reduce((s, a) => s + a.attempted, 0);
      const connected = agents.reduce((s, a) => s + a.connected, 0);
      const notConnected = agents.reduce((s, a) => s + a.notConnected, 0);
      return NextResponse.json({
        scope: 'team',
        window: { from: fromISO, to: toISO, tz, singleDay },
        me: null,
        agent: null,
        team: { attempted, connected, notConnected, connectionRate: attempted > 0 ? (connected / attempted) * 100 : 0 },
        agents,
        buckets,
      });
    }

    const mineId = targetAgent ?? ctx.userId;
    const mine = byId.get(mineId);
    const report = mine
      ? withRate({ ...mine, agentUserId: mineId })
      : {
          agentUserId: mineId,
          agentName: names.get(mineId) ?? null,
          attempted: 0,
          connected: 0,
          notConnected: 0,
          connectionRate: 0 as number | null,
          firstCallAt: null as string | null,
          lastCallAt: null as string | null,
        };
    return NextResponse.json({
      scope: targetAgent ? 'agent' : 'me',
      window: { from: fromISO, to: toISO, tz, singleDay },
      me: targetAgent ? null : report,
      agent: targetAgent ? report : null,
      team: null,
      agents: [report],
      buckets,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
