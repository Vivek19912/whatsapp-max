// Workspace Schedule Follow-up dialog — simplified default message.
//
// The Base UI dialog portal renders nothing in static markup, so the
// dialog's rendered DOM cannot be asserted in this environment.
// These tests lock the contract instead:
//   1. the prefilled "<name>, <phone>" default + merge rules (unit),
//   2. the dialog source structure (prefilled editable textarea,
//      no separate grey preview box, no old copy).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  buildWorkspaceFollowupMessage,
  mergeLinkedFollowupMessage,
} from "@/lib/followups/workspace-link";

const SRC = readFileSync(
  `${process.cwd()}/src/components/workspace/schedule-followup-dialog.tsx`,
  "utf8",
);

describe("new follow-up default message", () => {
  it("prefills the textarea with only '<Name>, <Phone>'", () => {
    expect(
      buildWorkspaceFollowupMessage({ name: "Arman Bhangu", phone: "9789454" }),
    ).toBe("Arman Bhangu, 9789454");
  });

  it("handles missing values without undefined, null, or stray commas", () => {
    expect(buildWorkspaceFollowupMessage({ name: "Mohan", phone: null })).toBe("Mohan");
    expect(buildWorkspaceFollowupMessage({ name: null, phone: "9876543210" })).toBe(
      "9876543210",
    );
    expect(buildWorkspaceFollowupMessage({ name: "  ", phone: "  " })).toBe("");
  });
});

describe("existing-reminder protection", () => {
  const def = "Arman Bhangu, 9789454";
  const saved = "Call Arman about the Dubai package.";

  it("editing an existing reminder loads its exact saved message", () => {
    expect(mergeLinkedFollowupMessage(def, def, saved)).toBe(saved);
  });

  it("rescheduling preserves saved text unless explicitly edited", () => {
    expect(mergeLinkedFollowupMessage("Edited text", def, saved)).toBe("Edited text");
    expect(mergeLinkedFollowupMessage("", def, saved)).toBe("");
  });

  it("historical message shapes are never rewritten by the merge", () => {
    const legacy =
      "Follow up with Arman Bhangu\nPhone: 9789454\n\nRemember to contact this lead at the scheduled time.";
    expect(mergeLinkedFollowupMessage(def, def, legacy)).toBe(legacy);
  });
});

describe("dialog structure (source contract)", () => {
  it("has no separate grey default-message preview box", () => {
    expect(SRC).not.toContain("Leave blank to use the default message below");
    expect(SRC).not.toContain("whitespace-pre-line");
    // Only one place renders the message text: the textarea itself.
    expect(SRC).not.toMatch(/\{preview\}/);
  });

  it("prefills an editable textarea with the computed default", () => {
    expect(SRC).toContain("setMessage(defaultMessage)");
    expect(SRC).toContain("value={message}");
    expect(SRC).toContain("onChange={(e) => setMessage(e.target.value)}");
  });

  it("layers the saved message over an untouched default without clobbering typing", () => {
    expect(SRC).toContain("mergeLinkedFollowupMessage(current, defaultMessage");
  });

  it("submits the actual textarea value, never a regenerated default", () => {
    expect(SRC).toContain("message: trimmedMessage === \"\" ? null : message");
  });
});

describe("mobile autofocus suppression (keyboard stays closed)", () => {
  it("disables automatic initial focus on phones only", () => {
    // No explicit autoFocus anywhere in the dialog.
    expect(SRC).not.toContain("autoFocus");
    // Mobile gate: Base UI `initialFocus={false}` skips the
    // automatic jump (trap/Escape/return-focus unaffected).
    expect(SRC).toContain("useIsMobile");
    expect(SRC).toContain("initialFocus={isMobile ? false : undefined}");
  });

  it("keeps desktop/tablet focus behaviour on the default path", () => {
    // `undefined` falls through to Base UI's default (popup on
    // touch, first field on mouse/keyboard) — desktop unchanged.
    expect(SRC).toContain("initialFocus={isMobile ? false : undefined}");
  });
});

