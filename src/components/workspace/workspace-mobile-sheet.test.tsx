import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import { WorkspaceMobileSheet } from './workspace-mobile-sheet';
import type { MobileLeadDetail } from './workspace-mobile-detail';

// ---------------------------------------------------------------------------
// Mobile Workspace bottom sheet — static contract: header identity,
// submission/source/stage grid, assigned user, expandable answers,
// details editors, recordings, sticky Call/WhatsApp footer, close.
// Editing itself stays owned by the shared CustomCell (covered by
// its own suite); here the sheet only wires it with the same props.
// ---------------------------------------------------------------------------

function detail(overrides: Partial<MobileLeadDetail> = {}): MobileLeadDetail {
  return {
    runId: 'run-1',
    contactId: 'c-1',
    conversationId: 'conv-1',
    name: 'Dr. Khushali Shukla',
    phone: '9737379895',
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
    formAnswersTitle: 'Form Answers (3)',
    formAnswers: [
      {
        question: 'What service are you interested in?',
        answer: 'Bhutan Trip Package',
      },
    ],
    editors: [],
    showTravelCrm: false,
    flowIdForActions: 'flow-1',
    showMetaCrm: false,
    crmPreviewBump: 0,
    metaDetailRows: [{ label: 'Meta Lead ID', value: '123', mono: true }],
    onWorkspaceSynced: vi.fn(),
    ...overrides,
  };
}

function html(detailValue: MobileLeadDetail | null, open = true) {
  return renderToStaticMarkup(
    <WorkspaceMobileSheet
      detail={detailValue}
      open={open}
      onClose={vi.fn()}
      members={[]}
      crmAllowedFlowIds={null}
    />
  );
}

describe('WorkspaceMobileSheet', () => {
  it('renders nothing when closed or without a lead', () => {
    expect(html(detail(), false)).toBe('');
    expect(html(null, true)).toBe('');
  });

  it('shows identity, submission time, source, and stage', () => {
    const out = html(detail());
    expect(out).toContain('Dr. Khushali Shukla');
    expect(out).toContain('9737379895');
    expect(out).toContain('Submission Time');
    expect(out).toContain('Website Form');
    expect(out).toContain('New Lead');
    expect(out).toContain('aria-label="Close lead details"');
  });

  it('shows form answers expanded with their count', () => {
    const out = html(detail());
    expect(out).toContain('Form Answers (3)');
    expect(out).toContain('What service are you interested in?');
    expect(out).toContain('Bhutan Trip Package');
  });

  it('links WhatsApp to the conversation and Call to the dialer', () => {
    const out = html(detail());
    expect(out).toContain('href="/inbox?c=conv-1"');
    expect(out).toContain('WhatsApp');
    expect(out).toContain('Dial');
  });

  it('disables WhatsApp without inventing a conversation', () => {
    const out = html(detail({ conversationId: null }));
    expect(out).not.toContain('/inbox?c=');
    expect(out).toContain('disabled');
  });

  it('renders meta details and the compact assigned row', () => {
    const out = html(detail());
    expect(out).toContain('Meta Lead ID');
    expect(out).toContain('Assigned To');
    expect(out).toContain('Unassigned');
    // No duplicate expandable section: the name appears once.
    expect(out).not.toContain('Assigned User');
  });

  it('keeps the sheet labelled and modal with full-screen chrome (no handle)', () => {
    const out = html(detail());
    expect(out).toContain('role="dialog"');
    expect(out).toContain('aria-modal="true"');
    expect(out).toContain('aria-label="Close lead details"');
    // Full-screen contract lives in the scoped stylesheet (hashed
    // class names never leak the originals into markup): viewport
    // height with a vh fallback, square top corners, no handle or
    // expand affordances, sticky safe-area footer intact.
    const css = readFileSync(
      `${process.cwd()}/src/components/workspace/workspace-mobile-sheet.module.css`,
      'utf8',
    );
    expect(css).toContain('height: 100dvh');
    expect(css).toContain('max-height: 100dvh');
    expect(css).toContain('height: 100vh');
    expect(css).toContain('border-radius: 0');
    expect(css).not.toContain('handleZone');
    expect(css).not.toContain('.handle');
    expect(css).not.toContain('sheetExpanded');
    expect(css).not.toContain('88dvh');
    expect(css).toContain('env(safe-area-inset-top)');
    expect(css).toContain('env(safe-area-inset-bottom)');
  });
});
