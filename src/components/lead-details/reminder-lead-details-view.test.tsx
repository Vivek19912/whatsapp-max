import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ReminderLeadDetailsView } from "./reminder-lead-details-view";

describe("ReminderLeadDetailsView", () => {
  it("hides the Lead Information section when no populated columns exist", () => {
    const html = renderToString(
      <ReminderLeadDetailsView
        leadName="Asha Verma"
        leadPhone="+919876543210"
        workspaceEntries={[]}
        formEntries={[{ question: "City", answer: "Goa" }]}
      />,
    );
    expect(html).toContain("LeadFix CRM");
    expect(html).toContain("Follow-up Reminder");
    expect(html).not.toContain("Lead Information");
    expect(html).toContain("Lead Form Answers");
    expect(html).toContain("Goa");
  });

  it("keeps email-containing form answers hidden, like the assignment view", () => {
    const html = renderToString(
      <ReminderLeadDetailsView
        leadName="Asha Verma"
        leadPhone={null}
        workspaceEntries={[{ label: "Follow-Up Status", value: "Hot" }]}
        formEntries={[
          { question: "Email?", answer: "asha@example.com" },
          { question: "City", answer: "Goa" },
        ]}
      />,
    );
    expect(html).not.toContain("asha@example.com");
    expect(html).toContain("Lead Information");
    expect(html).toContain("Hot");
  });
});
