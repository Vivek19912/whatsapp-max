'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Phone, Search } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

export interface PlusCampaignStat {
  flowId: string;
  flowName: string | null;
  total: number;
  open: number;
  inProgress: number;
  closed: number;
  /** Leads the calling queue would consider right now (never includes closed). */
  callable: number;
}

/** Display name for a campaign (same rule as the Workspace table trigger + Plus lead info). */
export function plusCampaignDisplayName(name: string | null | undefined): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return 'Untitled Campaign';
  return trimmed.replace(/^Meta Lead Ads\s*·\s*/, '');
}

interface PlusCampaignsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStartCampaign: (flowId: string) => void;
  /** Increment to refetch (e.g. after a disposition changes a stage). */
  refreshKey: number;
}

/**
 * Campaign Details — per-campaign Plus Workspace lead statistics.
 * Counts come from a single server-side aggregate
 * (GET /api/plus-workspace/campaigns) scoped to the caller's own
 * authorized visibility — never computed from fetched lead rows.
 */
export function PlusCampaignsModal({ open, onOpenChange, onStartCampaign, refreshKey }: PlusCampaignsModalProps) {
  const [campaigns, setCampaigns] = useState<PlusCampaignStat[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch('/api/plus-workspace/campaigns', { cache: 'no-store' });
      const json = (await res.json().catch(() => null)) as {
        campaigns?: PlusCampaignStat[];
        error?: string;
      } | null;
      if (!res.ok || !json || !Array.isArray(json.campaigns)) {
        throw new Error((json && typeof json.error === 'string' && json.error) || 'Could not load campaigns.');
      }
      setCampaigns(json.campaigns);
    } catch (err: unknown) {
      setLoadError(err instanceof Error ? err.message : 'Could not load campaigns.');
      setCampaigns([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, refreshKey, load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q || !campaigns) return campaigns ?? [];
    return campaigns.filter((c) => plusCampaignDisplayName(c.flowName).toLowerCase().includes(q));
  }, [campaigns, search]);

  function handleStart(flowId: string) {
    const target = campaigns?.find((c) => c.flowId === flowId) ?? null;
    if (target && target.callable <= 0) {
      toast.message('No callable leads in this campaign right now.');
      return;
    }
    onStartCampaign(flowId);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setSearch('');
        onOpenChange(next);
      }}
    >
      <DialogContent className="flex h-dvh max-h-dvh w-full min-w-0 flex-col gap-0 overflow-hidden rounded-none bg-background p-0 sm:h-auto sm:max-h-[90dvh] sm:w-[min(1024px,94vw)] sm:rounded-xl sm:bg-popover sm:max-w-[1024px]">
        <DialogHeader className="shrink-0 border-b border-border px-5 py-4 text-left [padding-top:max(1rem,env(safe-area-inset-top))]">
          <DialogTitle>Campaign Details</DialogTitle>
          <DialogDescription className="sr-only">
            Workspace Plus lead counts per campaign for your authorized leads.
          </DialogDescription>
        </DialogHeader>

        <div className="shrink-0 border-b border-border px-5 py-3">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder="Search campaigns"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9"
              aria-label="Search campaigns"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-5 animate-spin" /> Loading campaigns…
            </div>
          ) : loadError ? (
            <div className="space-y-3 py-8 text-center">
              <p className="text-sm text-destructive" role="alert">{loadError}</p>
              <Button variant="outline" size="sm" onClick={() => void load()}>
                Retry
              </Button>
            </div>
          ) : filtered.length === 0 ? (
            <p className="py-12 text-center text-sm text-muted-foreground">
              {search.trim() ? `No campaigns match “${search.trim()}”.` : 'No campaigns found.'}
            </p>
          ) : (
            <>
              {/* Mobile: compact campaign cards (desktop table hidden). */}
              <div className="space-y-3 md:hidden">
                {filtered.map((c, i) => (
                  <Card key={c.flowId}>
                    <CardContent className="space-y-3 p-4">
                      <p className="min-w-0 flex-1 text-sm font-semibold break-words">
                        <span className="text-muted-foreground">{i + 1}. </span>
                        {plusCampaignDisplayName(c.flowName)}
                      </p>
                      <dl className="grid grid-cols-2 gap-2 text-center">
                        <div className="rounded-md bg-muted/50 px-2 py-1.5">
                          <dt className="text-[11px] text-muted-foreground">Total</dt>
                          <dd className="text-sm font-semibold tabular-nums">{c.total}</dd>
                        </div>
                        <div className="rounded-md bg-muted/50 px-2 py-1.5">
                          <dt className="text-[11px] text-muted-foreground">Open</dt>
                          <dd className="text-sm font-semibold tabular-nums">{c.open}</dd>
                        </div>
                        <div className="rounded-md bg-muted/50 px-2 py-1.5">
                          <dt className="text-[11px] text-muted-foreground">In Progress</dt>
                          <dd className="text-sm font-semibold tabular-nums">{c.inProgress}</dd>
                        </div>
                        <div className="rounded-md bg-muted/50 px-2 py-1.5">
                          <dt className="text-[11px] text-muted-foreground">Closed</dt>
                          <dd className="text-sm font-semibold tabular-nums">{c.closed}</dd>
                        </div>
                      </dl>
                      <Button
                        className="min-h-[44px] w-full"
                        disabled={c.callable <= 0}
                        title={c.callable <= 0 ? 'No callable leads in this campaign right now' : `Call leads from ${plusCampaignDisplayName(c.flowName)}`}
                        onClick={() => handleStart(c.flowId)}
                      >
                        <Phone className="size-4" /> Start Calling
                      </Button>
                    </CardContent>
                  </Card>
                ))}
              </div>
              {/* Desktop: compact table, sticky header + scroll within the dialog. */}
              <div className="hidden max-h-[62vh] overflow-auto rounded-md border border-border md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="sticky top-0 z-10 bg-card">No.</TableHead>
                      <TableHead className="sticky top-0 z-10 bg-card">Campaign Name</TableHead>
                      <TableHead className="sticky top-0 z-10 bg-card text-right">Total Leads</TableHead>
                      <TableHead className="sticky top-0 z-10 bg-card text-right">Open Leads</TableHead>
                      <TableHead className="sticky top-0 z-10 bg-card text-right">In Progress Leads</TableHead>
                      <TableHead className="sticky top-0 z-10 bg-card text-right">Closed Leads</TableHead>
                      <TableHead className="sticky top-0 z-10 bg-card text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filtered.map((c, i) => (
                      <TableRow key={c.flowId}>
                        <TableCell className="py-1.5 tabular-nums text-muted-foreground">{i + 1}</TableCell>
                        <TableCell className="max-w-72 py-1.5 font-medium break-words">{plusCampaignDisplayName(c.flowName)}</TableCell>
                        <TableCell className="py-1.5 text-right tabular-nums">{c.total}</TableCell>
                        <TableCell className="py-1.5 text-right tabular-nums">{c.open}</TableCell>
                        <TableCell className="py-1.5 text-right tabular-nums">{c.inProgress}</TableCell>
                        <TableCell className="py-1.5 text-right tabular-nums">{c.closed}</TableCell>
                        <TableCell className="py-1.5 text-right">
                          <Button
                            size="sm"
                            className="min-h-[36px]"
                            disabled={c.callable <= 0}
                            title={c.callable <= 0 ? 'No callable leads in this campaign right now' : `Call leads from ${plusCampaignDisplayName(c.flowName)}`}
                            onClick={() => handleStart(c.flowId)}
                          >
                            <Phone className="size-4" /> Start Calling
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
        </div>

        <div className="flex shrink-0 justify-end border-t border-border p-4 [padding-bottom:calc(1rem+env(safe-area-inset-bottom))]">
          <Button variant="outline" className="min-h-[40px]" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
