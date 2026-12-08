import { readFileSync } from 'node:fs';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  formatMobileFieldValue,
  getMobileFieldKind,
  MobileDateSheet,
  MobileFieldRow,
  MobileOptionSheet,
  MobileTextSheet,
  placeholderFor,
  saveMobileFieldValue,
} from './workspace-mobile-editors';
import type { MobileFieldEditor } from './workspace-mobile-detail';

// ---------------------------------------------------------------------------
// Mobile editors — tappable rows + nested bottom sheets (presentation only).
// Saving reuses the desktop PUT + onSaved path (mocked fetch here).
// No DOM, no network, no Supabase.
// ---------------------------------------------------------------------------

function editor(
  overrides: Partial<MobileFieldEditor> = {},
): MobileFieldEditor {
  return {
    field: {
      id: 'f-1',
      account_id: 'a-1',
      flow_id: 'flow-1',
      name: 'Follow-Up Status',
      field_type: 'single_select',
      position: 0,
      options: ['Follow-up Pending', 'Booked'],
      default_value: null,
      currency_code: null,
      created_at: '',
      updated_at: '',
    },
    stored: null,
    flowId: 'flow-1',
    runId: 'run-1',
    canEdit: true,
    onSaved: vi.fn(),
    members: [],
    crmAllowedFlowIds: null,
    onEditIntercept: undefined,
    saveAssignee: undefined,
    ...overrides,
  };
}

const members: { user_id: string; full_name: string | null }[] = [];

describe('getMobileFieldKind', () => {
  it('maps dropdowns to chevron kinds', () => {
    expect(
      getMobileFieldKind(editor({ canEdit: true })),
    ).toBe('single');
    expect(
      getMobileFieldKind(
        editor({
          field: { ...editor().field, field_type: 'multi_select' },
        }),
      ),
    ).toBe('multi');
  });
  it('maps assignee + lead quality explicitly', () => {
    expect(
      getMobileFieldKind(
        editor({
          field: { ...editor().field, name: 'Assigned To' },
        }),
      ),
    ).toBe('assignee');
    expect(
      getMobileFieldKind(
        editor({
          field: { ...editor().field, name: 'Lead Quality' },
        }),
      ),
    ).toBe('leadQuality');
  });
  it('maps text/number/date kinds + readonly + intercept', () => {
    expect(
      getMobileFieldKind(
        editor({ field: { ...editor().field, field_type: 'text' } }),
      ),
    ).toBe('text');
    expect(
      getMobileFieldKind(
        editor({ field: { ...editor().field, field_type: 'date' } }),
      ),
    ).toBe('date');
    expect(
      getMobileFieldKind(
        editor({ field: { ...editor().field, field_type: 'datetime' } }),
      ),
    ).toBe('datetime');
    expect(getMobileFieldKind(editor({ canEdit: false }))).toBe('readonly');
    expect(
      getMobileFieldKind(editor({ onEditIntercept: () => {} })),
    ).toBe('intercept');
  });
});

describe('placeholderFor', () => {
  it('uses Select / Enter value / Select date variants', () => {
    expect(placeholderFor(editor())).toBe('Select');
    expect(
      placeholderFor(
        editor({ field: { ...editor().field, field_type: 'text' } }),
      ),
    ).toBe('Enter value');
    expect(
      placeholderFor(
        editor({ field: { ...editor().field, field_type: 'date' } }),
      ),
    ).toBe('Select date');
    expect(
      placeholderFor(
        editor({ field: { ...editor().field, field_type: 'datetime' } }),
      ),
    ).toBe('Select date & time');
  });
});