describe("create vs edit mode", () => {
  it("tracks the caller's own linked reminder and resets per dialog session", () => {
    expect(SRC).toContain("setLinkedReminderId(null)");
    expect(SRC).toContain("setLinkedReminderId(");
    expect(SRC).toContain("linked?.id");
  });

  it("keeps only the title — helper copy removed, mode still tracked", () => {
    expect(SRC).toContain("<DialogTitle>Schedule Follow-up</DialogTitle>");
    expect(SRC).toContain('data-reminder-mode={linkedReminderId ? "edit" : "create"}');
    // Helper/description lines are gone from the modal UI.
    expect(SRC).not.toContain("Pick a date and time, choose the WhatsApp number");
    expect(SRC).not.toContain("the reminder never goes to the lead.");
    expect(SRC).not.toContain("Saving will create your reminder for this lead.");
    expect(SRC).not.toContain(
      "A reminder scheduled by someone else is not changed.",
    );
    expect(SRC).not.toContain(
      "You are updating an existing reminder for this lead.",
    );
    expect(SRC).not.toContain("DialogDescription");
  });

  it("explains unauthorized scheduling in plain language", () => {
    expect(SRC).toContain(
      "This lead is not assigned to you, so you can't schedule a follow-up.",
    );
    expect(SRC).toContain(
      "You can only schedule follow-ups for leads assigned to you.",
    );
  });

  it("still surfaces server errors in the red alert", () => {
    expect(SRC).toContain('role="alert"');
    expect(SRC).toContain("{error}");
  });
});

describe("Meta-lead recipient guard (field-level, no partial saves)", () => {
  it("pre-validates the recipient before the follow-up cell write", () => {
    // The dry-run pre-check precedes the workspace-values PUT, so a
    // rejected Meta-lead number never leaves a partially updated
    // follow-up date behind.
    expect(SRC).toContain("validate_only: true");
    expect(SRC.indexOf("validate_only: true")).toBeLessThan(
      SRC.indexOf("/api/flows/${flowId}/workspace-values"),
    );
    expect(SRC).toContain("setRecipientError");
    expect(SRC).toContain("META_LEAD_PHONE_CODE");
  });

  it("highlights the Send reminder to input and preserves the entered number", () => {
    // Per-row aria-invalid lives in the shared editor; the dialog
    // keeps the guard error region below the list.
    expect(SRC).toContain("ReminderRecipientsEditor");
    expect(SRC).toContain('id="fu-recipient-error"');
    // Editing clears only the error; rejection paths never reset
    // the recipient inputs themselves.
    expect(SRC).toContain("setRecipientError(null)");
    expect(SRC).toContain("setRecipients(next)");
  });

  it("rolls the follow-up cell back when the real save rejects the number", () => {
    expect(SRC).toContain("value: initialValue");
  });
});

describe("per-reminder recipient field", () => {
  it("renders an editable recipient list below the lead card", () => {
    expect(SRC).toContain("ReminderRecipientsEditor");
    expect(SRC).toContain("value={recipients}");
    expect(SRC).toContain('idPrefix="fu-recipient"');
    // Prefilled from the linked reminder's saved list, else the
    // Settings list — never from the lead's own number.
    expect(SRC).toContain("setRecipients(linkedList.map(");
    expect(SRC).toContain("setRecipients(profileNumbers.map(");
    expect(SRC).not.toContain("setRecipient(leadPhone");
    expect(SRC).not.toContain("setRecipients(leadPhone");
  });

  it("protects typed input from async prefills and cross-lead leaks", () => {
    expect(SRC).toContain("recipientDirtyRef.current = false");
    expect(SRC).toContain("if (recipientDirtyRef.current) return;");
  });

  it("validates inline and sends the normalized recipient list with the request", () => {
    expect(SRC).toContain("validateRecipientRows(recipients)");
    expect(SRC).toContain("recipient_phone: normalizedRecipient");
    expect(SRC).toContain("recipient_phones: normalizedRecipients");
  });
});
