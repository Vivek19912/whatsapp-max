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
    serialNumber: 1,
    contactId: 'c-1',
    conversationId: 'conv-1',
    name: 'Dr. Khushali Shukla',
    phone: '9737379895',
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
    formAnswersTitle: 'Form Answers',
    formAnswers: [
      {
        question: 'What service are you interested in?',
        answer: 'Bhutan Trip Package',
      },
      { question: 'Source', answer: 'Website Form' },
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
      onPrevNavigate={null}
      onNextNavigate={null}
      navBusy={false}
    />
  );
}

describe('WorkspaceMobileSheet', () => {
  it('renders nothing when closed or without a lead', () => {
    expect(html(detail(), false)).toBe('');
    expect(html(null, true)).toBe('');
  });

  it('shows identity with the list serial, submission time, and stage', () => {
    const out = html(detail());
    expect(out).toContain('1. Dr. Khushali Shukla');
    expect(out).toContain('9737379895');
    expect(out).toContain('Submission Time');
    expect(out).toContain('New Lead');
    expect(out).toContain('aria-label="Close lead details"');
  });

  it('omits the serial prefix when the position is unknown', () => {
    const out = html(detail({ serialNumber: null }));
    expect(out).toContain('Dr. Khushali Shukla');
    expect(out).not.toContain('null.');
  });

  it('paints the header stage badge with the resolved chip colours', () => {
    const out = html(
      detail({
        stageDisplay: 'Contacted',
        stageChip: { background: '#ccfbf1', color: '#0f766e' },
      })
    );
    expect(out).toContain('Contacted');
    expect(out).toContain('background-color:#ccfbf1');
    expect(out).toContain('color:#0f766e');
  });

  it('falls back to the neutral blue header badge without a chip', () => {
    const out = html(detail());
    expect(out).toContain('New Lead');
    expect(out).toContain('bg-blue-600/15');
  });

  it('shows form answers expanded without a count', () => {
    const out = html(detail());
    expect(out).toContain('Form Answers</span>');
    expect(out).not.toContain('Form Answers (');
    expect(out).toContain('What service are you interested in?');
    expect(out).toContain('Bhutan Trip Package');
  });

  it('orders the top grid Submission Time, Assigned To, Stage', () => {
    const out = html(detail());
    const submission = out.indexOf('Submission Time');
    const assigned = out.indexOf('Assigned To');
    const stage = out.indexOf('>Stage<');
    expect(submission).toBeGreaterThan(-1);
    expect(assigned).toBeGreaterThan(submission);
    expect(stage).toBeGreaterThan(assigned);
  });

  it('moves Source into Form Answers as the last item', () => {
    const out = html(detail());
    // Top info grid holds Submission Time, Assigned To, Stage only.
    const gridStart = out.indexOf('grid grid-cols-3');
    const grid = out.slice(gridStart, out.indexOf('</dl>', gridStart));
    for (const label of ['Submission Time', 'Assigned To', 'Stage']) {
      expect(grid).toContain(label);
    }
    expect(grid).not.toContain('Source');
    expect(grid.indexOf('Submission Time')).toBeLessThan(grid.indexOf('Assigned To'));
    expect(grid.indexOf('Assigned To')).toBeLessThan(grid.indexOf('Stage'));
    // Source renders last inside Form Answers with its value.
    expect(out).toContain('Form Answers');
    const sourceLabel = out.lastIndexOf('>Source</dt>');
    const websiteForm = out.lastIndexOf('Website Form');
    expect(sourceLabel).toBeGreaterThan(-1);
    expect(websiteForm).toBeGreaterThan(sourceLabel);
    // The answers section itself still renders above the footer.
    expect(out.indexOf('Form Answers')).toBeLessThan(websiteForm);
  });

  it('keeps the Call Recordings section while loading (never hides on a guess)', () => {
    const out = html(detail());
    expect(out).toContain('Call Recordings');
    expect(out).toContain('View All Recordings');
    expect(out).toContain('Loading…');
  });

  it('renders no recordings section without a linked contact', () => {
    const out = html(detail({ contactId: null }));
    expect(out).not.toContain('Call Recordings');
    expect(out).not.toContain('View All Recordings');
  });

  it('shows a tappable WhatsApp button and Call to the dialer (no Inbox link)', () => {
    const out = html(detail());
    expect(out).not.toContain('/inbox?c=');
    expect(out).toContain('WhatsApp');
    expect(out).toContain('Dial');
  });

  it('keeps WhatsApp tappable with the reason when the number is invalid', () => {
    const out = html(detail({ conversationId: null, phone: 'not-a-number' }));
    expect(out).not.toContain('/inbox?c=');
    expect(out).toContain('No valid phone number for this lead.');
  });

  it('hides Meta CRM Event and Additional Details from the mobile detail', () => {
    // UI-only: the bundle still carries the rows (data untouched),
    // but the mobile sheet renders neither block and leaves no gap.
    const out = html(
      detail({ showMetaCrm: true, metaDetailRows: [{ label: 'Meta Lead ID', value: '123', mono: true }] })
    );
    expect(out).not.toContain('Meta CRM Event');
    expect(out).not.toContain('Additional Details');
    expect(out).not.toContain('Meta Lead ID');
    expect(out).not.toContain('Refresh Status');
    // Neighbouring sections still render cleanly.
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

  it('renders only the two minimal nav arrows, disabled at boundaries', () => {
    const both = (extra: object) =>
      renderToStaticMarkup(
        <WorkspaceMobileSheet
          detail={detail()}
          open
          onClose={vi.fn()}
          members={[]}
          crmAllowedFlowIds={null}
          onPrevNavigate={null}
          onNextNavigate={null}
          navBusy={false}
          {...extra}
        />
      );
    const out = both({
      onPrevNavigate: vi.fn(),
      onNextNavigate: vi.fn(),
    });
    expect(out).toContain('aria-label="Previous lead"');
    expect(out).toContain('aria-label="Next lead"');
    // No labels, counts, dots, or instructional text — arrows only.
    expect(out).not.toContain('>Previous<');
    expect(out).not.toContain('>Next<');
    expect(out).not.toMatch(/\d+ of \d+/);
    // Boundary: no handler means a disabled arrow.
    const noPrev = both({ onNextNavigate: vi.fn() });
    const prevTag = noPrev.slice(
      noPrev.lastIndexOf('<button', noPrev.indexOf('aria-label="Previous lead"'))
    );
    expect(prevTag).toContain('disabled');
  });
});
