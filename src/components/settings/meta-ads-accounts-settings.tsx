"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowRight, CheckCircle2, Eye, EyeOff, KeyRound, Loader2, RefreshCw, ShieldCheck, Unplug, XCircle } from "lucide-react";

import { useAuth } from "@/hooks/use-auth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EmptyState } from "@/components/dashboard/empty-state";
import {
  connectManualAccounts,
  selectAdsAccount,
  updateManualToken,
  verifyManualToken,
  verifyStoredConnection,
  type ManualDiscoveredAccount,
  type ManualVerifyResult,
} from "@/lib/meta-ads-analytics/client";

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
  is_selected: boolean;
}

/**
 * Meta Ad Accounts — owner-only advertising connection management.
 *
 * Manual System User tokens only (no Facebook login): the owner pastes
 * a token created in Meta Business Settings with ads_read on the ad
 * accounts. Tokens are verified server-side, encrypted at rest, and
 * never returned to the browser. Disconnecting here never touches
 * Lead Ads / CRM / WhatsApp.
 */
export function MetaAdsAccountsSettings() {
  const { accountRole } = useAuth();
  const isOwner = accountRole === "owner";

  const [accounts, setAccounts] = useState<ConnectedAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Manual token form.
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [actId, setActId] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [verified, setVerified] = useState<ManualVerifyResult | null>(null);
  const [selected, setSelected] = useState<string[]>([]);

  // Per-account actions.
  const [updateFor, setUpdateFor] = useState<string | null>(null);
  const [updateToken, setUpdateToken] = useState("");
  const [showUpdateToken, setShowUpdateToken] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [verifyingConn, setVerifyingConn] = useState<string | null>(null);
  const [selecting, setSelecting] = useState<string | null>(null);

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

  useEffect(() => {
    void load();
  }, [load]);

  // A lone connected account is the analytics account automatically —
  // persist the choice so the dashboard (and every login) uses it.
  useEffect(() => {
    if (loading || selecting || accounts.length !== 1) return;
    const only = accounts[0];
    if (!only || only.is_selected || only.status !== "connected") return;
    let cancelled = false;
    setSelecting(only.ad_account_id);
    selectAdsAccount(only.ad_account_id)
      .then(() => {
        if (!cancelled) void load();
      })
      .catch(() => {
        if (!cancelled) void load();
      })
      .finally(() => {
        if (!cancelled) setSelecting(null);
      });
    return () => {
      cancelled = true;
    };
  }, [loading, accounts, selecting, load]);

  async function handleVerify() {
    if (verifying || busy) return;
    if (!token.trim()) {
      setNotice("Paste a System User access token first.");
      return;
    }
    setVerifying(true);
    setNotice(null);
    setVerified(null);
    setSelected([]);
    try {
      const result = await verifyManualToken(token, actId.trim() || null);
      setVerified(result);
      if (result.direct) {
        setSelected([result.direct.id.replace(/^act_/, "")]);
      } else if (result.accounts.length === 1) {
        setSelected([result.accounts[0].id.replace(/^act_/, "")]);
      }
      setNotice(
        result.direct
          ? "Token verified for the supplied ad account. Connect it below."
          : result.accounts.length > 1
            ? `Token verified (${result.accounts.length} ad accounts accessible). Select the accounts to connect.`
            : "Token verified. Connect the ad account below.",
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Token verification failed.");
    } finally {
      setVerifying(false);
    }
  }

  async function handleConnect() {
    if (selected.length === 0 || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await connectManualAccounts(token, selected);
      setToken("");
      setShowToken(false);
      setVerified(null);
      setSelected([]);
      setActId("");
      setNotice(
        res.failed && res.failed.length > 0
          ? `Connected ${res.connected.length} account(s). ${res.failed.length} failed reporting verification: ${res.failed.map((f) => `${f.ad_account_id} (${f.error})`).join("; ")}`
          : "Advertising accounts connected. Initial synchronization will start shortly.",
      );
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not connect ad accounts.");
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdateToken(adAccountId: string) {
    if (updating || !updateToken.trim()) {
      if (!updateToken.trim()) setNotice("Paste the new token first.");
      return;
    }
    setUpdating(true);
    setNotice(null);
    try {
      const res = await updateManualToken(adAccountId, updateToken);
      setUpdateFor(null);
      setUpdateToken("");
      setShowUpdateToken(false);
      setNotice(`Token updated for ${res.account_name ?? adAccountId}. The new token was verified before replacing the old one.`);
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Token update failed. The existing token was left unchanged.");
    } finally {
      setUpdating(false);
    }
  }

  async function handleVerifyConnection(adAccountId: string) {
    if (verifyingConn) return;
    setVerifyingConn(adAccountId);
    setNotice(null);
    try {
      const res = await verifyStoredConnection(adAccountId);
      setNotice(
        `Verified: ${res.account.account_name ?? adAccountId} is reachable and advertising reports are readable.`,
      );
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Verification failed.");
      await load();
    } finally {
      setVerifyingConn(null);
    }
  }

  async function handleSelect(adAccountId: string, silent = false) {
    if (selecting) return;
    setSelecting(adAccountId);
    if (!silent) setNotice(null);
    try {
      await selectAdsAccount(adAccountId);
      await load();
      if (!silent) setNotice("Analytics will now use the selected ad account.");
    } catch (err) {
      if (!silent) setNotice(err instanceof Error ? err.message : "Could not select ad account.");
      else await load();
    } finally {
      setSelecting(null);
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

  const verifiedList: ManualDiscoveredAccount[] = verified
    ? verified.direct
      ? [verified.direct]
      : verified.accounts
    : [];

  return (
    <div className="space-y-5">
      <Card>
        <CardContent className="space-y-4 p-5">
          <div>
            <h3 className="font-semibold">Connect with a System User token</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              Paste a System User access token from Meta Business Settings with ads_read access on the ad accounts.
              Tokens are verified and stored securely — no Facebook login required. Independent of Lead Ads and CRM feedback.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="manual-ads-token">System User Access Token</Label>
            <div className="relative">
              <Input
                id="manual-ads-token"
                type={showToken ? "text" : "password"}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="Paste token (kept secret — never shown again after connecting)"
                autoComplete="off"
                className="pr-11"
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="absolute top-1/2 right-1 -translate-y-1/2"
                onClick={() => setShowToken((v) => !v)}
                aria-label={showToken ? "Hide token" : "Show token"}
              >
                {showToken ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </Button>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="manual-ads-account">Ad Account ID (optional)</Label>
            <Input
              id="manual-ads-account"
              value={actId}
              onChange={(e) => setActId(e.target.value)}
              placeholder="e.g. 1234567890 or act_1234567890"
              inputMode="numeric"
              autoComplete="off"
              className="max-w-xs"
            />
            <p className="text-xs text-muted-foreground">
              Leave blank to list every account the token can access. Fill it in when the token only reaches one account.
            </p>
          </div>
          <div>
            <Button onClick={handleVerify} disabled={verifying || busy || !token.trim()}>
              {verifying ? (<><Loader2 className="size-4 animate-spin" /> Verifying…</>) : (<><KeyRound className="size-4" /> Verify Token</>)}
            </Button>
          </div>
          {notice ? <p className="text-sm text-muted-foreground" role="status">{notice}</p> : null}
        </CardContent>
      </Card>

      {verified && verifiedList.length > 0 ? (
        <Card>
          <CardContent className="space-y-3 p-5">
            <h3 className="font-semibold">Select ad accounts</h3>
            <div className="space-y-2">
              {verifiedList.map((a) => (
                <label key={a.id} className="flex cursor-pointer items-center gap-3 rounded-md border border-border px-3 py-2.5 text-sm">
                  <input
                    type="checkbox"
                    checked={selected.includes(a.id.replace(/^act_/, ""))}
                    onChange={(e) => {
                      const id = a.id.replace(/^act_/, "");
                      setSelected((prev) => (e.target.checked ? [...prev, id] : prev.filter((x) => x !== id)));
                    }}
                  />
                  <span className="min-w-0 flex-1 truncate font-medium">{a.name ?? a.id}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {a.id}
                    {a.currency ? ` · ${a.currency}` : ""}
                    {a.timezone ? ` · ${a.timezone}` : ""}
                  </span>
                </label>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={handleConnect} disabled={busy || selected.length === 0}>
                {busy ? (<><Loader2 className="size-4 animate-spin" /> Connecting…</>) : (<>Connect Selected <ArrowRight className="size-4" /></>)}
              </Button>
              <Button variant="ghost" onClick={() => { setVerified(null); setSelected([]); }}>
                Cancel
              </Button>
            </div>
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
              No advertising accounts connected yet. Verify a System User token above to begin.
            </p>
          ) : (
            <ul className="space-y-2">
              {accounts.map((a) => (
                <li key={a.id} className="space-y-2 rounded-md border border-border px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-3">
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
                    {a.is_selected ? (
                      <Badge variant="outline" className="border-primary/40 text-primary">Selected for Analytics</Badge>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {a.status === "connected" && !a.is_selected ? (
                      <Button variant="outline" size="sm" onClick={() => void handleSelect(a.ad_account_id)} disabled={selecting !== null}>
                        {selecting === a.ad_account_id ? (<><Loader2 className="size-4 animate-spin" /> Selecting…</>) : "Use for Analytics"}
                      </Button>
                    ) : null}
                    <Button variant="outline" size="sm" onClick={() => void handleVerifyConnection(a.ad_account_id)} disabled={verifyingConn !== null}>
                      {verifyingConn === a.ad_account_id ? (<><Loader2 className="size-4 animate-spin" /> Verifying…</>) : (<><ShieldCheck className="size-4" /> Verify Connection</>)}
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => { setUpdateFor(updateFor === a.ad_account_id ? null : a.ad_account_id); setUpdateToken(""); setShowUpdateToken(false); }}>
                      <KeyRound className="size-4" /> Update Token
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => void handleDisconnect(a.ad_account_id)} disabled={busy}>
                      <Unplug className="size-4" /> Disconnect
                    </Button>
                  </div>
                  {updateFor === a.ad_account_id ? (
                    <div className="space-y-2 rounded-md bg-muted/40 p-3">
                      <Label htmlFor={`update-token-${a.id}`}>New System User Access Token</Label>
                      <div className="relative">
                        <Input
                          id={`update-token-${a.id}`}
                          type={showUpdateToken ? "text" : "password"}
                          value={updateToken}
                          onChange={(e) => setUpdateToken(e.target.value)}
                          placeholder="Paste new token — verified before replacing the old one"
                          autoComplete="off"
                          className="pr-11"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="absolute top-1/2 right-1 -translate-y-1/2"
                          onClick={() => setShowUpdateToken((v) => !v)}
                          aria-label={showUpdateToken ? "Hide token" : "Show token"}
                        >
                          {showUpdateToken ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                        </Button>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <Button size="sm" onClick={() => void handleUpdateToken(a.ad_account_id)} disabled={updating || !updateToken.trim()}>
                          {updating ? (<><Loader2 className="size-4 animate-spin" /> Updating…</>) : "Save New Token"}
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => { setUpdateFor(null); setUpdateToken(""); }}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
