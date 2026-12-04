// Meta CRM Feedback settings — UI contract.
//
// Pins: feedback config (enable + dataset + verify), event history
// with honest status language, retry, and the five-step status
// ladder. Never claims optimization or a coverage percentage.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const src = readFileSync(
  `${root}/src/components/settings/meta-crm-feedback-settings.tsx`,
  "utf8",
);
const integration = readFileSync(
  `${root}/src/components/settings/meta-integration-settings.tsx`,
  "utf8",
);

describe("MetaCrmFeedbackSettings", () => {
  it("renders the feedback config section", () => {
    expect(src).toContain("CRM Feedback");
    expect(src).toContain("Enable CRM feedback");
    expect(src).toContain("Selected CRM dataset");
    expect(src).toContain("Save CRM Feedback");
    expect(src).toContain("/api/integrations/meta-crm/config");
  });

  it("renders read-only event history with status filters (no sending actions)", () => {
    expect(src).toContain("Event History");
    expect(src).toContain("/api/integrations/meta-crm/events");
    expect(src).toContain("Pending");
    expect(src).toContain("Sent");
    expect(src).toContain("Failed");
    expect(src).toContain("Skipped");
    // Workspace dropdown is the only entry point — no submission
    // actions remain in Settings.
    expect(src).not.toContain("/api/integrations/meta-crm/events/retry");
    expect(src).not.toContain("Retry delivery");
    expect(src).not.toContain("Send to Current Dataset");
    expect(src).not.toContain("/api/integrations/meta-crm/replays");
  });

  it("uses honest status language — never claims optimization or coverage", () => {
    expect(src).toContain("Event received by Meta");
    expect(src).toContain("under validation");
    expect(src).toContain("confirm in Meta Ads Manager");
    expect(src).not.toMatch(/fully optimi[sz]ed/i);
    expect(src).not.toMatch(/100\s*%/);
    expect(src).not.toContain("coverage:");
  });

  it("is wired into the CRM Integration tab", () => {
    expect(integration).toContain("MetaCrmFeedbackSettings");
    expect(integration).toContain("<MetaCrmDatasetSettings />");
  });

  it("loads the dataset dropdown independently of the config fetch", () => {
    // Regression: the dropdown used to stay empty ("No datasets
    // registered yet") whenever GET config failed, even with
    // datasets present. The registry has its own loader + error
    // state now, so a config failure can never blank it.
    expect(src).toContain("const loadDatasets = useCallback");
    expect(src).toContain("const loadConfigState = useCallback");
    expect(src).toContain("setDatasets(normalizePublicDatasets(ds.datasets))");
    expect(src).toContain("setDatasetsError");
    expect(src).toContain("setConfigError");
    // No early return that would skip setDatasets on config failure.
    expect(src).not.toContain("Promise.all([");
  });

  it("lists Created and Registered datasets without status filtering", () => {
    expect(src).toContain("normalizePublicDatasets");
    // The options render every loaded row; nothing gates on status.
    expect(src).toContain("{datasets.map((d) => (");
    expect(src).not.toMatch(/creationStatus\s*===?\s*["']Created["']/);
    expect(src).not.toMatch(/status\s*===?\s*["']Registered["']/);
  });

  it("surfaces a missing config table instead of an empty dropdown", () => {
    expect(src).toContain("migrationMissing");
    expect(src).toContain("175_meta_crm_feedback");
  });

  it("always renders the readable label for the selected dataset, never the UUID", () => {
    // Root cause: Base UI's Select.Value resolves its text from the
    // `items` prop, which this dropdown does not provide — an
    // unmatched UUID value then renders verbatim. The fix passes
    // the label explicitly as Select.Value children (same formatter
    // as the options), which takes precedence over that resolution.
    expect(src).toContain("formatCrmDatasetLabel(selectedDatasetOption)");
    expect(src).toContain("const selectedDatasetOption =");
    expect(src).toContain("const selectedDatasetLabel =");
    expect(src).toContain("{formatCrmDatasetLabel(d)}");
    // Stale ids (dataset removed elsewhere) reset to unselected so
    // the placeholder shows instead of a raw internal id.
    expect(src).toContain("setSelectedDataset(\"\")");
    // Identity still travels in the option value, never the label.
    expect(src).toContain("<SelectItem key={d.id} value={d.id}>");
    expect(src).not.toContain("value={d.datasetId}");
  });

  it("sizes the dataset dropdown to its content without clipping text", () => {
    // Root causes: the shared trigger pairs a fixed h-8 with py-2
    // (16px content box vs 20px text) and clamps the value with
    // line-clamp-1 (overflow hidden); the popup is locked to the
    // anchor width so long "name · id" options clip. The usage
    // below overrides all three via tailwind-merge (later classes
    // win the conflict groups) without touching the shared file.
    expect(src).toContain("h-auto min-h-9 w-full");
    expect(src).toContain("*:data-[slot=select-value]:line-clamp-none");
    expect(src).toContain("w-max min-w-(--anchor-width) max-w-[calc(100vw-2rem)]");
    // Long option labels may wrap instead of clipping on narrow screens.
    expect(src).toContain("[&_[data-slot=select-item-text]]:whitespace-normal");
  });

  it("offers a searchable table multi-select bound to stable flow ids", () => {
    expect(src).toContain("Select Workspace Tables for Meta CRM Events");
    expect(src).toContain("Choose which Workspace tables are allowed to send lead-quality events to Meta");
    expect(src).toContain("/api/flows?kind=meta_lead_ads");
    expect(src).toContain("Search tables by name");
    expect(src).toContain("Select all");
    expect(src).toContain("Clear");
    // Options are keyed by the internal id; the visible label is the name.
    expect(src).toContain("key={t.id}");
    expect(src).toContain("checked={effectiveTableIdSet.has(t.id)}");
    expect(src).toContain("{t.name}");
    // Unrestricted legacy state shows every table checked without writing back.
    expect(src).toContain("selectedTableIds");
    expect(src).toContain("tablesDirty");
    expect(src).toContain("allowedFlowIds");
    // An explicit empty selection warns that sending is blocked.
    expect(src).toContain("blocked for all tables");
  });

  it("never truncates table names (wrap in a roomy popup)", () => {
    // Full names wrap onto multiple lines instead of ellipsis.
    expect(src).toContain("whitespace-normal break-words");
    expect(src).not.toContain('className="truncate"');
    // Roomy popup that stays on-screen on small viewports.
    expect(src).toContain("w-96");
    expect(src).toContain("max-w-[calc(100vw-2rem)]");
  });

  it("shows initial_lead as a fixed, non-editable value (no standard-Lead selector)", () => {
    // The initial CRM event name is always initial_lead: there is
    // no dropdown offering the retired "Lead (standard)" option,
    // and no per-workspace override to maintain.
    expect(src).toContain("Initial Lead Event Name");
    expect(src).toContain("initial_lead");
    expect(src).not.toContain("Lead (standard)");
    expect(src).not.toContain("initialEventNameMigrationMissing");
    expect(src).not.toContain("192_meta_crm_initial_event_name");
  });
});
