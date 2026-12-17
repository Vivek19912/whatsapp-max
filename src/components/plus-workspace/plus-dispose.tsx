'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Info, Loader2, Phone, PhoneOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { PLUS_NOT_CONNECTED_REASONS } from '@/lib/plus-workspace/constants';

interface FieldDef {
  field_key: string;
  label: string;
  field_type: string;
  required: boolean;
  placeholder?: string | null;
  description?: string | null;
  options?: string[] | null;
  visibility?: { field?: string; equals?: string } | null;
}

/** Human-readable stage labels for display; stored values stay raw. */
const STAGE_LABELS: Record<string, string> = {
  in_progress: 'In Progress',
  converted: 'Converted',
  lost: 'Lost',
};

export function PlusDispose({
  runId,
  flowId,
  phone,
  contactId,
  reservationId,
  onDirty,
  onSubmitted,
}: {
  runId: string;
  flowId: string;
  phone: string | null;
  contactId: string | null;
  reservationId: string;
  onDirty: (d: boolean) => void;
  onSubmitted: () => void;
}) {
  const [outcome, setOutcome] = useState<'not_connected' | 'connected' | null>(null);
  const [reason, setReason] = useState<string>('');
  const [otherReason, setOtherReason] = useState('');
  const [fields, setFields] = useState<FieldDef[]>([]);
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const [stage, setStage] = useState('in_progress');
  const [followDate, setFollowDate] = useState('');
  const [followTime, setFollowTime] = useState('');
  const [followOptional, setFollowOptional] = useState(false);
  const [rules, setRules] = useState({ in_progress_required: true, converted_required: false, lost_required: false });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/plus-workspace/leads/${runId}`, { cache: 'no-store' })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as {
          form?: { fields?: FieldDef[] };
        } | null;
        if (!cancelled && json?.form?.fields) setFields(json.form.fields as FieldDef[]);
      })
      .catch(() => {});
    fetch('/api/plus-workspace/settings', { cache: 'no-store' })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as {
          settings?: { followup_rules?: { in_progress_required?: boolean; converted_required?: boolean; lost_required?: boolean } };
        } | null;
        if (!cancelled && json?.settings?.followup_rules) {
          setRules({
            in_progress_required: json.settings.followup_rules.in_progress_required !== false,
            converted_required: json.settings.followup_rules.converted_required === true,
            lost_required: json.settings.followup_rules.lost_required === true,
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [runId]);

  const dirty = useMemo(
    () => outcome !== null || reason !== '' || otherReason !== '' || Object.keys(answers).length > 0 || followDate !== '' || followTime !== '',
    [outcome, reason, otherReason, answers, followDate, followTime]
  );
  useEffect(() => {
    onDirty(dirty);
  }, [dirty, onDirty]);

  const followRequired =
    (stage === 'in_progress' && rules.in_progress_required) ||
    (stage === 'converted' && rules.converted_required) ||
    (stage === 'lost' && rules.lost_required);

  function visible(f: FieldDef): boolean {
    if (!f.visibility?.field) return true;
    const dep = answers[f.visibility.field];
    return String(dep ?? '') === String(f.visibility.equals ?? '');
  }

  function followupIso(): string | null {
    if (!followRequired && !followDate && !followTime) return null;
    if (!followDate || !followTime) return null;
    const ms = Date.parse(`${followDate}T${followTime}`);
    if (Number.isNaN(ms)) return null;
    return new Date(ms).toISOString();
  }

  async function submit() {
    if (submitting) return;
    setError(null);
    if (!outcome) {
      setError('Select whether the call was connected.');
      return;
    }
    if (outcome === 'not_connected' && !reason) {
      setError('Select a reason for Not Connected.');
      return;
    }
    if (outcome === 'not_connected' && reason === 'Other Reason' && otherReason.trim() === '') {
      setError('Enter the reason why the call was not connected.');
      return;
    }
    if (followRequired && (!followDate || !followTime)) {
      setError('A follow-up is required while this lead is In Progress.');
      return;
    }
    setSubmitting(true);
    try {
      const idem = `plus:${runId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
      const res = await fetch('/api/plus-workspace/dispositions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          flow_run_id: runId,
          reservation_id: reservationId,
          outcome,
          reason: outcome === 'not_connected' ? reason : undefined,
          other_reason: outcome === 'not_connected' ? otherReason : undefined,
          stage,
          followup_at: followupIso(),
          answers,
          idempotency_key: idem,
        }),
      });
      const json = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(json?.error || 'Could not submit disposition.');
      toast.success('Disposition saved. Opening next lead…');
      onSubmitted();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not submit.');
    } finally {
      setSubmitting(false);
    }
  }
  void flowId;
  void phone;
  void contactId;

  return (
    <div className="flex min-h-full w-full flex-col gap-5 p-4 sm:p-5">
      {/* Outcome — selectable cards with subtle accents (values unchanged). */}
      <div className="space-y-3">
        <p className="text-sm font-medium">Was call connected?</p>
        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            aria-pressed={outcome === 'not_connected'}
            className={cn(
              'flex min-h-[72px] w-full flex-col items-center justify-center gap-1.5 rounded-xl border p-3 text-center transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
              outcome === 'not_connected'
                ? 'border-red-500/70 bg-red-500/15 ring-1 ring-red-500/50'
                : 'border-border bg-muted/30 hover:border-red-500/40 hover:bg-red-500/5',
            )}
            onClick={() => {
              setOutcome('not_connected');
              setAnswers({});
            }}
          >
            <span className="flex size-8 items-center justify-center rounded-full bg-red-500/15 text-red-600 dark:text-red-400">
              <PhoneOff className="size-4" />
            </span>
            <span className="text-sm font-medium">Not Connected</span>
          </button>
          <button
            type="button"
            aria-pressed={outcome === 'connected'}
            className={cn(
              'flex min-h-[72px] w-full flex-col items-center justify-center gap-1.5 rounded-xl border p-3 text-center transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
              outcome === 'connected'
                ? 'border-emerald-500/70 bg-emerald-500/15 ring-1 ring-emerald-500/50'
                : 'border-border bg-muted/30 hover:border-emerald-500/40 hover:bg-emerald-500/5',
            )}
            onClick={() => {
              setOutcome('connected');
              setReason('');
              setOtherReason('');
            }}
          >
            <span className="flex size-8 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
              <Phone className="size-4" />
            </span>
            <span className="text-sm font-medium">Yes Connected</span>
          </button>
        </div>
      </div>

      {outcome === 'not_connected' ? (
        <div className="space-y-3">
          <p className="text-sm font-medium">Please specify the reason. *</p>
          <div className="grid gap-2 sm:grid-cols-2">
            {PLUS_NOT_CONNECTED_REASONS.map((r) => (
              <Fragment key={r}>
                <label
                  className={cn(
                    'flex min-h-[40px] cursor-pointer items-center gap-2.5 rounded-lg border p-2.5 transition-colors has-focus-visible:ring-2 has-focus-visible:ring-ring',
                    reason === r
                      ? 'border-primary bg-primary-soft ring-1 ring-primary'
                      : 'border-border bg-background hover:bg-muted/50',
                  )}
                >
                  <input
                    type="radio"
                    name="plus-reason"
                    checked={reason === r}
                    onChange={() => {
                      setReason(r);
                      // Clear a previously entered Other Reason so a hidden
                      // value is never submitted for an unrelated reason.
                      if (r !== 'Other Reason') setOtherReason('');
                    }}
                    className="size-4 shrink-0 accent-primary"
                  />
                  <span className="text-[13px] break-words">{r}</span>
                </label>
                {r === 'Other Reason' && reason === 'Other Reason' ? (
                  <div className="space-y-2 sm:col-span-2">
                    <Label>Please specify the reason. *</Label>
                    <Textarea
                      placeholder="Enter the reason why the call was not connected."
                      value={otherReason}
                      onChange={(e) => setOtherReason(e.target.value)}
                    />
                  </div>
                ) : null}
              </Fragment>
            ))}
          </div>
        </div>
      ) : null}

      {outcome === 'connected' ? (
        <div className="space-y-3">
          <h3 className="text-sm font-semibold">Disposition Questions</h3>
          {fields.length === 0 ? (
            <p className="flex items-start gap-2 text-[13px] text-muted-foreground">
              <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>No connected-call form configured yet. Ask your admin to publish one under Settings → Workspace Plus. You can still set stage and follow-up below.</span>
            </p>
          ) : (
            <div className="space-y-4">
              {fields.filter(visible).map((f) => (
                <div key={f.field_key} className="space-y-1.5">
                  <Label>
                    {f.label} {f.required ? '*' : ''}
                  </Label>
                  {f.description ? <p className="text-xs text-muted-foreground">{f.description}</p> : null}
                  {f.field_type === 'short_text' || f.field_type === 'number' || f.field_type === 'currency' ? (
                    <Input
                      placeholder={f.placeholder ?? ''}
                      value={String(answers[f.field_key] ?? '')}
                      onChange={(e) => setAnswers((a) => ({ ...a, [f.field_key]: e.target.value }))}
                    />
                  ) : null}
                  {f.field_type === 'long_text' ? (
                    <Textarea
                      placeholder={f.placeholder ?? ''}
                      value={String(answers[f.field_key] ?? '')}
                      onChange={(e) => setAnswers((a) => ({ ...a, [f.field_key]: e.target.value }))}
                    />
                  ) : null}
                  {f.field_type === 'dropdown' ? (
                    <Select value={String(answers[f.field_key] ?? '')} onValueChange={(v) => setAnswers((a) => ({ ...a, [f.field_key]: v }))}>
                      <SelectTrigger><SelectValue placeholder={`Select ${f.label}`} /></SelectTrigger>
                      <SelectContent>
                        {(f.options ?? []).map((o) => (
                          <SelectItem key={o} value={o}>{o}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : null}
                  {f.field_type === 'radio' || f.field_type === 'yes_no' ? (
                    <div className="space-y-2">
                      {(f.field_type === 'yes_no' ? ['Yes', 'No'] : (f.options ?? [])).map((o) => (
                        <label key={o} className="flex min-h-[44px] cursor-pointer items-center gap-3 rounded-md p-2 hover:bg-muted/50">
                          <input
                            type="radio"
                            name={f.field_key}
                            checked={String(answers[f.field_key] ?? '') === o}
                            onChange={() => setAnswers((a) => ({ ...a, [f.field_key]: o }))}
                          />
                          <span className="text-sm">{o}</span>
                        </label>
                      ))}
                    </div>
                  ) : null}
                  {f.field_type === 'checkbox' ? (
                    <div className="space-y-2">
                      {(f.options ?? []).map((o) => {
                        const arr = Array.isArray(answers[f.field_key]) ? (answers[f.field_key] as string[]) : [];
                        return (
                          <label key={o} className="flex min-h-[44px] cursor-pointer items-center gap-3 rounded-md p-2 hover:bg-muted/50">
                            <input
                              type="checkbox"
                              checked={arr.includes(o)}
                              onChange={() => {
                                setAnswers((a) => {
                                  const cur = Array.isArray(a[f.field_key]) ? [...(a[f.field_key] as string[])] : [];
                                  const i = cur.indexOf(o);
                                  if (i >= 0) cur.splice(i, 1);
                                  else cur.push(o);
                                  return { ...a, [f.field_key]: cur };
                                });
                              }}
                            />
                            <span className="text-sm">{o}</span>
                          </label>
                        );
                      })}
                    </div>
                  ) : null}
                  {f.field_type === 'date' ? (
                    <Input type="date" value={String(answers[f.field_key] ?? '')} onChange={(e) => setAnswers((a) => ({ ...a, [f.field_key]: e.target.value }))} />
                  ) : null}
                  {f.field_type === 'datetime' ? (
                    <Input type="datetime-local" value={String(answers[f.field_key] ?? '')} onChange={(e) => setAnswers((a) => ({ ...a, [f.field_key]: e.target.value }))} />
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {outcome ? (
        <div className="space-y-5 border-t border-border pt-4">
          <div className="space-y-1.5">
            <Label>Lead Stage *</Label>
            <Select value={stage} onValueChange={(v) => setStage(typeof v === 'string' && v ? v : 'in_progress')}>
              <SelectTrigger className="w-full sm:w-[220px]">
                <SelectValue>{STAGE_LABELS[stage] ?? stage}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="in_progress">In Progress</SelectItem>
                <SelectItem value="converted">Converted</SelectItem>
                <SelectItem value="lost">Lost</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <p className="text-sm font-medium">Next Follow-up {followRequired ? '' : '(Optional)'}</p>
            {!followRequired ? (
              <label className="flex min-h-[36px] items-center gap-2 text-sm">
                <input type="checkbox" checked={followOptional || !!followDate} onChange={(e) => setFollowOptional(e.target.checked)} className="size-4 accent-primary" />
                Schedule a follow-up
              </label>
            ) : (
              <p className="text-xs text-muted-foreground">A follow-up is required while this lead is In Progress.</p>
            )}
            {(followRequired || followOptional || followDate || followTime) ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>Follow-up Date {followRequired ? '*' : ''}</Label>
                  <Input type="date" className="w-full min-w-0" value={followDate} onChange={(e) => setFollowDate(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label>Follow-up Time {followRequired ? '*' : ''}</Label>
                  <Input type="time" className="w-full min-w-0" value={followTime} onChange={(e) => setFollowTime(e.target.value)} />
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}

      <div className="sticky bottom-0 mt-auto -mx-4 border-t border-border bg-background/95 px-4 py-3 backdrop-blur [padding-bottom:calc(0.75rem+env(safe-area-inset-bottom))] sm:-mx-5 sm:px-5">
        <Button className="min-h-[44px] w-full" disabled={!outcome || submitting} onClick={submit}>
          {submitting ? (
            <>
              <Loader2 className="size-4 animate-spin" /> Submitting…
            </>
          ) : (
            'Submit'
          )}
        </Button>
      </div>
    </div>
  );
}