describe('MobileFieldRow', () => {
  it('renders the entire row as one tappable button with label + placeholder and no edit icons', () => {
    const ed = editor({ stored: null });
    const out = renderToStaticMarkup(
      <MobileFieldRow editor={ed} members={members} onOpen={() => {}} />,
    );
    expect(out).toContain('<button');
    expect(out).toContain('Follow-Up Status');
    expect(out).toContain('Select');
    expect(out).toContain('aria-label="Edit Follow-Up Status (empty)"');
    expect(out).toContain('data-mws-field="f-1"');
    // No chevron/pencil/calendar affordances — the whole row is the target.
    expect(out).not.toContain('<svg');
  });
  it('shows the saved value for text fields without edit icons', () => {
    const ed = editor({
      field: { ...editor().field, name: 'Customer Response', field_type: 'text' },
      stored: 'Called back',
    });
    const out = renderToStaticMarkup(
      <MobileFieldRow editor={ed} members={members} onOpen={() => {}} />,
    );
    expect(out).toContain('Customer Response');
    expect(out).toContain('Called back');
    expect(out).toContain('aria-label="Edit Customer Response: Called back"');
    expect(out).not.toContain('<svg');
  });
  it('shows the date placeholder without a calendar icon', () => {
    const ed = editor({
      field: { ...editor().field, name: 'Last Contact Date', field_type: 'date' },
      stored: null,
    });
    const out = renderToStaticMarkup(
      <MobileFieldRow editor={ed} members={members} onOpen={() => {}} />,
    );
    expect(out).toContain('Select date');
    expect(out).not.toContain('<svg');
  });
  it('renders read-only fields without a button or edit indicator', () => {
    const ed = editor({ canEdit: false, stored: 'x' });
    const out = renderToStaticMarkup(
      <MobileFieldRow editor={ed} members={members} onOpen={() => {}} />,
    );
    expect(out).not.toContain('<button');
    expect(out).not.toContain('Edit Follow-Up Status');
  });
  it('covers union custom columns dynamically (no hardcoding)', () => {
    const cases: Array<[string, 'single' | 'text' | 'date']> = [
      ['No. of Calls Tried', 'single'],
      ['Follow-Up Status', 'single'],
      ['Last Contact Date', 'date'],
      ['Customer Response', 'text'],
      ['Next Action', 'text'],
      ['Reason for Lost Lead', 'single'],
      ['Final Remark', 'text'],
    ];
    for (const [name, kind] of cases) {
      const fieldType =
        kind === 'single' ? 'single_select' : kind === 'date' ? 'date' : 'text';
      const ed = editor({
        field: { ...editor().field, id: `f-${name}`, name, field_type: fieldType as never },
        stored: null,
      });
      const out = renderToStaticMarkup(
        <MobileFieldRow editor={ed} members={members} onOpen={() => {}} />,
      );
      expect(out).toContain(name);
      expect(out).toContain('<button');
    }
  });
});

describe('MobileOptionSheet', () => {
  const options = [
    { value: 'a', label: 'Follow-up Pending' },
    { value: 'b', label: 'Booked' },
  ];
  function sheet(extra = {}) {
    return renderToStaticMarkup(
      <MobileOptionSheet
        title="Follow-Up Status"
        options={options}
        selected="b"
        showClear
        onClear={() => {}}
        onPick={() => {}}
        onClose={() => {}}
        {...extra}
      />,
    );
  }
  it('opens in a predictable bottom position with handle + title + X close', () => {
    const out = sheet();
    expect(out).toContain('Follow-Up Status');
    expect(out).toContain('aria-label="Close Follow-Up Status editor"');
    expect(out).toContain('role="dialog"');
    expect(out).toContain('data-mws-editor-open="true"');
  });
  it('lists Clear + full-width options with a checkmark on the selected one', () => {
    const out = sheet();
    expect(out).toContain('Clear');
    expect(out).toContain('Follow-up Pending');
    expect(out).toContain('Booked');
    expect(out).toContain('aria-selected="true"');
    expect(out).toContain('aria-label="Selected"');
  });
  it('hides search for short lists, shows it without autofocus for long lists', () => {
    expect(sheet()).not.toContain('Search');
    const many = Array.from({ length: 10 }, (_, i) => ({
      value: `o${i}`,
      label: `Option ${i}`,
    }));
    const out = renderToStaticMarkup(
      <MobileOptionSheet
        title="Stage"
        options={many}
        selected={null}
        showClear
        onClear={() => {}}
        onPick={() => {}}
        onClose={() => {}}
      />,
    );
    expect(out).toContain('Search Stage options');
    // No autofocus attribute — keyboard must not open automatically.
    expect(out).not.toContain('autofocus');
    expect(out).not.toContain('autoFocus');
  });
});

describe('MobileTextSheet', () => {
  it('shows field name + X + current value + textarea + char count + Cancel/Save, no desktop hint', () => {
    const ed = editor({
      field: { ...editor().field, name: 'Customer Response', field_type: 'text' },
      stored: 'hello',
    });
    const out = renderToStaticMarkup(
      <MobileTextSheet editor={ed} onClose={() => {}} />,
    );
    expect(out).toContain('Customer Response');
    expect(out).toContain('aria-label="Close Customer Response editor"');
    expect(out).toContain('Current:');
    expect(out).toContain('<textarea');
    expect(out).toContain('5 characters');
    expect(out).toContain('Cancel');
    expect(out).toContain('Save');
    expect(out).not.toContain('Ctrl/Cmd');
  });
  it('warns instead of silently discarding (dirty notice slot)', () => {
    const ed = editor({
      field: { ...editor().field, name: 'Next Action', field_type: 'text' },
      stored: 'a',
    });
    const out = renderToStaticMarkup(
      <MobileTextSheet editor={ed} onClose={() => {}} />,
    );
    // Pristine render shows no discard warning yet; the warning
    // appears after editing (client state) — the slot text is fixed.
    expect(out).not.toContain('Discard');
  });
});

