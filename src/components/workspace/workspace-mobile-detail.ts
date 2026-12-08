'use client';

import type {
  AllMetaFieldDef,
  AllMetaViewRow,
} from '@/components/workspace/all-meta-leads-view';
import type { AssigneeMember } from '@/lib/flows/workspace-assignee';
import { isAssigneeField } from '@/lib/flows/workspace-assignee';
import {
  allRowField,
  businessFallback,
} from '@/components/workspace/all-meta-leads-view';
import {
  buildAllMetaUnionColumns,
  findUnionFieldDef,
} from '@/lib/workspace/all-meta-leads';
import {
  displayWorkspaceValue,
  isWorkspaceFieldType,
  type WorkspaceField,
} from '@/lib/flows/workspace-fields';
import {
  defaultBusinessValue,
  isLeadQualityField,
  isLeadTypeField,
  orderBusinessColumns,
} from '@/lib/flows/workspace-defaults';
import { resolveAssigneeDisplay } from '@/lib/flows/workspace-assignee';
import { getSelectChip, type SelectChip } from '@/lib/flows/workspace-select-chips';
import { isWorkspaceFollowupFieldName } from '@/lib/followups/workspace-link';
import {
  resolveFlowAnswers,
  type FlowTablePayload,
  type FlowTableRow,
} from '@/lib/flows/flow-tables';
import { resolveMetaHeaderDisplayLabel } from '@/lib/meta-lead-ads/header-labels';
import { formatColumnLabel } from '@/lib/flows/column-label';
import {
  formatDateTime,
  formatMetaYesNo,
} from '@/components/workspace/lead-recordings';
import type { WorkspaceRowPatch } from '@/components/workspace/travel-crm-action';

/** One editable field row, rendered through the shared CustomCell. */
export interface MobileFieldEditor {
  field: WorkspaceField;
  /** Overrides the row label (e.g. "Meta Event" for the Lead Quality field). */
  labelOverride?: string;
  stored: string | null;
  flowId: string;
  runId: string;
  canEdit: boolean;
  onSaved: (fieldId: string, runId: string, value: string | null) => void;
  members?: readonly AssigneeMember[];
  crmAllowedFlowIds?: string[] | null;
  onEditIntercept?: () => void;
  saveAssignee?: (raw: unknown) => Promise<string | null>;
}

export interface MobileSheetAnswer {
  question: string;
  answer: string;
}

export interface MobileLeadDetail {
  runId: string;
  /** 1-based position in the current list (sort/filter/page aware). */
  serialNumber: number | null;
  contactId: string | null;
  conversationId: string | null;
  name: string | null;
  phone: string | null;
  startedAt: string;
  originTableName: string | null;
  flowName: string | null;
  sourceLabel: string | null;
  stageDisplay: string | null;
  /**
   * Resolved chip for the stage (same resolver as the desktop
   * dropdown/table). Null → existing neutral blue pill, so unknown
   * or custom-unmapped stages render exactly as before.
   */
  stageChip: SelectChip | null;
  typeDisplay: string | null;
  callStatusDisplay: string | null;
  followUpStatusDisplay: string | null;
  nextFollowUpDisplay: string | null;
  assignedDisplay: string | null;
  formAnswersTitle: string;
  formAnswers: MobileSheetAnswer[];
  /** Business + custom fields in display order (CustomCell descriptors). */
  editors: MobileFieldEditor[];
  showTravelCrm: boolean;
  flowIdForActions: string | null;
  showMetaCrm: boolean;
  crmPreviewBump: number;
  metaDetailRows: Array<{
    label: string;
    value: string;
    mono?: boolean;
  }>;
  onWorkspaceSynced: (patch: WorkspaceRowPatch, runId: string) => void;
}

