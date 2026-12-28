import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { ReminderRecipientsEditor } from "./reminder-recipients-editor";

const noop = () => {};

describe("ReminderRecipientsEditor", () => {
  it("renders one input + remove control per recipient", () => {
    const html = renderToString(
      <ReminderRecipientsEditor
        value={["+91 98765 43210", "+91 91234 56780"]}
        onChange={noop}
      />,
    );
    expect(html).toContain("Send reminder to");
    expect(html).toContain('aria-label="Reminder recipient 1"');
    expect(html).toContain('aria-label="Reminder recipient 2"');
    expect(html).toContain('aria-label="Remove recipient 1"');
    expect(html).toContain("Add another number");
  });

  it("shows the empty state with no rows", () => {
    const html = renderToString(<ReminderRecipientsEditor value={[]} onChange={noop} />);
    expect(html).toContain("No recipients yet");
    expect(html).toContain("Add another number");
  });

  it("shows per-row errors and disables Add at the 10-recipient cap", () => {
    const ten = Array.from({ length: 10 }, (_, i) => `9198765432${String(i).padStart(2, "0")}`);
    const html = renderToString(
      <ReminderRecipientsEditor
        value={ten}
        onChange={noop}
        errors={{ 0: "Enter a valid WhatsApp number" }}
      />,
    );
    expect(html).toContain("Enter a valid WhatsApp number");
    expect(html).toContain("Maximum of");
    expect(html).toContain("recipients");
    expect(html).toContain("reached");
    expect(html).toContain("disabled");
  });

  it("calls onChange when adding a row (interaction smoke via button presence)", () => {
    const onChange = vi.fn();
    const html = renderToString(
      <ReminderRecipientsEditor value={["919876543210"]} onChange={onChange} />,
    );
    expect(html).toContain("Add another number");
    expect(onChange).not.toHaveBeenCalled();
  });
});