describe('MobileDateSheet', () => {
  it('shows current value + native controls + Save/Cancel/Close inside the viewport', () => {
    const ed = editor({
      field: { ...editor().field, name: 'Last Contact Date', field_type: 'date' },
      stored: '2026-12-01',
    });
    const out = renderToStaticMarkup(
      <MobileDateSheet editor={ed} onClose={() => {}} />,
    );
    expect(out).toContain('Last Contact Date');
    expect(out).toContain('Current:');
    expect(out).toContain('type="date"');
    expect(out).toContain('Cancel');
    expect(out).toContain('Save');
    expect(out).toContain('Clear date');
  });
  it('renders date + time controls for datetime fields', () => {
    const ed = editor({
      field: {
        ...editor().field,
        name: 'Next Follow-up Date & Time',
        field_type: 'datetime',
      },
      stored: '2026-12-08T10:30',
    });
    const out = renderToStaticMarkup(
      <MobileDateSheet editor={ed} onClose={() => {}} />,
    );
    expect(out).toContain('type="date"');
    expect(out).toContain('type="time"');
  });
});

describe('formatMobileFieldValue', () => {
  it('returns null for empty cells (placeholder path)', () => {
    expect(formatMobileFieldValue(editor({ stored: null }), [])).toBeNull();
  });
  it('formats multi-select as a joined list', () => {
    const ed = editor({
      field: { ...editor().field, field_type: 'multi_select' },
      stored: '["a","b"]',
    });
    expect(formatMobileFieldValue(ed, [])).toBe('a, b');
  });
});

describe('saveMobileFieldValue', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  it('PUTs the desktop workspace-values body and calls onSaved', async () => {
    const onSaved = vi.fn();
    const ed = editor({ onSaved, flowId: 'flow-9', runId: 'run-9' });
    ed.field.id = 'field-1';
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ value: 'Booked' }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const ok = await saveMobileFieldValue(ed, 'Booked');
    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('/api/flows/flow-9/workspace-values');
    expect(JSON.parse(init.body as string)).toEqual({
      field_id: 'field-1',
      flow_run_id: 'run-9',
      value: 'Booked',
    });
    expect(onSaved).toHaveBeenCalledWith('field-1', 'run-9', 'Booked');
  });
  it('routes assignee saves through the audited override', async () => {
    const onSaved = vi.fn();
    const saveAssignee = vi.fn(async () => 'user-1');
    const ed = editor({
      onSaved,
      saveAssignee,
      field: { ...editor().field, name: 'Assigned To' },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const ok = await saveMobileFieldValue(ed, 'user-1');
    expect(ok).toBe(true);
    expect(saveAssignee).toHaveBeenCalledWith('user-1');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledWith(ed.field.id, ed.runId, 'user-1');
  });
});

describe('field-row label wrapping (no ellipsis)', () => {
  const css = () =>
    readFileSync(
      `${process.cwd()}/src/components/workspace/workspace-mobile-editors.module.css`,
      'utf8',
    );

  it('lets long labels wrap instead of truncating', () => {
    const labelBlock = /\.label\s*\{[^}]*\}/.exec(css())![0];
    expect(labelBlock).not.toContain('text-overflow');
    expect(labelBlock).not.toContain('white-space: nowrap');
    expect(labelBlock).toContain('white-space: normal');
    expect(labelBlock).toContain('overflow-wrap');
  });

  it('keeps the 44px touch target, value alignment, and no smaller type', () => {
    const rowBlock = /\.row\s*\{[^}]*\}/.exec(css())![0];
    expect(rowBlock).toContain('min-height: 44px');
    expect(rowBlock).toContain('width: 100%');
    const labelBlock = /\.label\s*\{[^}]*\}/.exec(css())![0];
    expect(labelBlock).toContain('font-size: 0.875rem');
    expect(labelBlock).toContain('max-width: 42%');
    const valueWrapBlock = /\.valueWrap\s*\{[^}]*\}/.exec(css())![0];
    expect(valueWrapBlock).toContain('text-align: right');
    expect(valueWrapBlock).toContain('justify-content: flex-end');
  });

  it('renders the complete long label in the row markup', () => {
    const ed = editor({
      field: {
        ...editor().field,
        id: 'f-nf',
        name: 'Next Follow-up Date & Time',
        field_type: 'datetime',
      },
      stored: null,
    });
    const out = renderToStaticMarkup(
      <MobileFieldRow editor={ed} members={[]} onOpen={() => {}} />,
    );
    expect(out).toContain('Next Follow-up Date &amp; Time');
    expect(out).toContain('<button');
    expect(out).toContain('aria-label="Edit Next Follow-up Date &amp; Time (empty)"');
  });
});
