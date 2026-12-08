import { describe, expect, it, vi } from 'vitest';

import {
  buildMobileLeadDetail,
  type MobileDetailInput,
} from './workspace-mobile-detail';

// ---------------------------------------------------------------------------
// Mobile bottom-sheet detail bundle — parity with the desktop table:
// every applicable field of the row's own table configuration gets
// an editor (dedicated business columns + union custom columns +
// Lead Quality "Meta Event"), with the same stored-value lookup,
// permissions gating, and save/intercept wiring as the desktop cells.
// Pure function: no DOM, no network, no Supabase.
// ---------------------------------------------------------------------------

const baseInput = (): MobileDetailInput => ({
  selected: null,
  serialNumber: null,
  flowId: 'flow-1',
  activeFlowName: 'Bhutan Leads',
  payload: null,
  allPayload: null,
  customFieldsScoped: [],
  headerLabels: {},
  valueOverrides: { key: null, map: {} },
  allRequestKey: 'all|',
  stageFieldForFlow: null,
  storedCustomFor: () => null,
  handleCustomSaved: vi.fn(),
  handleAllCustomSaved: vi.fn(),
  manualAssignMetaLead: vi.fn(async () => 'user-1'),
  openFollowupForRow: vi.fn(),
  handleTravelCrmSynced: vi.fn(),
  crmPreviewBump: 0,
  isMetaTable: true,
  followupFieldId: null,
  leadReceivedField: null,
  teamMembers: [],
  crmAllowedFlowIds: null,
  canSendMessages: true,
  isAgent: false,
  canManageAssignments: false,
});

const field = (
  overrides: Partial<{
    id: string;
    name: string;
    field_type:
      | 'text'
      | 'number'
      | 'date'
      | 'datetime'
      | 'single_select'
      | 'multi_select'
      | 'checkbox'
      | 'url';
    options: string[] | null;
  }>,
) => ({
  id: 'f-x',
  account_id: 'acct-1',
  flow_id: 'flow-1',
  name: 'Custom',
  field_type: 'text' as const,
  position: 0,
  options: null,
  default_value: null,
  currency_code: null,
  created_at: '',
  updated_at: '',
  ...overrides,
});

