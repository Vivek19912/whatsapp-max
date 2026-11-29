import { describe, expect, it } from 'vitest';

import {
  CALL_STATUS_OPTIONS,
  FOLLOW_UP_STATUS_OPTIONS,
  LEAD_TYPE_OPTIONS,
  STAGE_OPTIONS,
} from '@/lib/flows/workspace-defaults';
import { LEAD_QUALITY_DEFAULT_VALUE } from '@/lib/meta-crm/lead-quality';
import {
  assigneeDropdownOptions,
  businessFieldNames,
  canonicalBusinessOptions,
  normalizeDropdownOptions,
  workspaceFieldDropdownOptions,
} from './dropdowns';

describe('normalizeDropdownOptions', () => {
  it('trims, drops empties, dedupes preserving order', () => {
    expect(
      normalizeDropdownOptions([' Hot ', '', 'Hot', 'Warm', '  ', 'Cold'])
    ).toEqual(['Hot', 'Warm', 'Cold']);
    expect(normalizeDropdownOptions(null)).toEqual([]);
    expect(normalizeDropdownOptions(undefined)).toEqual([]);
    expect(normalizeDropdownOptions([123, null, 'Fresh'])).toEqual(['Fresh']);
  });
});

describe('workspaceFieldDropdownOptions — Workspace parity', () => {
  it('accepts single_select with stored options verbatim', () => {
    expect(
      workspaceFieldDropdownOptions({
        name: 'Stage',
        field_type: 'single_select',
        options: [...STAGE_OPTIONS],
      })
    ).toEqual([...STAGE_OPTIONS]);
    expect(
      workspaceFieldDropdownOptions({
        name: 'Lead Type',
        field_type: 'single_select',
        options: [...LEAD_TYPE_OPTIONS],
      })
    ).toEqual([...LEAD_TYPE_OPTIONS]);
    expect(
      workspaceFieldDropdownOptions({
        name: 'Call Status',
        field_type: 'single_select',
        options: [...CALL_STATUS_OPTIONS],
      })
    ).toEqual([...CALL_STATUS_OPTIONS]);
    expect(
      workspaceFieldDropdownOptions({
        name: 'Follow-Up Status',
        field_type: 'single_select',
        options: [...FOLLOW_UP_STATUS_OPTIONS],
      })
    ).toEqual([...FOLLOW_UP_STATUS_OPTIONS]);
  });

  it('prepends the Lead default exactly like CustomCell, never twice', () => {
    const legacy = ['Interested Lead', 'Qualified Lead'];
    expect(
      workspaceFieldDropdownOptions({
        name: 'Lead Quality',
        field_type: 'single_select',
        options: legacy,
      })
    ).toEqual([LEAD_QUALITY_DEFAULT_VALUE, ...legacy]);
    expect(
      workspaceFieldDropdownOptions({
        name: 'Lead Quality',
        field_type: 'single_select',
        options: [LEAD_QUALITY_DEFAULT_VALUE, ...legacy],
      })
    ).toEqual([LEAD_QUALITY_DEFAULT_VALUE, ...legacy]);
  });

  it('rejects non-selectable field types and empty option sets', () => {
    expect(
      workspaceFieldDropdownOptions({
        name: 'Notes',
        field_type: 'text',
        options: ['a'],
      })
    ).toBeNull();
    expect(
      workspaceFieldDropdownOptions({
        name: 'Next Follow-up Date & Time',
        field_type: 'datetime',
        options: null,
      })
    ).toBeNull();
    expect(
      workspaceFieldDropdownOptions({
        name: 'Last Contact Date',
        field_type: 'date',
        options: null,
      })
    ).toBeNull();
    expect(
      workspaceFieldDropdownOptions({
        name: 'Tags',
        field_type: 'multi_select',
        options: ['a', 'b'],
      })
    ).toBeNull();
    expect(
      workspaceFieldDropdownOptions({
        name: 'Empty Pick',
        field_type: 'single_select',
        options: [],
      })
    ).toBeNull();
    expect(
      workspaceFieldDropdownOptions({
        name: 'No Options',
        field_type: 'single_select',
        options: null,
      })
    ).toBeNull();
  });
});

describe('assigneeDropdownOptions — roster names, never UUIDs', () => {
  it('puts Unassigned first, then roster display names in order', () => {
    expect(
      assigneeDropdownOptions([
        { user_id: 'u-2', full_name: 'Bina' },
        { user_id: 'u-1', full_name: 'Aarav' },
      ])
    ).toEqual(['Unassigned', 'Bina', 'Aarav']);
  });

  it('falls back to Unnamed like the Workspace, dedupes repeats', () => {
    expect(
      assigneeDropdownOptions([
        { user_id: 'u-1', full_name: null },
        { user_id: 'u-2', full_name: '  ' },
        { user_id: 'u-3', full_name: 'Aarav' },
        { user_id: 'u-4', full_name: 'Aarav' },
      ])
    ).toEqual(['Unassigned', 'Unnamed', 'Aarav']);
  });

  it('never includes UUIDs, Clear, or Unknown', () => {
    const out = assigneeDropdownOptions([
      { user_id: 'u-1', full_name: 'Aarav' },
    ]);
    expect(out).toEqual(['Unassigned', 'Aarav']);
    for (const o of out) {
      expect(o).not.toMatch(/^[0-9a-f-]{36}$/i);
      expect(o).not.toBe('__clear__');
      expect(o).not.toBe('Unknown');
    }
  });
});

describe('canonicalBusinessOptions', () => {
  it('matches the Workspace canonical sets', () => {
    expect(canonicalBusinessOptions('type')).toEqual([...LEAD_TYPE_OPTIONS]);
    expect(canonicalBusinessOptions('stage')).toEqual([...STAGE_OPTIONS]);
    expect(canonicalBusinessOptions('callStatus')).toEqual([
      ...CALL_STATUS_OPTIONS,
    ]);
  });

  it('resolves stored business field names', () => {
    expect(businessFieldNames('type')).toEqual(['Lead Type']);
    expect(businessFieldNames('stage')).toEqual(['Stage']);
    expect(businessFieldNames('callStatus')).toEqual(['Call Status']);
  });
});
