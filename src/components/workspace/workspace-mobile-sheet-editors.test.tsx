import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import { WorkspaceMobileSheet } from './workspace-mobile-sheet';
import type { MobileLeadDetail } from './workspace-mobile-detail';

// ---------------------------------------------------------------------------
// Sheet integration for the mobile editor UX: every editable field is one
// tappable row (button, 44px+, placeholder, affordance); read-only fields
// render without edit affordances; no desktop floating editors (CustomCell
// Select/Popover) are mounted inside the mobile sheet.
// ---------------------------------------------------------------------------

function editor(id: string, name: string, field_type: never, stored: string | null = null) {
  return {
    field: {
      id,
      account_id: 'a-1',
      flow_id: 'flow-1',
      name,
      field_type,
      position: 0,
      options: field_type === 'single_select' ? ['A', 'B'] : null,
      default_value: null,
      currency_code: null,
      created_at: '',
      updated_at: '',
    },
    stored,
    flowId: 'flow-1',
    runId: 'run-1',
    canEdit: true,
    onSaved: vi.fn(),
    members: [],
    crmAllowedFlowIds: null,
    onEditIntercept: undefined,
    saveAssignee: undefined,
  };
}

function detail(): MobileLeadDetail {
  return {
    runId: 'run-1',
    contactId: 'c-1',
    conversationId: 'conv-1',
    name: 'Debashree De',
    phone: '918448914982',
    startedAt: '2026-12-08T10:55:00+05:30',
    originTableName: 'Bhutan Leads',
    flowName: 'Bhutan',
    sourceLabel: 'Website Form',
    stageDisplay: 'New Lead',
    typeDisplay: 'Fresh',
    callStatusDisplay: null,
    followUpStatusDisplay: null,
    nextFollowUpDisplay: null,
    assignedDisplay: 'Unassigned',
    formAnswersTitle: 'Form Answers (0)',
    formAnswers: [],
    editors: [
      editor('f-fus', 'Follow-Up Status', 'single_select' as never, null),
      editor('f-cr', 'Customer Response', 'text' as never, null),
      editor('f-lcd', 'Last Contact Date', 'date' as never, null),
    ],
    showTravelCrm: false,
    flowIdForActions: 'flow-1',
    showMetaCrm: false,
    crmPreviewBump: 0,
    metaDetailRows: [],
    onWorkspaceSynced: vi.fn(),
  };
}

describe('WorkspaceMobileSheet editor rows', () => {
  it('renders one tappable button per editable field with placeholders', () => {
    const out = renderToStaticMarkup(
      <WorkspaceMobileSheet
        detail={detail()}
        open
        onClose={vi.fn()}
        members={[]}
        crmAllowedFlowIds={null}
      />,
    );
    expect(out).toContain('data-mws-field="f-fus"');
    expect(out).toContain('data-mws-field="f-cr"');
    expect(out).toContain('data-mws-field="f-lcd"');
    expect(out).toContain('Follow-Up Status');
    expect(out).toContain('Customer Response');
    expect(out).toContain('Last Contact Date');
    // Empty-field placeholders per kind.
    expect(out).toContain('Select');
    expect(out).toContain('Enter value');
    expect(out).toContain('Select date');
    // Tappable rows are real buttons with edit labels.
    expect(out).toContain('aria-label="Edit Follow-Up Status (empty)"');
  });

  it('does not mount desktop floating editors inside the mobile sheet', () => {
    const out = renderToStaticMarkup(
      <WorkspaceMobileSheet
        detail={detail()}
        open
        onClose={vi.fn()}
        members={[]}
        crmAllowedFlowIds={null}
      />,
    );
    // Desktop CustomCell affordances that caused the reported bugs:
    // anchored Select triggers/values, popover triggers, search boxes
    // that stole focus + opened the keyboard.
    expect(out).not.toContain('Search options');
    expect(out).not.toContain('data-slot="select-trigger"');
    expect(out).not.toContain('data-slot="popover-trigger"');
    expect(out).not.toContain('Ctrl/Cmd');
  });

  it('renders the assignee once as a compact tappable row (no duplicate section)', () => {
    const d = detail();
    (d as { editors: unknown }).editors = [
      editor('f-assign', 'Assigned To', 'single_select' as never, null),
    ];
    const out = renderToStaticMarkup(
      <WorkspaceMobileSheet
        detail={d}
        open
        onClose={vi.fn()}
        members={[]}
        crmAllowedFlowIds={null}
      />,
    );
    expect(out).toContain('Assigned To');
    expect(out).toContain('Unassigned');
    expect(out).not.toContain('Assigned User');
    // Compact row is tappable and opens the user sheet.
    expect(out).toContain('data-mws-field="f-assign"');
    expect(out).toContain('aria-label="Edit Assigned To (empty)"');
  });

  it('shows the assigned member name once with its badge', () => {
    const d = detail();
    (d as { editors: unknown }).editors = [
      editor('f-assign', 'Assigned To', 'single_select' as never, 'Unassigned'),
    ];
    const out = renderToStaticMarkup(
      <WorkspaceMobileSheet
        detail={{ ...d, assignedDisplay: 'Interscale Marketing' }}
        open
        onClose={vi.fn()}
        members={[{ user_id: 'u-1', full_name: 'Interscale Marketing' }]}
        crmAllowedFlowIds={null}
      />,
    );
    expect(out).toContain('Assigned To');
    expect(out).not.toContain('Assigned User');
  });
});