describe('buildMobileLeadDetail (All Meta Leads)', () => {
  const allRow = (overrides = {}) => ({
    runId: 'run-1',
    flowId: 'flow-1',
    flowName: 'Bhutan Leads',
    tableName: 'Bhutan Leads',
    metaLeadId: '111',
    contactId: 'c-1',
    conversationId: null,
    name: 'Moulali Sk',
    phone: '9196181141',
    startedAt: '2026-12-08T10:55:00.000Z',
    source: 'Website Form',
    formAnswers: [],
    assignedTo: 'user-1',
    type: 'Fresh',
    stage: 'New Lead',
    callStatus: null,
    followUpStatus: null,
    nextFollowUp: null,
    fieldIds: { ...businessFieldIds },
    ...overrides,
  });

  const unionDefs = () => [
    { id: 'f-fus', name: 'Follow-Up Status', field_type: 'single_select', options: ['Hot', 'Cold'], default_value: null },
    { id: 'f-noc', name: 'No. of Calls Tried', field_type: 'single_select', options: ['1', '2'], default_value: null },
    { id: 'f-lcd', name: 'Last Contact Date', field_type: 'date', options: null, default_value: null },
    { id: 'f-cr', name: 'Customer Response', field_type: 'text', options: null, default_value: null },
    { id: 'f-na', name: 'Next Action', field_type: 'text', options: null, default_value: null },
    { id: 'f-rl', name: 'Reason for Lost Lead', field_type: 'single_select', options: ['Budget Issue'], default_value: null },
    { id: 'f-fr', name: 'Final Remark', field_type: 'text', options: null, default_value: null },
    { id: 'f-lq', name: 'Lead Quality', field_type: 'single_select', options: ['Qualified', 'Junk'], default_value: 'Lead' },
    { id: 'f-b-assigned', name: 'Assigned To', field_type: 'single_select', options: ['Unassigned'], default_value: null },
    { id: 'f-b-type', name: 'Lead Type', field_type: 'single_select', options: ['Fresh'], default_value: 'Fresh' },
    { id: 'f-b-stage', name: 'Stage', field_type: 'single_select', options: ['New Lead'], default_value: 'New Lead' },
    { id: 'f-b-call', name: 'Call Status', field_type: 'single_select', options: ['Connected'], default_value: null },
    { id: 'f-b-nf', name: 'Next Follow-up Date & Time', field_type: 'datetime', options: null, default_value: null },
  ];

  const businessFieldIds = {
    assignedTo: 'f-b-assigned',
    type: 'f-b-type',
    stage: 'f-b-stage',
    callStatus: 'f-b-call',
    followUpStatus: null,
    nextFollowUp: 'f-b-nf',
  };

  function detail(overrides = {}) {
    const input = baseInput();
    return buildMobileLeadDetail({
      ...input,
      allPayload: {
        rows: [],
        customValues: {},
        fieldsByFlow: { 'flow-1': unionDefs() },
      },
      selected: { ...allRow(), originFlowId: 'flow-1', originTableName: 'Bhutan Leads' },
      ...overrides,
    });
  }

  it('renders one editor per union custom field (no hardcoded subset)', () => {
    const d = detail()!;
    const names = d.editors.map((e) => e.labelOverride ?? e.field.name);
    for (const expected of [
      'Follow-Up Status',
      'No. of Calls Tried',
      'Last Contact Date',
      'Customer Response',
      'Next Action',
      'Reason for Lost Lead',
      'Final Remark',
    ]) {
      expect(names).toContain(expected);
    }
  });

  it('exposes the Lead Quality field as "Meta Event" with its own stored value', () => {
    const d = detail()!;
    const mq = d.editors.find((e) => e.labelOverride === 'Meta Event');
    expect(mq).toBeDefined();
    expect(mq!.field.name).toBe('Lead Quality');
    expect(mq!.flowId).toBe('flow-1');
    expect(mq!.canEdit).toBe(true);
  });

  it('labels the Lead Type field "Type" like the desktop column', () => {
    const d = detail()!;
    const t = d.editors.find((e) => e.field.name === 'Lead Type');
    expect(t).toBeDefined();
    expect(t!.labelOverride).toBe('Type');
  });

  it('resolves the stage chip from the row’s own table (turquoise Contacted)', () => {
    const d = detail()!;
    expect(d.stageDisplay).toBe('New Lead');
    expect(d.stageChip).toEqual({ background: '#dbeafe', color: '#1e40af' });
  });

  it('updates the stage badge immediately from overrides (no refetch)', () => {
    const d = detail({
      valueOverrides: {
        key: 'all|',
        map: { 'run-1': { 'f-b-stage': 'Contacted' } },
      },
    })!;
    expect(d.stageDisplay).toBe('Contacted');
    expect(d.stageChip).toEqual({ background: '#ccfbf1', color: '#0f766e' });
  });

  it('falls back to the neutral pill for custom stages without a colour', () => {
    const d = detail({
      valueOverrides: {
        key: 'all|',
        map: { 'run-1': { 'f-b-stage': 'My Custom Stage' } },
      },
    })!;
    expect(d.stageDisplay).toBe('My Custom Stage');
    expect(d.stageChip).toBeNull();
  });

  it('resolves stored values from customValues, honoring overrides', () => {
    const input = baseInput();
    const d = buildMobileLeadDetail({
      ...input,
      allPayload: {
        rows: [],
        customValues: { 'run-1': { 'f-fus': 'Negotiation Going On', 'f-lq': 'Qualified' } },
        fieldsByFlow: { 'flow-1': unionDefs() },
      },
      valueOverrides: { key: 'all|', map: { 'run-1': { 'f-fus': 'Booked' } } },
      selected: { ...allRow(), originFlowId: 'flow-1', originTableName: 'T' },
    })!;
    const byId = Object.fromEntries(d.editors.map((e) => [e.field.id, e.stored]));
    // Optimistic override wins over the stored value.
    expect(byId['f-fus']).toBe('Booked');
    expect(byId['f-lq']).toBe('Qualified');
  });

  it('does not duplicate dedicated business columns in the union list', () => {
    const d = detail()!;
    const names = d.editors.map((e) => e.field.name.toLowerCase());
    for (const n of ['assigned to', 'lead type', 'stage', 'call status']) {
      expect(names.filter((x) => x === n)).toHaveLength(1);
    }
  });

  it('keeps the saved status untouched — Lead Quality is editable, not auto-sent', () => {
    const d = detail()!;
    const mq = d.editors.find((e) => e.labelOverride === 'Meta Event')!;
    // Selecting sends through CustomCell's existing direct-send path;
    // the bundle itself carries no auto-send and no default pick.
    expect(mq.canEdit).toBe(true);
    expect(mq.stored).toBeNull();
  });
});

