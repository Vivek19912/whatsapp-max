import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  formatMobileDateTime,
  WorkspaceMobileList,
  type MobileLeadListItem,
} from './workspace-mobile-list';

// ---------------------------------------------------------------------------
// Mobile Workspace lead list — static contract: one compact row per
// lead (serial number, name, phone, stage badge, date, chevron),
// real data in, no placeholder rows, selection + deep-link hooks.
// ---------------------------------------------------------------------------

const ITEMS: MobileLeadListItem[] = [
  {
    runId: 'run-1',
    contactId: 'c-1',
    name: 'Dr. Khushali Shukla',
    phone: '9737379895',
    startedAt: '2026-12-08T10:55:00+05:30',
    stage: 'New Lead',
  },
  {
    runId: 'run-2',
    contactId: null,
    name: null,
    phone: '9829112345',
    startedAt: '2026-12-08T08:03:00+05:30',
    stage: null,
  },
];

function html(
  overrides: Partial<Parameters<typeof WorkspaceMobileList>[0]> = {}
) {
  return renderToStaticMarkup(
    <WorkspaceMobileList
      items={ITEMS}
      selectedRunId={null}
      highlightContactId={null}
      onSelect={vi.fn()}
      {...overrides}
    />
  );
}

describe('WorkspaceMobileList', () => {
  it('renders one row per lead with name, phone, stage, and date', () => {
    const out = html();
    expect(out).toContain('Dr. Khushali Shukla');
    expect(out).toContain('9737379895');
    expect(out).toContain('New Lead');
    expect(out).toContain(formatMobileDateTime('2026-12-08T10:55:00+05:30'));
    expect(out.match(/aria-label="Open lead/g)?.length).toBe(2);
  });

  it('renders plain serial numbers instead of avatar initials', () => {
    const out = html();
    expect(out).toContain('>1<');
    expect(out).toContain('>2<');
    expect(out).not.toContain('size-11');
    expect(out).not.toContain('bg-muted text-muted-foreground flex');
    expect(out).toContain('Unknown');
  });

  it('keeps numbering sequential across pagination via startIndex', () => {
    const out = html({ startIndex: 25 });
    expect(out).toContain('>26<');
    expect(out).toContain('>27<');
  });

  it('omits the stage badge when unset instead of inventing one', () => {
    const out = html({ items: [ITEMS[1]] });
    expect(out).not.toContain('New Lead');
    expect(out).not.toContain('New<');
  });

  it('marks the open lead and exposes the contact hook for deep links', () => {
    const out = html({ selectedRunId: 'run-1', highlightContactId: 'c-1' });
    expect(out).toContain('ring-1');
    expect(out).toContain('data-contact-id="c-1"');
  });

  it('renders lead rows with no instructional hint text', () => {
    const out = html();
    expect(out).not.toContain('Tap a lead to view details');
  });

  it('paints the resolved stage chip instead of the default blue', () => {
    const out = html({
      items: [
        {
          ...ITEMS[0],
          stage: 'Contacted',
          stageChip: { background: '#ccfbf1', color: '#0f766e' },
        },
      ],
    });
    expect(out).toContain('background-color:#ccfbf1');
    expect(out).toContain('color:#0f766e');
    expect(out).not.toContain('bg-blue-600/15');
  });

  it('keeps the neutral blue pill when no chip resolves', () => {
    const out = html();
    expect(out).toContain('bg-blue-600/15');
  });

  it('falls back to blue for custom stages without a configured colour', () => {
    const out = html({
      items: [{ ...ITEMS[0], stage: 'My Custom Stage', stageChip: null }],
    });
    expect(out).toContain('My Custom Stage');
    expect(out).toContain('bg-blue-600/15');
  });
});

describe('formatMobileDateTime', () => {
  it('formats Dec 8, 10:55 AM style stamps and guards bad input', () => {
    expect(formatMobileDateTime('2026-12-08T10:55:00')).toContain('Dec 8');
    expect(formatMobileDateTime(null)).toBe('—');
    expect(formatMobileDateTime('not-a-date')).toBe('—');
  });
});