export interface MobileDetailInput {
  selected: unknown;
  /** 1-based position in the current list (sort/filter/page aware). */
  serialNumber: number | null;
  flowId: string | null;
  activeFlowName: string | null;
  payload: FlowTablePayload | null;
  allPayload: {
    rows: AllMetaViewRow[];
    customValues?: Record<string, Record<string, string | null>>;
    fieldsByFlow?: Record<string, AllMetaFieldDef[] | undefined>;
  } | null;
  customFieldsScoped: WorkspaceField[];
  headerLabels: Record<string, string>;
  valueOverrides: {
    key: string | null;
    map: Record<string, Record<string, string | null>>;
  };
  allRequestKey: string | null;
  stageFieldForFlow: WorkspaceField | null;
  storedCustomFor: (runId: string, field: WorkspaceField) => string | null;
  handleCustomSaved: (
    fieldId: string,
    runId: string,
    value: string | null
  ) => void;
  handleAllCustomSaved: (
    originFlowId: string,
    fieldId: string,
    runId: string,
    value: string | null
  ) => void;
  manualAssignMetaLead: (
    runId: string,
    raw: unknown,
    originFlowId?: string | null
  ) => Promise<string | null>;
  openFollowupForRow: (
    row: { runId: string; name: string | null; phone: string | null },
    fieldId: string,
    initialValue: string | null,
    originFlowId?: string | null
  ) => void;
  handleTravelCrmSynced: (patch: WorkspaceRowPatch, runId: string) => void;
  crmPreviewBump: number;
  isMetaTable: boolean;
  followupFieldId: string | null;
  leadReceivedField: WorkspaceField | null;
  teamMembers: readonly AssigneeMember[];
  crmAllowedFlowIds: string[] | null;
  canSendMessages: boolean;
  isAgent: boolean;
  canManageAssignments: boolean;
}

function nameMatches(field: { name: string }, target: string): boolean {
  return field.name.trim().toLowerCase() === target;
}

/**
 * Mobile UI-only exclusion for the Meta "phone number verified"
 * form answer (sales noise — the screenshot shows it as a trailing
 * "phone number verified / true" row). Matches the internal vars
 * key (`phone_number_verified`) plus the humanized question text
 * in any case/separator variation. Stored data, ingestion, and
 * verification logic are untouched — the bundle just omits it
 * from the displayed list (and its count).
 */
