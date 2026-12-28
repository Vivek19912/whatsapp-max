'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Plus, Trash2 } from 'lucide-react';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import {
  formatAgentNumberForDisplay,
  MAX_REMINDER_RECIPIENTS,
  normalizeAgentWhatsappNumber,
  parseRecipientPhones,
} from '@/lib/followups/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';
import { SettingsPanelHead } from './settings-panel-head';
import { ReminderTemplatePanel } from './reminder-template-panel';

/**
 * Reminder WhatsApp Numbers — the logged-in user's own WhatsApp
 * numbers, the delivery targets for personal Reminders. Stored
 * in `profiles.whatsapp_numbers` (JSONB list, migration 215)
 * with `profiles.whatsapp_number` kept as the legacy mirror of
 * the first entry so every existing reader keeps working.
 * Profiles predating the JSONB column load from the legacy
 * single column and save back to both (legacy-only write when
 * the new column is absent).
 *
 * Self-service only: row updates are scoped to the caller's own
 * user_id, so teammates cannot edit each other's numbers.
 */
export function ReminderNumberPanel() {
  const { user } = useAuth();
  const supabase = createClient();

  const [numbers, setNumbers] = useState<string[]>([]);
  const [savedKey, setSavedKey] = useState('');
  const [supported, setSupported] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({});

  // Load the caller's own numbers (separate query so older schemas
  // without the columns leave the panel hidden instead of breaking).
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    supabase
      .from('profiles')
      .select('whatsapp_number, whatsapp_numbers')
      .eq('user_id', user.id)
      .maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error || !data) return;
        const hasLegacy = Object.prototype.hasOwnProperty.call(data, 'whatsapp_number');
        const hasList = Object.prototype.hasOwnProperty.call(data, 'whatsapp_numbers');
        if (!hasLegacy && !hasList) return;
        setSupported(true);
        const rec = data as { whatsapp_number?: unknown; whatsapp_numbers?: unknown };
        const list = parseRecipientPhones(rec.whatsapp_numbers);
        const legacy =
          typeof rec.whatsapp_number === 'string'
            ? normalizeAgentWhatsappNumber(rec.whatsapp_number)
            : null;
        const effective = list && list.length > 0 ? list : legacy ? [legacy] : [];
        setNumbers(effective.map((n) => formatAgentNumberForDisplay(n)));
        setSavedKey(effective.join(','));
      });
    return () => {
      cancelled = true;
    };
    // Deps mirror profile-form: re-run only when the user identity
    // changes, not on every user object churn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  function updateRow(index: number, value: string) {
    setNumbers((prev) => prev.map((n, i) => (i === index ? value : n)));
    setRowErrors((prev) => {
      if (!(index in prev)) return prev;
      const next = { ...prev };
      delete next[index];
      return next;
    });
  }

  function removeRow(index: number) {
    setNumbers((prev) => prev.filter((_, i) => i !== index));
    setRowErrors((prev) => {
      const next: Record<number, string> = {};
      for (const [k, v] of Object.entries(prev)) {
        const i = Number(k);
        if (i < index) next[i] = v;
        else if (i > index) next[i - 1] = v;
      }
      return next;
    });
  }

  function addRow() {
    if (numbers.length >= MAX_REMINDER_RECIPIENTS) return;
    setNumbers((prev) => [...prev, '']);
  }

  async function handleSave() {
    if (!user) return;
    const filled = numbers
      .map((raw, i) => ({ raw: raw.trim(), i }))
      .filter((e) => e.raw !== '');
    const errors: Record<number, string> = {};
    const canonical: string[] = [];
    const seen = new Set<string>();
    for (const { raw, i } of filled) {
      const normalized = normalizeAgentWhatsappNumber(raw);
      if (!normalized) {
        errors[i] = 'Enter a valid WhatsApp number, e.g. +919876543210';
        continue;
      }
      if (seen.has(normalized)) {
        errors[i] = 'Duplicate number — each number can appear only once';
        continue;
      }
      seen.add(normalized);
      canonical.push(normalized);
    }
    // A blank row among filled rows is an error, never silently dropped.
    if (filled.length < numbers.length) {
      numbers.forEach((raw, i) => {
        if (raw.trim() === '' && filled.length > 0) {
          errors[i] = 'Enter a number or remove this row';
        }
      });
    }
    setRowErrors(errors);
    if (Object.keys(errors).length > 0) {
      toast.error('Fix the highlighted number(s) before saving.');
      return;
    }
    setSaving(true);
    try {
      const patch = {
        whatsapp_numbers: canonical,
        whatsapp_number: canonical[0] ?? null,
      };
      let { error } = await supabase
        .from('profiles')
        .update(patch)
        .eq('user_id', user.id);
      if (error && /whatsapp_numbers/.test(error.message)) {
        // Pre-migration schema: legacy single-column write only.
        ({ error } = await supabase
          .from('profiles')
          .update({ whatsapp_number: canonical[0] ?? null })
          .eq('user_id', user.id));
      }
      if (error) throw new Error(`Save failed: ${error.message}`);
      setNumbers(canonical.map((n) => formatAgentNumberForDisplay(n)));
      setSavedKey(canonical.join(','));
      setRowErrors({});
      toast.success(
        canonical.length === 0
          ? 'Reminder numbers cleared'
          : canonical.length === 1
            ? 'Reminder number saved'
            : `${canonical.length} reminder numbers saved`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save the numbers');
    } finally {
      setSaving(false);
    }
  }

  if (!supported) return null;

  const currentKey = numbers
    .map((n) => normalizeAgentWhatsappNumber(n) ?? n.trim())
    .filter(Boolean)
    .join(',');
  const isDirty = currentKey !== savedKey || numbers.some((n) => n.trim() === '' && savedKey !== '');

  return (
    <Card className="max-w-md">
      <CardContent className="space-y-4 pt-6">
        {numbers.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No reminder numbers saved yet. Add a number to receive your scheduled
            follow-up reminders on WhatsApp.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {numbers.map((value, i) => (
              <div key={i} className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <Input
                    id={`reminder-whatsapp-number-${i}`}
                    type="tel"
                    value={value}
                    onChange={(e) => updateRow(i, e.target.value)}
                    placeholder="+91XXXXXXXXXX"
                    disabled={saving}
                    autoComplete="tel"
                    aria-label={`Reminder WhatsApp Number ${i + 1}`}
                    aria-invalid={rowErrors[i] ? true : undefined}
                    className="bg-muted border-border text-foreground placeholder:text-muted-foreground w-full max-w-sm flex-1"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => removeRow(i)}
                    disabled={saving}
                    aria-label={`Remove reminder number ${i + 1}`}
                    className="shrink-0 text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="size-4" aria-hidden />
                  </Button>
                </div>
                {rowErrors[i] ? (
                  <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                    {rowErrors[i]}
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={addRow}
            disabled={saving || numbers.length >= MAX_REMINDER_RECIPIENTS}
          >
            <Plus className="size-4" aria-hidden />
            Add another number
          </Button>
          <Button
            type="button"
            onClick={handleSave}
            disabled={saving || !isDirty}
            className="bg-primary hover:bg-primary/90 text-primary-foreground"
          >
            {saving ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                Saving…
              </>
            ) : (
              'Save numbers'
            )}
          </Button>
        </div>
        {numbers.length >= MAX_REMINDER_RECIPIENTS ? (
          <p className="text-xs text-muted-foreground">
            Maximum of {MAX_REMINDER_RECIPIENTS} numbers reached.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

/**
 * Dedicated Settings section page: heading + the numbers card +
 * the fallback-template card.
 * Registered as the `reminder-number` section (WORKSPACE group),
 * separate from the WhatsApp Business Connection page.
 */
export function ReminderNumberSettings() {
  return (
    <section className="animate-in fade-in-50 space-y-6 duration-200">
      <SettingsPanelHead
        title="Reminder WhatsApp Numbers"
        description="Add the WhatsApp numbers that should receive your scheduled follow-up reminders."
      />
      <ReminderNumberPanel />
      <ReminderTemplatePanel />
    </section>
  );
}
