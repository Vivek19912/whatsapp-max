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
    serialNumber: null,
    contactId: 'c-1',
    conversationId: 'conv-1',
    name: 'Debashree De',
    phone: '918448914982',
    startedAt: '2026-12-08T10:55:00+05:30',
    originTableName: 'Bhutan Leads',
    flowName: 'Bhutan',
    sourceLabel: 'Website Form',
    stageDisplay: 'New Lead',
    stageChip: null,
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
        onPrevNavigate={null}
        onNextNavigate={null}
        navBusy={false}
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
        onPrevNavigate={null}
        onNextNavigate={null}
        navBusy={false}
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

  it('renders the assignee once as a tappable grid cell (no duplicate section)', () => {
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
        onPrevNavigate={null}
        onNextNavigate={null}
        navBusy={false}
      />,
    );
    expect(out).toContain('Assigned To');
    expect(out).toContain('Unassigned');
    expect(out).not.toContain('Assigned User');
    // Grid value is tappable and opens the user sheet.
    expect(out).toContain('data-mws-field="f-assign"');
    expect(out).toContain('aria-label="Edit Assigned To: Unassigned"');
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
        onPrevNavigate={null}
        onNextNavigate={null}
        navBusy={false}
      />,
    );
    expect(out).toContain('Assigned To');
    expect(out).not.toContain('Assigned User');
  });

  it('wraps long assigned-user names instead of truncating them', () => {
    const longName = 'A Very Long Member Name That Should Wrap';
    const d = detail();
    (d as { editors: unknown }).editors = [
      {
        ...editor('f-assign', 'Assigned To', 'single_select' as never, 'u-1'),
        members: [{ user_id: 'u-1', full_name: longName }],
      },
    ];
    const out = renderToStaticMarkup(
      <WorkspaceMobileSheet
        detail={d}
        open
        onClose={vi.fn()}
        members={[{ user_id: 'u-1', full_name: longName }]}
        crmAllowedFlowIds={null}
        onPrevNavigate={null}
        onNextNavigate={null}
        navBusy={false}
      />,
    );
    expect(out).toContain(longName);
    const btnStart = out.indexOf('data-mws-field="f-assign"');
    const btnTagEnd = out.indexOf('</button>', btnStart);
    const btnHtml = out.slice(out.lastIndexOf('<button', btnStart), btnTagEnd);
    expect(btnHtml).toContain('break-words');
    expect(btnHtml).not.toContain('truncate');
    expect(out).toContain('data-mws-field="f-assign"');
  });
});

describe('WorkspaceMobileSheet WhatsApp footer (external app)', () => {
  function sheetHtml(overrides: Partial<MobileLeadDetail> = {}) {
    return renderToStaticMarkup(
      <WorkspaceMobileSheet
        detail={{ ...detail(), ...overrides }}
        open
        onClose={vi.fn()}
        members={[]}
        crmAllowedFlowIds={null}
        onPrevNavigate={null}
        onNextNavigate={null}
        navBusy={false}
      />,
    );
  }

  it('renders a tappable green WhatsApp button with its icon, never an Inbox link', () => {
    for (const conversationId of ['conv-1', null]) {
      const out = sheetHtml({ conversationId });
      expect(out).not.toContain('/inbox?c=');
      expect(out).toContain('WhatsApp');
      // Green available state, icon beside the text.
      expect(out).toContain('data-icon="whatsapp-brand"');
    }
  });

  it('keeps the button tappable with the actual reason when the number is invalid', () => {
    const out = sheetHtml({ conversationId: null, phone: 'abc' });
    // Locate the WhatsApp footer button via its own label (the Dial
    // control also exposes aria-disabled upstream in the markup).
    const end = out.indexOf('>WhatsApp</button>');
    expect(end).toBeGreaterThan(-1);
    const tagStart = out.lastIndexOf('<button', end);
    const tag = out.slice(tagStart, out.indexOf('>', tagStart) + 1);
    expect(tag).not.toContain(' disabled');
    expect(tag).toContain('aria-disabled="true"');
    expect(tag).toContain('title="No valid phone number for this lead."');
  });
});
