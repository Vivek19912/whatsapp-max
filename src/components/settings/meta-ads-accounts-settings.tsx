"use client";

import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowRight, CheckCircle2, Loader2, PlugZap, RefreshCw, Unplug, XCircle } from "lucide-react";

import { useAuth } from "@/hooks/use-auth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/dashboard/empty-state";

interface ConnectedAccount {
  id: string;
  ad_account_id: string;
  account_name: string | null;
  currency: string | null;
  timezone: string | null;
  status: string;
  last_error: string | null;
  last_synced_at: string | null;
  has_scopes: boolean;
}

interface SessionAccount {
  id: string;
  name: string | null;
}

/**
 * Meta Ad Accounts — owner-only advertising connection management.
 * Independent OAuth + tokens from Lead Ads / CRM / WhatsApp.
 * Disconnecting here never touches those integrations.
 */
export function MetaAdsAccountsSettings() {
  const { accountRole } = useAuth();
  const searchParams = useSearchParams();
  const isOwner = accountRole === "owner";

  const [accounts, setAccounts] = useState<ConnectedAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sessionAccounts, setSessionAccounts] = useState<SessionAccount[] | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!isOwner) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/integrations/meta-ads-accounts/accounts", { cache: "no-store" });
      const json = (await res.json().catch(() => null)) as { accounts?: ConnectedAccount[]; error?: string } | null;
      if (!res.ok) throw new Error(json?.error || "Could not load ad accounts.");
      setAccounts(json?.accounts ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load ad accounts.");
    } finally {
      setLoading(false);
    }
  }, [isOwner]);

  const loadSession = useCallback(async () => {
    try {
      const res = await fetch("/api/integrations/meta-ads-accounts/oauth/session", { cache: "no-store" });
      const json = (await res.json().catch(() => null)) as { accounts?: SessionAccount[]; expired?: boolean } | null;
      if (res.ok && json && !json.expired) {
        setSessionAccounts(json.accounts ?? []);
        setSessionExpired(false);
      } else {
        setSessionAccounts(null);
        setSessionExpired(true);
      }
    } catch {
      setSessionAccounts(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (searchParams.get("meta_ads_oauth") === "select") {
      setNotice("Connected to Meta. Select the ad accounts to use.");
      void loadSession();
    } else if (searchParams.get("meta_ads_oauth") === "cancelled") {
      setNotice("Meta connection was cancelled.");
    } else if (searchParams.get("meta_ads_oauth") === "error") {
      setNotice("Meta connection failed. Please try again.");
    }
  }, [searchParams, loadSession]);

  async function handleSelect() {
    if (selected.length === 0 || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch("/api/integrations/meta-ads-accounts/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ad_account_ids: selected }),
      });
      const json = (await res.json().catch(() => null)) as { connected?: Array<unknown>; error?: string } | null;
      if (!res.ok) throw new Error(json?.error || "Could not connect ad accounts.");
      setSessionAccounts(null);
      setSelected([]);
      setNotice("Advertising accounts connected. Initial synchronization will start shortly.");
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not connect ad accounts.");
    } finally {
      setBusy(false);
    }
  }

  async function handleDisconnect(adAccountId: string) {
    if (busy) return;
    if (!window.confirm("Disconnect this ad account from Meta Ads Analytics? Cached reports are kept.")) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch("/api/integrations/meta-ads-accounts/disconnect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ad_account_id: adAccountId }),
      });
      const json = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(json?.error || "Could not disconnect.");
      setNotice("Ad account disconnected. Lead Ads and other integrations are unaffected.");
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not disconnect.");
    } finally {
      setBusy(false);
    }
  }

  if (!isOwner) {
    return <EmptyState title="Owner only" hint="Only the account owner can manage Meta ad account connections." />;
  }

  return (
    <div className="space-y-5">
      <Card>
        <CardContent className="space-y-3 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-semibold">Advertising accounts</h3>
              <p className="mt-1 text-sm text-muted-foreground">
                Connect Meta ad accounts for read-only advertising reporting. Independent of Lead Ads and CRM feedback.
              </p>
            </div>
            <Button
              onClick={() => {
                window.location.href = "/api/integrations/meta-ads-accounts/oauth/connect";
              }}
              disabled={busy}
            >
              <PlugZap className="size-4" /> Connect Meta Account
            </Button>
          </div>
          {notice ? <p className="text-sm text-muted-foreground" role="status">{notice}</p> : null}
        </CardContent>
      </Card>

      {sessionAccounts && sessionAccounts.length > 0 ? (
        <Card>
          <CardContent className="space-y-3 p-5">
            <h3 className="font-semibold">Select ad accounts</h3>
            <div className="space-y-2">
              {sessionAccounts.map((a) => (
                <label key={a.id} className="flex cursor-pointer items-center gap-3 rounded-md border border-border px-3 py-2.5 text-sm">
                  <input
                    type="checkbox"
                    checked={selected.includes(a.id)}
                    onChange={(e) => {
                      const id = a.id.replace(/^act_/, "");
                      setSelected((prev) => (e.target.checked ? [...prev, id] : prev.filter((x) => x !== id)));
                    }}
                  />
                  <span className="min-w-0 flex-1 truncate font-medium">{a.name ?? a.id}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">{a.id}</span>
                </label>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={handleSelect} disabled={busy || selected.length === 0}>
                {busy ? (<><Loader2 className="size-4 animate-spin" /> Connecting…</>) : (<>Connect Selected <ArrowRight className="size-4" /></>)}
              </Button>
              <Button variant="ghost" onClick={() => setSessionAccounts(null)}>
                Cancel
              </Button>
            </div>
            {sessionExpired ? <p className="text-xs text-amber-600">Session expired — reconnect to refresh the list.</p> : null}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardContent className="space-y-3 p-5">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-semibold">Connected accounts</h3>
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw className="size-4" /> Refresh
            </Button>
          </div>
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-5 animate-spin" /> Loading ad accounts…
            </div>
          ) : error ? (
            <div className="space-y-3 py-4 text-center">
              <p className="text-sm text-destructive" role="alert">{error}</p>
              <Button variant="outline" size="sm" onClick={() => void load()}>Retry</Button>
            </div>
          ) : accounts.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No advertising accounts connected yet. Connect a Meta account above to begin.
            </p>
          ) : (
            <ul className="space-y-2">
              {accounts.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center gap-3 rounded-md border border-border px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{a.account_name ?? a.ad_account_id}</p>
                    <p className="text-xs tabular-nums text-muted-foreground">
                      {a.ad_account_id}
                      {a.currency ? ` · ${a.currency}` : ""}
                      {a.timezone ? ` · ${a.timezone}` : ""}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {a.last_synced_at ? `Last synced ${new Date(a.last_synced_at).toLocaleString()}` : "Sync pending"}
                      {a.last_error ? ` · ${a.last_error}` : ""}
                    </p>
                  </div>
                  {a.status === "connected" ? (
                    <Badge variant="outline"><CheckCircle2 className="size-3" /> Connected</Badge>
                  ) : (
                    <Badge variant="outline"><XCircle className="size-3" /> {a.status === "needs_reauth" ? "Reconnect needed" : a.status}</Badge>
                  )}
                  <Button variant="ghost" size="sm" onClick={() => void handleDisconnect(a.ad_account_id)} disabled={busy}>
                    <Unplug className="size-4" /> Disconnect
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