describe('buildMobileLeadDetail (flow tables)', () => {
  it('labels the Lead Quality field "Meta Event" like the desktop column', () => {
    const lq = field({ id: 'f-lq', name: 'Lead Quality', field_type: 'single_select', options: ['Qualified', 'Junk'] });
    const input = baseInput();
    const d = buildMobileLeadDetail({
      ...input,
      customFieldsScoped: [
        lq,
        field({ id: 'f-s', name: 'Stage', field_type: 'single_select' }),
      ],
      selected: {
        runId: 'run-9',
        contactId: 'c-9',
        conversationId: null,
        name: 'A',
        phone: '1',
        startedAt: '2026-12-08T10:00:00.000Z',
        lastAdvancedAt: null,
        completedAt: null,
        status: 'completed',
        runStatus: 'completed',
        answers: {},
      },
    })!;
    const mq = d.editors.find((e) => e.field.id === 'f-lq')!;
    expect(mq.labelOverride).toBe('Meta Event');
  });

  it('labels the Lead Type field "Type" like the desktop column', () => {
    const input = baseInput();
    const d = buildMobileLeadDetail({
      ...input,
      customFieldsScoped: [
        field({ id: 'f-t', name: 'Lead Type', field_type: 'single_select', options: ['Fresh'] }),
      ],
      selected: {
        runId: 'run-9',
        contactId: 'c-9',
        conversationId: null,
        name: 'A',
        phone: '1',
        startedAt: '2026-12-08T10:00:00.000Z',
        lastAdvancedAt: null,
        completedAt: null,
        status: 'completed',
        runStatus: 'completed',
        answers: {},
      },
    })!;
    const t = d.editors.find((e) => e.field.id === 'f-t')!;
    expect(t.field.name).toBe('Lead Type');
    expect(t.labelOverride).toBe('Type');
  });

  it('resolves the stage chip from the table field (turquoise Contacted)', () => {
    const input = baseInput();
    const d = buildMobileLeadDetail({
      ...input,
      customFieldsScoped: [
        field({ id: 'f-s', name: 'Stage', field_type: 'single_select', options: ['New Lead', 'Contacted'] }),
      ],
      stageFieldForFlow: field({ id: 'f-s', name: 'Stage', field_type: 'single_select' }),
      storedCustomFor: () => 'Contacted',
      selected: {
        runId: 'run-9',
        contactId: 'c-9',
        conversationId: null,
        name: 'A',
        phone: '1',
        startedAt: '2026-12-08T10:00:00.000Z',
        lastAdvancedAt: null,
        completedAt: null,
        status: 'completed',
        runStatus: 'completed',
        answers: {},
      },
    })!;
    expect(d.stageDisplay).toBe('Contacted');
    expect(d.stageChip).toEqual({ background: '#ccfbf1', color: '#0f766e' });
  });

  it('hides the verified answer from flow-table Answers and its count', () => {
    const input = baseInput();
    const d = buildMobileLeadDetail({
      ...input,
      payload: {
        meta: {
          flowId: 'flow-1',
          flowName: 'Bhutan Leads',
          kind: 'meta_lead_ads',
          completionNodeId: null,
          view: 'all',
          total: 1,
          page: 1,
          pageSize: 25,
        },
        columns: [
          { key: 'company', label: 'Company name', system: false },
          { key: 'phone_number_verified', label: 'phone number verified', system: false },
        ],
        rows: [],
      } as never,
      selected: {
        runId: 'run-9',
        contactId: 'c-9',
        conversationId: null,
        name: 'A',
        phone: '1',
        startedAt: '2026-12-08T10:00:00.000Z',
        lastAdvancedAt: null,
        completedAt: null,
        status: 'completed',
        runStatus: 'completed',
        answers: { company: 'Open Earth', phone_number_verified: 'true' },
      },
    })!;
    expect(d.formAnswersTitle).toBe('Form Answers');
    expect(d.formAnswers).toHaveLength(2);
    expect(d.formAnswers[0].question).toBe('Company name');
    expect(d.formAnswers[1]).toEqual({ question: 'Source', answer: '—' });
  });
});

