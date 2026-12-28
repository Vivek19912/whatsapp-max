"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Check, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  FollowupDateField,
  FollowupTimeField,
} from "@/components/workspace/followup-datetime-pickers";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  FOLLOWUP_MESSAGE_MAX,
  formatAgentNumberForDisplay,
  normalizeAgentWhatsappNumber,
  parseRecipientPhones,
  validateRecipientRows,
} from "@/lib/followups/types";
import { ReminderRecipientsEditor } from "@/components/followups/reminder-recipients-editor";
import {
  META_LEAD_PHONE_CODE,
  META_LEAD_PHONE_ERROR,
} from "@/lib/followups/meta-lead-phone-guard";
import {
  buildWorkspaceFollowupMessage,
  combineFollowupDateTime,
  DEFAULT_FOLLOWUP_TIME,
  defaultFollowupDate,
  mergeLinkedFollowupMessage,
  splitFollowupDateTime,
  validateFollowupDateTime,
} from "@/lib/followups/workspace-link";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { useIsMobile } from "@/hooks/use-is-mobile";

/**
 * Schedule Follow-up — the single modal for a lead's
 * "Next Follow-up Date & Time" cell on Meta Lead Ads Tables.
 *
 * Clicking the cell opens this modal directly (no inline picker,
 * no second dialog): the agent picks a date and a time, edits the
 * prefilled "<name>, <phone>" reminder message if needed, and Save
 * Follow-up persists BOTH the cell value and the linked WhatsApp
 * reminder with the exact same timestamp. The reminder goes to the
 * agent's WhatsApp number — never to the lead.
 *
 * Timezone handling is the whole point of this modal: the picked
 * wall-clock values are combined into an explicit viewer-local
 * instant client-side (see combineFollowupDateTime), so what the
 * agent picked is exactly what gets stored and delivered —
 * regardless of the server's timezone. Editing an existing
 * follow-up prefills its date, time, and exact saved message;
 * clearing removes the cell value and cancels the linked reminder.
 */

export interface ScheduleFollowupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  flowId: string;
  runId: string;
  /** Lead display values for confirmation + the default message. */
  leadName: string | null;
  leadPhone: string | null;
  /** Current cell value (ISO instant) or null when unset. */
  initialValue: string | null;
  /** The follow-up datetime field id for the cell write. */
  fieldId: string;
  /** Refresh the table after a successful save or clear. */
  onSaved: () => void;
}

