'use client';

import { useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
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
      <DialogContent className="flex max-h-[90vh] w-[min(960px,92vw)] flex-col p-0 sm:max-w-[960px]" aria-describedby={undefined}>
        <DialogHeader className="shrink-0 border-b border-border px-5 py-4">
          <DialogTitle>Lead Details</DialogTitle>
        </DialogHeader>
        <div className="flex shrink-0 gap-1 border-b border-border px-5 pt-3">
          <Button variant={tab === 'info' ? 'default' : 'ghost'} size="sm" onClick={() => setTab('info')}>
            Lead Information
          </Button>
          <Button variant={tab === 'dispose' ? 'default' : 'ghost'} size="sm" onClick={() => setTab('dispose')}>
            Dispose Lead
          </Button>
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
