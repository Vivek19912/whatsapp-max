"use client";

import { useState } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface PayloadDialogDelivery {
  /** First delivery / Status change / Cross-dataset delivery / Replay / Retry */
  deliveryType: string;
  eventName: string;
  leadName: string | null;
  tableName: string | null;
  metaLeadId: string | null;
  /** Original occurrence timestamp (stage-change time), ISO. */
  occurrenceIso: string | null;
  sourceDatasetId: string | null;
  destinationDatasetId: string;
  /** Safe endpoint display (no credentials). */
  endpoint: string;
  /** SHA-256 over the exact wire bytes (for support/diagnostics). */
  payloadHash: string;
}

/**
 * Exact-payload confirmation dialog for Meta CRM deliveries.
 *
 * Shows the COMPLETE backend-generated JSON request body —
 * pretty-printed, scrollable, never truncated — plus the delivery
 * facts (type, event, lead, destination). The Confirm button
 * submits the EXACT displayed bytes via the caller's signed
 * preview token; Cancel writes/sends nothing.
 */
export function MetaPayloadDialog({
  open,
  loading,
  loadError,
  delivery,
  requestBodyJson,
  sending,
  onCancel,
  onConfirm,
  onRetryPreview,
  note,
}: {
  open: boolean;
  loading: boolean;
  loadError: string | null;
  delivery: PayloadDialogDelivery | null;
  /** Pretty-printed EXACT wire JSON (see `formatWireJson`). */
  requestBodyJson: string | null;
  sending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  onRetryPreview?: () => void;
  note?: string | null;
}) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    if (!requestBodyJson) return;
    try {
      await navigator.clipboard.writeText(requestBodyJson);
    } catch {
      // Clipboard API unavailable (permissions/iframe): fall back
      // to a selection-based copy so the payload stays obtainable.
      const area = document.createElement("textarea");
      area.value = requestBodyJson;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
      } catch {
        // Best-effort only.
      }
      document.body.removeChild(area);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        // Closing (X, outside click, Escape) cancels: the sequence
        // guard ignores any late prepare response, so cancel always
        // means zero writes. Blocked only while submitting.
        if (!o && !sending) onCancel();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Send Lead Event to Meta?</DialogTitle>
          <DialogDescription>
            {delivery
              ? delivery.deliveryType === "First delivery"
                ? "This will be the first delivery of this event to the currently selected dataset. Review the exact payload below."
                : delivery.deliveryType === "Status change"
                  ? "Review the exact payload that will be sent for this status change."
                  : delivery.deliveryType === "Retry"
                    ? "Review the exact payload that will be resent."
                    : "This event has not yet been sent to the currently selected dataset. Review the exact payload below."
              : "Review the exact payload that will be sent to Meta."}
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Preparing the exact payload…
          </p>
        ) : loadError || !delivery || !requestBodyJson ? (
          <div className="space-y-3">
            <p className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              {loadError ?? "The exact payload could not be prepared."}
            </p>
            <div className="flex gap-2">
              {onRetryPreview ? (
                <Button type="button" variant="outline" onClick={onRetryPreview}>
                  Retry preview
                </Button>
              ) : null}
              <Button type="button" variant="outline" onClick={onCancel}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <>
            <dl className="grid gap-2 text-sm">
              <div className="flex justify-between gap-4">
                <dt className="shrink-0 text-muted-foreground">Delivery type</dt>
                <dd className="text-right font-medium text-foreground">
                  {delivery.deliveryType}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="shrink-0 text-muted-foreground">Lead</dt>
                <dd className="text-right font-medium text-foreground">
                  {delivery.leadName ?? "Lead"}
                  {delivery.tableName ? ` · ${delivery.tableName}` : ""}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="shrink-0 text-muted-foreground">Meta event name</dt>
                <dd className="break-all text-right font-mono text-foreground">
                  {delivery.eventName}
                </dd>
              </div>
              {delivery.metaLeadId ? (
                <div className="flex justify-between gap-4">
                  <dt className="shrink-0 text-muted-foreground">Meta Lead ID</dt>
                  <dd className="break-all text-right font-mono text-xs text-foreground">
                    {delivery.metaLeadId}
                  </dd>
                </div>
              ) : null}
              {delivery.occurrenceIso ? (
                <div className="flex justify-between gap-4">
                  <dt className="shrink-0 text-muted-foreground">Event time</dt>
                  <dd className="text-right text-xs text-foreground">
                    {delivery.occurrenceIso}
                  </dd>
                </div>
              ) : null}
              {delivery.sourceDatasetId ? (
                <div className="flex justify-between gap-4">
                  <dt className="shrink-0 text-muted-foreground">Source dataset</dt>
                  <dd className="break-all text-right font-mono text-xs text-foreground">
                    {delivery.sourceDatasetId}
                  </dd>
                </div>
              ) : null}
              <div className="flex justify-between gap-4">
                <dt className="shrink-0 text-muted-foreground">Destination dataset</dt>
                <dd className="break-all text-right font-mono text-xs text-foreground">
                  {delivery.destinationDatasetId}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="shrink-0 text-muted-foreground">Endpoint</dt>
                <dd className="break-all text-right font-mono text-xs text-foreground">
                  {delivery.endpoint}
                </dd>
              </div>
            </dl>

            <div className="mt-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-medium text-foreground">
                  Exact JSON payload sent to Meta
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCopy()}
                  disabled={sending}
                >
                  {copied ? (
                    <>
                      <Check className="size-4" /> Copied
                    </>
                  ) : (
                    <>
                      <Copy className="size-4" /> Copy entire JSON
                    </>
                  )}
                </Button>
              </div>
              <pre className="mt-1 max-h-72 overflow-auto rounded-md bg-muted p-2 font-mono text-[11px] break-all whitespace-pre-wrap">
                {requestBodyJson}
              </pre>
              <p className="mt-1 font-mono text-[10px] break-all text-muted-foreground">
                sha256: {delivery.payloadHash}
              </p>
            </div>

            <p className="rounded-lg bg-muted px-3 py-2 text-xs leading-relaxed text-muted-foreground">
              {note ??
                "Confirming submits exactly the payload above to the destination dataset. Nothing is sent until you confirm."}
            </p>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={onCancel}
                disabled={sending}
              >
                Cancel
              </Button>
              <Button
                type="button"
                onClick={onConfirm}
                disabled={sending || !delivery || !requestBodyJson}
              >
                {sending ? (
                  <>
                    <Loader2 className="size-4 animate-spin" /> Sending...
                  </>
                ) : (
                  "Send This Exact Payload to Meta"
                )}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