export function ScheduleFollowupDialog({
  open,
  onOpenChange,
  flowId,
  runId,
  leadName,
  leadPhone,
  initialValue,
  fieldId,
  onSaved,
}: ScheduleFollowupDialogProps) {
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  // Which custom picker popover is open (date XOR time): the two
  // never open simultaneously, so neither can cover the message
  // field or footer, and closing one never strands the other.
  const [pickerOpen, setPickerOpen] = useState<"date" | "time" | null>(null);
  // Prefilled with the "<name>, <phone>" default for a new
  // follow-up; an existing linked reminder's exact saved message
  // overwrites it on load (see below). Always editable.
  const defaultMessage = useMemo(
    () => buildWorkspaceFollowupMessage({ name: leadName, phone: leadPhone }),
    [leadName, leadPhone],
  );
  const [message, setMessage] = useState(defaultMessage);
  // Per-reminder recipients ("Send reminder to"). Prefilled from the
  // linked reminder's saved list, else the agent's current Settings
  // numbers (all selected). The dirty ref keeps async prefills from
  // clobbering typing — and from leaking one lead's/user's numbers
  // into the next dialog session (reset on every open). Edits here
  // apply to THIS reminder only, never to global Settings.
  const [recipients, setRecipients] = useState<string[]>([]);
  const [recipientRowErrors, setRecipientRowErrors] = useState<Record<number, string>>({});
  // Tracks whether the agent typed into the recipient field since
  // the dialog opened, so async prefills never clobber typing — and
  // never leak one lead's/user's number into the next session
  // (reset on every open).
  const recipientDirtyRef = useRef(false);
  // Tracks whether the dialog is editing the caller's own linked
  // reminder (GET returned one) or creating a new one. A previous
  // owner's open reminder is intentionally invisible to a salesperson
  // (the per-creator API returns null), so the dialog opens in create
  // mode — saving never touches that reminder and never triggers the
  // old creator-only red warning.
  const [linkedReminderId, setLinkedReminderId] = useState<string | null>(
    null,
  );
  // True only when the visible value was defaulted from Settings
  // (drives the helper copy below).
  const [recipientFromSettings, setRecipientFromSettings] = useState(false);
  const { user } = useAuth();
  // Mobile keyboards must never open on their own: Base UI dialogs
  // auto-focus the first field when opened by mouse/keyboard, so on
  // phones initial focus is disabled entirely (focus trap, Escape,
  // and return-focus still work — only the automatic jump is off).
  // Desktop keeps the default accessible focus behaviour.
  const isMobile = useIsMobile();
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Field-level recipient rejection (Meta-lead number): shown beside
  // the Send reminder to input with the input highlighted, instead
  // of the generic alert. The entered number is preserved.
  const [recipientError, setRecipientError] = useState<string | null>(null);

  // (Re)initialize when the modal opens for a (possibly different)
  // lead: prefill from the current cell value, then layer the
  // linked reminder's saved values on top without clobbering typing.
  // Message: an untouched default is replaced by the saved message.
  // Recipient: the linked row's saved destination wins; otherwise the
  // agent's current Settings number. Anything the agent typed —
  // including a deliberately cleared field — is preserved verbatim.
  useEffect(() => {
    if (!open) return;
    const parts = splitFollowupDateTime(initialValue);
    // Brand-new attempts default to tomorrow at 1:30 PM; an
    // existing saved value (edit/reschedule) always wins and is
    // never overwritten by the defaults.
    setDate(parts?.date ?? defaultFollowupDate());
    setTime(parts?.time ?? DEFAULT_FOLLOWUP_TIME);
    setMessage(defaultMessage);
    setRecipients([]);
    setRecipientRowErrors({});
    recipientDirtyRef.current = false;
    setRecipientFromSettings(false);
    setLinkedReminderId(null);
    setSaving(false);
    setClearing(false);
    setError(null);
    setRecipientError(null);
    let cancelled = false;
    const supabase = createClient();
    const fetchProfileNumber = (async (): Promise<string[]> => {
      if (!user?.id) return [];
      const { data, error } = await supabase
        .from("profiles")
        .select("whatsapp_number, whatsapp_numbers")
        .eq("user_id", user.id)
        .maybeSingle();
      if (error || !data) return [];
      const rec = data as { whatsapp_number?: unknown; whatsapp_numbers?: unknown };
      const list = parseRecipientPhones(rec.whatsapp_numbers);
      if (list && list.length > 0) return list;
      const single = normalizeAgentWhatsappNumber(rec.whatsapp_number);
      return single ? [single] : [];
    })();
    const fetchLinked = (async (): Promise<{
      id?: unknown;
      message_text?: unknown;
      recipient_phone?: unknown;
      recipient_phones?: unknown;
    } | null> => {
      try {
        const res = await fetch(
          `/api/flows/${flowId}/followup-reminder?flow_run_id=${encodeURIComponent(runId)}`,
          { cache: "no-store" },
        );
        if (!res.ok) return null;
        const json = (await res.json().catch(() => null)) as {
          reminder?: {
            id?: unknown;
            message_text?: unknown;
            recipient_phone?: unknown;
          } | null;
        } | null;
        return json?.reminder ?? null;
      } catch {
        return null;
      }
    })();
    void Promise.all([fetchProfileNumber, fetchLinked]).then(([profileNumbers, linked]) => {
      if (cancelled) return;
      setLinkedReminderId(
        typeof linked?.id === "string" && linked.id !== "" ? linked.id : null,
      );
      const linkedMessage =
        typeof linked?.message_text === "string" && linked.message_text !== ""
          ? linked.message_text
          : null;
      if (linkedMessage !== null) {
        // Only prefill if the agent hasn't started typing: a field
        // that still holds the untouched default takes the saved
        // message; anything typed (or cleared) is left alone.
        setMessage((current) =>
          mergeLinkedFollowupMessage(current, defaultMessage, linkedMessage),
        );
      }
      if (recipientDirtyRef.current) return;
      const linkedList =
        parseRecipientPhones(linked?.recipient_phones) ??
        (typeof linked?.recipient_phone === "string" && linked.recipient_phone.trim() !== ""
          ? [linked.recipient_phone.trim()]
          : null);
      if (linkedList && linkedList.length > 0) {
        setRecipients(linkedList.map((n) => formatAgentNumberForDisplay(n)));
      } else if (profileNumbers.length > 0) {
        setRecipients(profileNumbers.map((n) => formatAgentNumberForDisplay(n)));
        setRecipientFromSettings(true);
      } else {
        setRecipients([]);
      }
    });
    return () => {
      cancelled = true;
    };
    // Re-run when a different lead's modal opens or the signed-in user changes.
  }, [open, runId, flowId, initialValue, defaultMessage, user?.id]);

  const trimmedMessage = message.trim();
  const canSubmit =
    !saving && !clearing && trimmedMessage.length <= FOLLOWUP_MESSAGE_MAX;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    const validationError = validateFollowupDateTime(date, time);
    if (validationError !== null) {
      setError(validationError);
      return;
    }
    // Validate every per-reminder recipient with the same rules as
    // Settings → Reminder WhatsApp Numbers. Row errors are shown
    // beside their inputs so no other field values are lost.
    const { phones: normalizedRecipients, errors: rowErrors } =
      validateRecipientRows(recipients);
    setRecipientRowErrors(rowErrors);
    if (normalizedRecipients.length === 0 || Object.keys(rowErrors).length > 0) {
      if (normalizedRecipients.length === 0 && Object.keys(rowErrors).length === 0) {
        setError("Add at least one WhatsApp number to receive this reminder.");
      }
      return;
    }
    const normalizedRecipient = normalizedRecipients[0];
    // Combine in the viewer's timezone into one unambiguous UTC
    // instant used for ALL writes below.
    const iso = combineFollowupDateTime(date, time);
    if (iso === null) {
      setError("Enter a valid date and time.");
      return;
    }
    setSaving(true);
    setError(null);
    setRecipientError(null);
    try {
      // Read-only pre-validation BEFORE any write: a recipient that
      // belongs to a Meta lead is rejected here, so the follow-up
      // cell is never partially updated.
      const preRes = await fetch(`/api/flows/${flowId}/followup-reminder`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          flow_run_id: runId,
          scheduled_for: iso,
          message: trimmedMessage === "" ? null : message,
          recipient_phone: normalizedRecipient,
          recipient_phones: normalizedRecipients,
          lead_name: leadName,
          lead_phone: leadPhone,
          validate_only: true,
        }),
      });
      const preJson = (await preRes.json().catch(() => null)) as {
        error?: string;
        code?: string;
      } | null;
      if (!preRes.ok) {
        if (preJson?.code === META_LEAD_PHONE_CODE) {
          setRecipientError(preJson?.error ?? META_LEAD_PHONE_ERROR);
          return;
        }
        throw new Error(
          preJson?.error ??
            (preRes.status === 403
              ? "You can only schedule follow-ups for leads assigned to you."
              : "Could not save the reminder."),
        );
      }
      const cellRes = await fetch(`/api/flows/${flowId}/workspace-values`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          field_id: fieldId,
          flow_run_id: runId,
          value: iso,
        }),
      });
      const cellJson = (await cellRes.json().catch(() => null)) as {
        error?: string;
      } | null;
      if (!cellRes.ok) {
        throw new Error(
          cellRes.status === 404
            ? "This lead is not assigned to you, so you can't schedule a follow-up."
            : cellJson?.error ?? "Could not save the follow-up date.",
        );
      }
      const res = await fetch(`/api/flows/${flowId}/followup-reminder`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          flow_run_id: runId,
          scheduled_for: iso,
          message: trimmedMessage === "" ? null : message,
          recipient_phone: normalizedRecipient,
          recipient_phones: normalizedRecipients,
          lead_name: leadName,
          lead_phone: leadPhone,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        error?: string;
        code?: string;
      } | null;
      if (!res.ok) {
        if (json?.code === META_LEAD_PHONE_CODE) {
          // The reminder was rejected: roll the cell back to its
          // pre-save value so no partial follow-up date remains.
          try {
            await fetch(`/api/flows/${flowId}/workspace-values`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                field_id: fieldId,
                flow_run_id: runId,
                value: initialValue,
              }),
            });
          } catch {
            // Best-effort rollback; the rejection below is authoritative.
          }
          setRecipientError(json?.error ?? META_LEAD_PHONE_ERROR);
          return;
        }
        throw new Error(
          json?.error ??
            (res.status === 403
              ? "You can only schedule follow-ups for leads assigned to you."
              : "Could not save the reminder."),
        );
      }
      toast.success("Follow-up saved.");
      onOpenChange(false);
      onSaved();
    } catch (err) {
      // No success toast: the follow-up is only saved when the
      // backend confirms persistence. Input is preserved for retry.
      setError(err instanceof Error ? err.message : "Could not save. Try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleClear() {
    if (saving || clearing) return;
    setClearing(true);
    setError(null);
    try {
      const cellRes = await fetch(`/api/flows/${flowId}/workspace-values`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          field_id: fieldId,
          flow_run_id: runId,
          value: null,
        }),
      });
      const cellJson = (await cellRes.json().catch(() => null)) as {
        error?: string;
      } | null;
      if (!cellRes.ok) {
        throw new Error(cellJson?.error ?? "Could not clear the follow-up.");
      }
      const res = await fetch(`/api/flows/${flowId}/followup-reminder`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flow_run_id: runId }),
      });
      const json = (await res.json().catch(() => null)) as {
        error?: string;
        cancelled?: boolean;
      } | null;
      if (!res.ok) throw new Error(json?.error ?? "Could not cancel the reminder.");
      if (json?.cancelled) toast.success("Scheduled reminder cancelled.");
      else toast.success("Follow-up cleared.");
      onOpenChange(false);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not clear. Try again.");
    } finally {
      setClearing(false);
    }
  }

  const busy = saving || clearing;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-lg"
        initialFocus={isMobile ? false : undefined}
      >
        <DialogHeader>
          <DialogTitle>Schedule Follow-up</DialogTitle>
        </DialogHeader>
        <form
          onSubmit={handleSubmit}
          className="grid gap-4"
          data-reminder-mode={linkedReminderId ? "edit" : "create"}
        >
          <dl className="space-y-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">Lead</dt>
              <dd className="text-foreground font-medium">
                {leadName?.trim() ? leadName : "—"}
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">Phone</dt>
              <dd className="text-foreground font-medium">
                {leadPhone?.trim() ? leadPhone : "—"}
              </dd>
            </div>
          </dl>

          <div className="grid gap-2">
            <ReminderRecipientsEditor
              value={recipients}
              onChange={(next) => {
                setRecipients(next);
                recipientDirtyRef.current = true;
                setRecipientFromSettings(false);
                setRecipientError(null);
                setRecipientRowErrors({});
              }}
              disabled={busy}
              errors={recipientRowErrors}
              idPrefix="fu-recipient"
            />
            {recipientError ? (
              <p
                id="fu-recipient-error"
                role="alert"
                className="text-xs text-red-600 dark:text-red-400"
              >
                {recipientError}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                {recipientFromSettings
                  ? "Defaulted from Settings. Changes apply to this reminder only."
                  : "Every number listed receives this reminder individually."}
              </p>
            )}
          </div>

          {/* Matched date/time pair: custom popover pickers with
              identical contracts to the native inputs they replace
              (`YYYY-MM-DD` + 24-hour `HH:MM`), stacked on narrow
              screens, side by side otherwise. Portaled popovers
              with collision handling stay off the message field
              and footer without expanding the modal. */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="grid min-w-0 gap-2">
              <Label htmlFor="fu-date">Follow-up date</Label>
              <FollowupDateField
                value={date}
                onChange={setDate}
                open={pickerOpen === "date"}
                onOpenChange={(open) => setPickerOpen(open ? "date" : null)}
              />
            </div>
            <div className="grid min-w-0 gap-2">
              <Label htmlFor="fu-time">Follow-up time</Label>
              <FollowupTimeField
                value={time}
                onChange={setTime}
                open={pickerOpen === "time"}
                onOpenChange={(open) => setPickerOpen(open ? "time" : null)}
              />
            </div>
          </div>

          <div className="grid gap-2">
            <div className="flex items-baseline justify-between">
              <Label htmlFor="fu-reminder-message">Reminder Message</Label>
              <span className="text-xs text-muted-foreground">
                {trimmedMessage.length}/{FOLLOWUP_MESSAGE_MAX}
              </span>
            </div>
            <Textarea
              id="fu-reminder-message"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={4}
              placeholder="Reminder message"
            />
          </div>

          {error !== null && (
            <p
              role="alert"
              className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300"
            >
              {error}
            </p>
          )}

          <DialogFooter className="gap-2">
            {initialValue !== null && (
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={() => void handleClear()}
                className="mr-auto text-destructive hover:text-destructive"
              >
                {clearing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4" />
                )}
                Clear
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {saving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Saving…
                </>
              ) : (
                <>
                  <Check className="h-4 w-4" />
                  Save Follow-up
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
