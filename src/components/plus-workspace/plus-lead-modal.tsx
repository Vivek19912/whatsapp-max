'use client';

import { useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { PlusLeadInfo } from './plus-lead-info';
import { PlusDispose } from './plus-dispose';

interface Payload {
  lead: {
    run_id: string;
    flow_id: string;
    flow_name: string | null;
    table_name: string;
    contact_id: string | null;
    conversation_id: string | null;
    name: string | null;
    phone: string | null;
    email: string | null;
    started_at: string;
    source: string | null;
    answers: Record<string, string | null>;
    answer_labels: Record<string, string>;
    meta: { campaign_name: string | null; ad_name: string | null } | null;
  };
  plus_state: { stage: string; next_followup_at: string | null };
  reservation_id: string;
}

export function PlusLeadModal({ payload, onClose }: { payload: Payload; onClose: (submitted: boolean) => void }) {
  const [tab, setTab] = useState<'info' | 'dispose'>('info');
  const [dirty, setDirty] = useState(false);
  const [confirming, setConfirming] = useState(false);

  function requestClose() {
    if (dirty && !confirming) {
      setConfirming(true);
      return;
    }
    onClose(false);
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
    >
      <DialogContent className="flex h-dvh max-h-dvh w-full flex-col gap-0 overflow-hidden rounded-none bg-background p-0 sm:h-[92dvh] sm:max-h-[92dvh] sm:w-[min(880px,94vw)] sm:rounded-xl sm:bg-popover sm:max-w-[880px]">
        <DialogHeader className="shrink-0 border-b border-border px-5 py-4 [padding-top:max(1rem,env(safe-area-inset-top))]">
          <DialogTitle>Lead Details</DialogTitle>
        </DialogHeader>
        <div className="flex shrink-0 gap-6 border-b border-border px-5" role="tablist" aria-label="Lead sections">
          {(
            [
              { key: 'info', label: 'Lead Information' },
              { key: 'dispose', label: 'Dispose Lead' },
            ] as const
          ).map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              onClick={() => setTab(t.key)}
              className={cn(
                '-mb-px min-h-[44px] border-b-2 border-transparent px-1 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                tab === t.key
                  ? 'border-primary font-semibold text-primary'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {tab === 'info' ? (
            <PlusLeadInfo lead={payload.lead} onCall={() => {}} />
          ) : (
            <PlusDispose
              runId={payload.lead.run_id}
              flowId={payload.lead.flow_id}
              phone={payload.lead.phone}
              contactId={payload.lead.contact_id}
              reservationId={payload.reservation_id}
              onDirty={setDirty}
              onSubmitted={() => onClose(true)}
            />
          )}
        </div>
        {confirming ? (
          <div className="shrink-0 border-t border-border p-4">
            <p className="text-sm text-muted-foreground">Discard unsaved disposition changes?</p>
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setConfirming(false)}>
                Keep editing
              </Button>
              <Button variant="destructive" size="sm" onClick={() => onClose(false)}>
                Discard
              </Button>
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
