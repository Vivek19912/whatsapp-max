'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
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
    <div className="mx-auto w-full max-w-[880px] space-y-4 p-5">
      {/* Outcome */}
      <div className="rounded-lg border border-border p-4 text-center">
        <p className="mb-3 text-sm font-medium">Was call connected?</p>
        <div className="flex flex-col justify-center gap-3 sm:flex-row">
          <Button
            type="button"
            variant="outline"
            aria-pressed={outcome === 'not_connected'}
            className={cn(
              'min-h-[44px] w-full px-6 text-sm font-medium text-white sm:w-auto',
              'border-red-700 bg-red-600 hover:border-red-800 hover:bg-red-700 hover:text-white active:bg-red-800',
              'focus-visible:ring-red-500',
              'dark:border-red-800 dark:bg-red-700 dark:hover:border-red-900 dark:hover:bg-red-800 dark:hover:text-white dark:active:bg-red-900 dark:focus-visible:ring-red-400',
              outcome === 'not_connected' &&
                'border-red-900 bg-red-800 font-semibold ring-2 ring-red-950/40 ring-offset-2 ring-offset-background dark:border-red-950 dark:bg-red-900 dark:ring-white/30'
            )}
            onClick={() => {
              setOutcome('not_connected');
              setAnswers({});
            }}
          >
            Not Connected
          </Button>
          <Button
            type="button"
            variant="outline"
            aria-pressed={outcome === 'connected'}
            className={cn(
              'min-h-[44px] w-full px-6 text-sm font-medium text-white sm:w-auto',
              'border-green-800 bg-green-700 hover:border-green-900 hover:bg-green-800 hover:text-white active:bg-green-900',
              'focus-visible:ring-green-600',
              'dark:border-green-900 dark:bg-green-700 dark:hover:border-green-950 dark:hover:bg-green-800 dark:hover:text-white dark:active:bg-green-900 dark:focus-visible:ring-green-500',
              outcome === 'connected' &&
                'border-green-950 bg-green-900 font-semibold ring-2 ring-green-950/40 ring-offset-2 ring-offset-background dark:border-green-950 dark:bg-green-900 dark:ring-white/30'
            )}
            onClick={() => {
              setOutcome('connected');
              setReason('');
              setOtherReason('');
            }}
          >
            Yes Connected
          </Button>
        </div>
      </div>

      {outcome === 'not_connected' ? (
        <div className="rounded-lg border border-border p-4">
          <p className="mb-2 text-sm font-medium">Please specify the reason. *</p>
          <div className="space-y-2">
            {PLUS_NOT_CONNECTED_REASONS.map((r) => (
              <Fragment key={r}>
                <label className="flex min-h-[44px] cursor-pointer items-start gap-3 rounded-md border border-transparent p-2 hover:bg-muted/50">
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
                    className="mt-1"
                  />
                  <span className="text-sm">{r}</span>
                </label>
                {r === 'Other Reason' && reason === 'Other Reason' ? (
                  <div className="ml-7 space-y-2 pb-1">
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
        <div className="rounded-lg border border-border p-4">
          <h3 className="mb-3 text-sm font-semibold text-primary">Call Disposition Form</h3>
          {fields.length === 0 ? (
            <p className="text-sm text-muted-foreground">No connected-call form configured yet. Ask your admin to publish one under Settings → Plus Workspace. You can still set stage and follow-up below.</p>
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
        <div className="rounded-lg border border-border p-4">
          <div className="grid gap-4">
            <div className="space-y-1.5">
              <Label>Stage *</Label>
              <Select value={stage} onValueChange={(v) => setStage(typeof v === 'string' && v ? v : 'in_progress')}>
                <SelectTrigger><SelectValue /></SelectTrigger>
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
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={followOptional || !!followDate} onChange={(e) => setFollowOptional(e.target.checked)} />
                  Schedule a follow-up
                </label>
              ) : (
                <p className="text-xs text-muted-foreground">A follow-up is required while this lead is In Progress.</p>
              )}
              {(followRequired || followOptional || followDate || followTime) ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label>Follow-up Date {followRequired ? '*' : ''}</Label>
                    <Input type="date" value={followDate} onChange={(e) => setFollowDate(e.target.value)} />
                  </div>
                  <div className="space-y-1.5">
                    <Label>Follow-up Time {followRequired ? '*' : ''}</Label>
                    <Input type="time" value={followTime} onChange={(e) => setFollowTime(e.target.value)} />
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {error ? <p className="text-sm text-destructive">{error}</p> : null}

      <div className="sticky bottom-0 -mx-5 border-t border-border bg-background/95 px-5 py-3 backdrop-blur">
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