function isPhoneNumberVerifiedFormAnswer(answer: {
  key?: string | null;
  question: string;
}): boolean {
  const key = (answer.key ?? '').trim().toLowerCase().replace(/[-_]+/g, '_');
  if (key === 'phone_number_verified') return true;
  const q = (answer.question ?? '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return q === 'phone number verified';
}

function canEditCustomField(
  opts: Pick<
    MobileDetailInput,
    'canSendMessages' | 'isAgent' | 'isMetaTable' | 'canManageAssignments'
  >,
  f: WorkspaceField
): boolean {
  return (
    opts.canSendMessages &&
    !(
      opts.isAgent &&
      opts.isMetaTable &&
      isAssigneeField(f) &&
      !opts.canManageAssignments
    )
  );
}

function buildMetaDetailRows(metaDetails: unknown): Array<{
  label: string;
  value: string;
  mono?: boolean;
}> {
  const d = metaDetails as {
    metaLeadId?: string | null;
    formId?: string | null;
    adId?: string | null;
    adName?: string | null;
    campaignName?: string | null;
    isOrganic?: boolean | null;
    metaCreatedTime?: string | null;
    phoneNumberVerified?: string | null;
  } | null;
  if (!d) return [];
  const rows: Array<{ label: string; value: string; mono?: boolean }> = [];
  const verified = formatMetaYesNo(d.phoneNumberVerified);
  if (verified) rows.push({ label: 'Phone Number Verified', value: verified });
  if (d.metaLeadId?.trim())
    rows.push({
      label: 'Meta Lead ID',
      value: d.metaLeadId.trim(),
      mono: true,
    });
  if (d.formId?.trim())
    rows.push({ label: 'Form ID', value: d.formId.trim(), mono: true });
  if (d.adId?.trim())
    rows.push({ label: 'Ad ID', value: d.adId.trim(), mono: true });
  if (d.adName?.trim()) rows.push({ label: 'Ad Name', value: d.adName.trim() });
  if (d.campaignName?.trim())
    rows.push({ label: 'Campaign Name', value: d.campaignName.trim() });
  if (typeof d.isOrganic === 'boolean')
    rows.push({
      label: 'Organic Lead',
      value: d.isOrganic ? 'Yes' : 'No',
    });
  if (
    d.metaCreatedTime?.trim() &&
    !Number.isNaN(Date.parse(d.metaCreatedTime.trim()))
  )
    rows.push({
      label: 'Meta Lead Created At',
      value: formatDateTime(d.metaCreatedTime.trim()),
    });
  return rows;
}

/**
 * Bottom-sheet bundle for the selected lead (both table modes).
 * Mirrors the desktop drawer field-for-field: same stored-value
 * resolution, same CustomCell editors, same permissions, same
 * follow-up/assignment entry points — only the layout differs.
 * Lives outside the page so the page keeps exactly one inline
 * header-override resolver call site (in the desktop drawer).
 */
export function buildMobileLeadDetail(
  input: MobileDetailInput
): MobileLeadDetail | null {
  const {
    selected,
    serialNumber,
    flowId,
    activeFlowName,
    payload,
    allPayload,
    customFieldsScoped,
    headerLabels,
    valueOverrides,
    allRequestKey,
    stageFieldForFlow,
    storedCustomFor,
    handleCustomSaved,
    handleAllCustomSaved,
    manualAssignMetaLead,
    openFollowupForRow,
    handleTravelCrmSynced,
    crmPreviewBump,
    isMetaTable,
    followupFieldId,
    leadReceivedField,
    teamMembers,
    crmAllowedFlowIds,
    canSendMessages,
    isAgent,
    canManageAssignments,
  } = input;
  if (!selected) return null;
  const maybeOrigin = selected as unknown as { originFlowId?: unknown };
  const originFlowId =
    typeof maybeOrigin.originFlowId === 'string'
      ? maybeOrigin.originFlowId
      : null;
  const flowIdForActions = originFlowId ?? flowId;
  const row = selected as FlowTableRow;
  const allRow = selected as unknown as AllMetaViewRow;

  const canEditAll = (fieldName: string | null | undefined) =>
    canSendMessages &&
    !(
      isAgent &&
      isAssigneeField({ name: fieldName ?? '' }) &&
      !canManageAssignments
    );

  const buildFlowEditors = (): MobileFieldEditor[] => {
    const ordered = orderBusinessColumns(customFieldsScoped);
    return ordered.map((f) => {
      const stored = storedCustomFor(row.runId, f);
      return {
        field: f,
        // Desktop table heading for the Lead Quality field.
        ...(isLeadQualityField(f) ? { labelOverride: 'Meta Event' } : {}),
        // Desktop table heading for the Lead Type field ("Type").
        ...(isLeadTypeField(f) ? { labelOverride: formatColumnLabel(f.name) } : {}),
        stored,
        flowId: flowId ?? '',
        runId: row.runId,
        canEdit: canEditCustomField(input, f),
        onSaved: handleCustomSaved,
        members: teamMembers,
        crmAllowedFlowIds,
        onEditIntercept:
          isMetaTable && followupFieldId !== null && f.id === followupFieldId
            ? () =>
                openFollowupForRow(
                  { runId: row.runId, name: row.name, phone: row.phone },
                  f.id,
                  stored
                )
            : undefined,
        saveAssignee:
          isMetaTable && isAssigneeField(f)
            ? async (raw: unknown) => manualAssignMetaLead(row.runId, raw)
            : undefined,
      };
    });
  };

  const buildAllEditors = (): MobileFieldEditor[] => {
    const fieldsByFlow = allPayload?.fieldsByFlow ?? {};
    const overrides =
      valueOverrides.key === allRequestKey ? valueOverrides.map : {};
    const storedAll = allPayload?.customValues?.[allRow.runId] ?? {};
    const resolveStored = (fieldId: string | null, fallback: string | null) => {
      if (!fieldId) return fallback;
      const ov = overrides[allRow.runId] ?? {};
      if (fieldId in ov) return ov[fieldId] ?? null;
      if (fieldId in storedAll) return storedAll[fieldId] ?? fallback;
      return fallback;
    };
    const makeEditor = (
      field: WorkspaceField,
      stored: string | null,
      opts?: { labelOverride?: string },
    ): MobileFieldEditor => ({
      field,
      // Desktop All-view heading for the Lead Type field ("Type").
      ...(isLeadTypeField(field)
        ? { labelOverride: formatColumnLabel(field.name) }
        : {}),
      ...(opts?.labelOverride ? { labelOverride: opts.labelOverride } : {}),
      stored,
      flowId: allRow.flowId,
      runId: allRow.runId,
      canEdit: canEditAll(field.name),
      onSaved: (fieldId: string, runId: string, value: string | null) =>
        handleAllCustomSaved(allRow.flowId, fieldId, runId, value),
      members: teamMembers,
      crmAllowedFlowIds,
      onEditIntercept: isWorkspaceFollowupFieldName(field.name)
        ? () =>
            openFollowupForRow(
              {
                runId: allRow.runId,
                name: allRow.name,
                phone: allRow.phone,
              },
              field.id,
              stored,
              allRow.flowId
            )
        : undefined,
      saveAssignee: isAssigneeField(field)
        ? async (raw: unknown) =>
            manualAssignMetaLead(allRow.runId, raw, allRow.flowId)
        : undefined,
    });
    const asWorkspaceField = (def: {
      id: string;
      name: string;
      field_type: string;
      options?: string[] | null;
      default_value?: string | null;
    }): WorkspaceField | null => {
      if (!isWorkspaceFieldType(def.field_type)) return null;
      return {
        id: def.id,
        account_id: '',
        flow_id: allRow.flowId,
        name: def.name,
        field_type: def.field_type,
        position: 0,
        options: def.options ?? null,
        default_value: def.default_value ?? null,
        currency_code: null,
        created_at: '',
        updated_at: '',
      };
    };
    // Dedicated business columns first (same set and order as the
    // desktop All-view table): assigned, type, stage, call status
    // and follow-up (next follow-up with the Schedule dialog).
    const kinds = [
      'assignedTo',
      'type',
      'stage',
      'callStatus',
      'followUp',
    ] as const;
    const business: MobileFieldEditor[] = kinds.flatMap((kind) => {
      const field = allRowField(allRow, kind, fieldsByFlow);
      if (!field) return [];
      const realId =
        allRow.fieldIds[kind === 'followUp' ? 'nextFollowUp' : kind];
      const stored = resolveStored(realId, businessFallback(allRow, kind));
      return [makeEditor(field, stored)];
    });
    // Then every union custom column of this row's own table
    // (Follow-Up Status, No. of Calls Tried, Last Contact Date,
    // Customer Response, Next Action, Reason for Lost Lead, Final
    // Remark, Lead Quality "Meta Event", and any other custom
    // fields). Dedicated business columns above are skipped by the
    // union builder itself, so nothing renders twice. Mirrors the
    // desktop All-view table cell-for-cell (own flow def, stored
    // lookup, generic save path).
    const union: MobileFieldEditor[] = [];
    for (const unionCol of buildAllMetaUnionColumns(
      [{ flowId: allRow.flowId }],
      fieldsByFlow
    )) {
      const def = findUnionFieldDef(fieldsByFlow[allRow.flowId], unionCol);
      if (!def) continue;
      const field = asWorkspaceField(def);
      if (!field) continue;
      const stored = resolveStored(def.id, null);
      const editor = makeEditor(field, stored);
      if (isLeadQualityField(field)) {
        // Desktop All-view column heading for this field.
        editor.labelOverride = 'Meta Event';
      }
      union.push(editor);
    }
    return [...business, ...union];
  };

  if (originFlowId !== null) {
    const fieldsByFlow = allPayload?.fieldsByFlow ?? {};
    const assignedField = allRowField(allRow, 'assignedTo', fieldsByFlow);
    const assignedStored = (() => {
      if (!assignedField) return allRow.assignedTo;
      const realId = allRow.fieldIds.assignedTo;
      const overrides =
        valueOverrides.key === allRequestKey ? valueOverrides.map : {};
      const ov = overrides[allRow.runId] ?? {};
      const st = allPayload?.customValues?.[allRow.runId] ?? {};
      if (realId && realId in ov) return ov[realId] ?? null;
      if (realId && realId in st) return st[realId] ?? allRow.assignedTo;
      return allRow.assignedTo;
    })();
    const displayOf = (kind: 'type' | 'stage' | 'callStatus' | 'followUp') => {
      const field = allRowField(allRow, kind, fieldsByFlow);
      const stored =
        kind === 'type'
          ? allRow.type
          : kind === 'stage'
            ? allRow.stage
            : kind === 'callStatus'
              ? allRow.callStatus
              : allRow.nextFollowUp;
      if (!field) return stored;
      return (
        displayWorkspaceValue(field, stored) ?? defaultBusinessValue(field)
      );
    };
    // UI-only: hide the "phone number verified" form answer (sales
    // noise). Stored data untouched; count reflects the visible list.
    const visibleFormAnswers = allRow.formAnswers.filter(
      (a) => !isPhoneNumberVerifiedFormAnswer(a),
    );
    // Override-aware stage (same resolution as the editors above):
    // the header badge tracks the just-saved value immediately,
    // exactly like the desktop table cell.
    const stageField = allRowField(allRow, 'stage', fieldsByFlow);
    const stageStored = (() => {
      const realId = allRow.fieldIds.stage;
      const overrides =
        valueOverrides.key === allRequestKey ? valueOverrides.map : {};
      const ov = overrides[allRow.runId] ?? {};
      const st = allPayload?.customValues?.[allRow.runId] ?? {};
      if (realId && realId in ov) return ov[realId] ?? null;
      if (realId && realId in st) return st[realId] ?? allRow.stage;
      return allRow.stage;
    })();
    const stageShown = stageField
      ? (displayWorkspaceValue(stageField, stageStored) ??
        defaultBusinessValue(stageField))
      : stageStored;
    return {
      runId: allRow.runId,
      serialNumber,
      contactId: allRow.contactId,
      conversationId: allRow.conversationId,
      name: allRow.name,
      phone: allRow.phone,
      startedAt: allRow.startedAt,
      originTableName: allRow.tableName,
      flowName: allRow.flowName,
      sourceLabel: allRow.source,
      stageDisplay: stageShown,
      stageChip:
        stageField && stageShown
          ? getSelectChip(stageField.name, stageShown)
          : null,
      typeDisplay: displayOf('type'),
      callStatusDisplay: displayOf('callStatus'),
      followUpStatusDisplay: allRow.followUpStatus,
      nextFollowUpDisplay: displayOf('followUp'),
      assignedDisplay:
        resolveAssigneeDisplay(assignedStored, teamMembers) ??
        allRow.assignedTo ??
        'Unassigned',
      formAnswersTitle: 'Form Answers',
      // Source always trails the form answers (display-only copy;
      // stored answers and source data are untouched).
      formAnswers: [
        ...visibleFormAnswers.map((a) => ({
          question: a.question,
          answer: a.answer,
        })),
        { question: 'Source', answer: allRow.source ?? '—' },
      ],
      editors: buildAllEditors(),
      showTravelCrm: flowIdForActions !== null,
      flowIdForActions,
      showMetaCrm: flowIdForActions !== null,
      crmPreviewBump,
      metaDetailRows: buildMetaDetailRows(
        (
          allRow as unknown as {
            metaDetails?: unknown;
          }
        ).metaDetails
      ),
      onWorkspaceSynced: handleTravelCrmSynced,
    };
  }

  const display = payload
    ? resolveFlowAnswers(row.answers, payload.flowOverrides?.[row.runId])
    : {};
  const formAnswers = payload
    ? payload.columns
        .filter((c) => !c.system)
        .map((c) => ({
          key: c.key,
          question: resolveMetaHeaderDisplayLabel({
            flowKind: payload.meta.kind,
            column: c,
            labels: headerLabels,
            formatOriginal: formatColumnLabel,
          }),
          answer: display[c.key] ?? '—',
        }))
        // UI-only: hide the "phone number verified" form answer
        // (sales noise). Stored data untouched; count below reflects
        // the visible list.
        .filter((a) => !isPhoneNumberVerifiedFormAnswer(a))
        .map(({ question, answer }) => ({ question, answer }))
    : [];
  const leadReceivedDisplay = leadReceivedField
    ? (displayWorkspaceValue(
        leadReceivedField,
        storedCustomFor(row.runId, leadReceivedField)
      ) ?? null)
    : null;
  const typeField = customFieldsScoped.find((f) => isLeadTypeField(f)) ?? null;
  const callStatusField =
    customFieldsScoped.find((f) => nameMatches(f, 'Call Status')) ?? null;
  const followUpStatusField =
    customFieldsScoped.find((f) => nameMatches(f, 'Follow-Up Status')) ?? null;
  const nextFollowUpField =
    customFieldsScoped.find(
      (f) => f.field_type === 'datetime' && isWorkspaceFollowupFieldName(f.name)
    ) ?? null;
  const storedOf = (f: WorkspaceField | null) =>
    f ? storedCustomFor(row.runId, f) : null;
  const displayOf = (f: WorkspaceField | null, stored: string | null) =>
    f ? (displayWorkspaceValue(f, stored) ?? defaultBusinessValue(f)) : stored;
  const assigneeField =
    customFieldsScoped.find((f) => isAssigneeField(f)) ?? null;
  const assigneeStored = assigneeField
    ? storedCustomFor(row.runId, assigneeField)
    : null;
  // Same stored value feeds the label and the chip, so the header
  // badge tracks the just-saved stage immediately (override-aware).
  const flowStageStored = storedOf(stageFieldForFlow);
  const flowStageShown = displayOf(stageFieldForFlow, flowStageStored);
  return {
    runId: row.runId,
    serialNumber,
    contactId: row.contactId,
    conversationId: row.conversationId,
    name: row.name,
    phone: row.phone,
    startedAt: row.startedAt,
    originTableName: null,
    flowName: activeFlowName,
    sourceLabel: leadReceivedDisplay,
    stageDisplay: flowStageShown,
    stageChip:
      stageFieldForFlow && flowStageShown
        ? getSelectChip(stageFieldForFlow.name, flowStageShown)
        : null,
    typeDisplay: displayOf(typeField, storedOf(typeField)),
    callStatusDisplay: displayOf(callStatusField, storedOf(callStatusField)),
    followUpStatusDisplay: displayOf(
      followUpStatusField,
      storedOf(followUpStatusField)
    ),
    nextFollowUpDisplay: displayOf(
      nextFollowUpField,
      storedOf(nextFollowUpField)
    ),
    assignedDisplay:
      resolveAssigneeDisplay(assigneeStored, teamMembers) ?? 'Unassigned',
    formAnswersTitle: 'Form Answers',
    // Source always trails the form answers (display-only copy;
    // stored answers and source data are untouched).
    formAnswers: [
      ...formAnswers,
      { question: 'Source', answer: leadReceivedDisplay ?? '—' },
    ],
    editors: buildFlowEditors(),
    showTravelCrm: flowIdForActions !== null,
    flowIdForActions,
    showMetaCrm: isMetaTable && flowIdForActions !== null,
    crmPreviewBump,
    metaDetailRows:
      isMetaTable && (selected as FlowTableRow).metaDetails
        ? buildMetaDetailRows((selected as FlowTableRow).metaDetails)
        : [],
    onWorkspaceSynced: handleTravelCrmSynced,
  };
}