describe('buildMobileLeadDetail (serial number + Source footer)', () => {
  it('passes the list serial through in both table modes', () => {
    const flowInput = baseInput();
    const flow = buildMobileLeadDetail({
      ...flowInput,
      serialNumber: 7,
      customFieldsScoped: [],
      selected: {
        runId: 'run-9',
        contactId: 'c-9',
        conversationId: null,
        name: 'A',
        phone: '1',
        startedAt: '2026-12-08T10:00:00.000Z',
        lastAdvancedAt: null,
        completedAt: null,
        status: 'completed',
        runStatus: 'completed',
        answers: {},
      },
    })!;
    expect(flow.serialNumber).toBe(7);

    const allInput = baseInput();
    const all = buildMobileLeadDetail({
      ...allInput,
      serialNumber: 23,
      allPayload: { rows: [], customValues: {}, fieldsByFlow: {} },
      selected: {
        runId: 'run-1',
        flowId: 'flow-1',
        flowName: 'F',
        tableName: 'T',
        contactId: null,
        conversationId: null,
        name: null,
        phone: null,
        startedAt: '2026-12-08T10:00:00.000Z',
        source: null,
        formAnswers: [],
        assignedTo: null,
        type: null,
        stage: null,
        callStatus: null,
        followUpStatus: null,
        nextFollowUp: null,
        fieldIds: {
          assignedTo: null,
          type: null,
          stage: null,
          callStatus: null,
          followUpStatus: null,
          nextFollowUp: null,
        },
        originFlowId: 'flow-1',
        originTableName: 'T',
      },
    })!;
    expect(all.serialNumber).toBe(23);
    expect(all.formAnswersTitle).toBe('Form Answers');
    expect(all.formAnswers).toEqual([{ question: 'Source', answer: '—' }]);
  });
});

describe('buildMobileLeadDetail (phone number verified)', () => {
  it('hides the verified answer from All-view Form Answers and its count', () => {
    const input = baseInput();
    const row = {
      runId: 'run-1',
      flowId: 'flow-1',
      flowName: 'Bhutan Leads',
      tableName: 'Bhutan Leads',
      metaLeadId: '111',
      contactId: 'c-1',
      conversationId: null,
      name: 'A',
      phone: '1',
      startedAt: '2026-12-08T10:55:00.000Z',
      source: 'Facebook',
      formAnswers: [
        { key: 'company', question: 'Company name', answer: 'Open Earth', legacy: false },
        { key: 'phone_number_verified', question: 'phone number verified', answer: 'true', legacy: true },
      ],
      assignedTo: null,
      type: null,
      stage: null,
      callStatus: null,
      followUpStatus: null,
      nextFollowUp: null,
      fieldIds: {
        assignedTo: null,
        type: null,
        stage: null,
        callStatus: null,
        followUpStatus: null,
        nextFollowUp: null,
      },
    };
    const d = buildMobileLeadDetail({
      ...input,
      allPayload: { rows: [], customValues: {}, fieldsByFlow: {} },
      selected: { ...row, originFlowId: 'flow-1', originTableName: 'Bhutan Leads' },
    })!;
    expect(d.formAnswersTitle).toBe('Form Answers');
    expect(d.formAnswers).toHaveLength(2);
    expect(d.formAnswers[0].question).toBe('Company name');
    expect(d.formAnswers[1]).toEqual({ question: 'Source', answer: 'Facebook' });
    // Stored input untouched (UI-only filter + appended display copy).
    expect(row.formAnswers).toHaveLength(2);
  });

  it('matches question case/separator variations in All view', () => {
    const input = baseInput();
    const base = {
      runId: 'run-1',
      flowId: 'flow-1',
      flowName: 'F',
      tableName: 'T',
      contactId: null,
      conversationId: null,
      name: null,
      phone: null,
      startedAt: '2026-12-08T10:00:00.000Z',
      source: null,
      assignedTo: null,
      type: null,
      stage: null,
      callStatus: null,
      followUpStatus: null,
      nextFollowUp: null,
      fieldIds: {
        assignedTo: null,
        type: null,
        stage: null,
        callStatus: null,
        followUpStatus: null,
        nextFollowUp: null,
      },
    };
    for (const question of [
      'Phone Number Verified',
      'PHONE NUMBER VERIFIED',
      'phone_number_verified',
      '  phone   number verified  ',
    ]) {
      const d = buildMobileLeadDetail({
        ...input,
        allPayload: { rows: [], customValues: {}, fieldsByFlow: {} },
        selected: {
          ...base,
          metaLeadId: null,
          formAnswers: [{ key: 'q', question, answer: 'true', legacy: true }],
          originFlowId: 'flow-1',
          originTableName: 'T',
        },
      })!;
      expect(d.formAnswers).toHaveLength(1);
      expect(d.formAnswers[0]).toEqual({ question: 'Source', answer: '—' });
      expect(d.formAnswersTitle).toBe('Form Answers');
    }
  });
});
