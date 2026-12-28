"use client";

import { Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MAX_REMINDER_RECIPIENTS } from "@/lib/followups/types";

/**
 * Editable WhatsApp recipient list shared by the Schedule
 * Follow-up modal and the Personal Reminders dialog. Controlled
 * component: parents own the raw row strings + validation errors
 * (see validateRecipientRows in lib/followups/types). Editing
 * rows here only ever changes the CURRENT reminder's draft —
 * global Settings are written solely by the Settings panel.
 */
export function ReminderRecipientsEditor({
  value,
  onChange,
  disabled = false,
  errors = {},
  idPrefix = "fu-recipient",
  label = "Send reminder to",
}: {
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  errors?: Record<number, string>;
  idPrefix?: string;
  label?: string;
}) {
  const atMax = value.length >= MAX_REMINDER_RECIPIENTS;

  function updateRow(index: number, next: string) {
    onChange(value.map((v, i) => (i === index ? next : v)));
  }

  function removeRow(index: number) {
    onChange(value.filter((_, i) => i !== index));
  }

  function addRow() {
    if (atMax) return;
    onChange([...value, ""]);
  }

  return (
    <div className="grid gap-2">
      <Label>{label}</Label>
      {value.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No recipients yet. Add a WhatsApp number to receive this reminder.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {value.map((entry, i) => (
            <div key={i} className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <Input
                  id={`${idPrefix}-${i}`}
                  type="tel"
                  value={entry}
                  onChange={(e) => updateRow(i, e.target.value)}
                  placeholder="+91XXXXXXXXXX"
                  disabled={disabled}
                  maxLength={32}
                  autoComplete="tel"
                  aria-label={`Reminder recipient ${i + 1}`}
                  aria-invalid={errors[i] ? true : undefined}
                  className={`min-w-0 flex-1 ${errors[i] ? "border-red-500 focus-visible:ring-red-500/30" : ""}`}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => removeRow(i)}
                  disabled={disabled}
                  aria-label={`Remove recipient ${i + 1}`}
                  className="shrink-0 text-muted-foreground hover:text-destructive"
                >
                  <Trash2 className="size-4" aria-hidden />
                </Button>
              </div>
              {errors[i] ? (
                <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                  {errors[i]}
                </p>
              ) : null}
            </div>
          ))}
        </div>
      )}
      {errors[-1] ? (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {errors[-1]}
        </p>
      ) : null}
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={addRow}
          disabled={disabled || atMax}
        >
          <Plus className="size-4" aria-hidden />
          Add another number
        </Button>
      </div>
      {atMax ? (
        <p className="text-xs text-muted-foreground">
          Maximum of {MAX_REMINDER_RECIPIENTS} recipients reached.
        </p>
      ) : null}
    </div>
  );
}
