'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { ArrowUp, ArrowDown, Loader2, Plus, Search, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { SettingsPanelHead } from './settings-panel-head';

const PRIORITY_LABELS: Record<string, string> = {
  overdue: 'Overdue Follow-ups',
  due: 'Due Follow-ups',
  new: 'New Leads',
  retry: 'Not Connected Retries',
};

const PRIORITY_DESCRIPTIONS: Record<string, string> = {
  overdue: 'Missed follow-ups go first — overdue promises are the hottest leads.',
  due: 'Follow-ups that are due now, in their scheduled order.',
  new: 'Fresh leads that have never been called yet.',
  retry: 'Not-connected attempts waiting for another try.',
};

// Human-readable labels. The underlying stored values never change.
const BULK_LABELS: Record<'workspace_only' | 'plus_only' | 'both', string> = {
  workspace_only: 'Workspace only',
  plus_only: 'Workspace Plus only',
  both: 'Both workspaces',
};

const FIELD_TYPE_LABELS: Record<string, string> = {
  short_text: 'Short text',
  long_text: 'Long text',
  number: 'Number',
  currency: 'Currency',
  dropdown: 'Dropdown',
  radio: 'Radio',
  checkbox: 'Checkbox',
  yes_no: 'Yes / No',
  date: 'Date',
  datetime: 'Date and time',
};

function fieldTypeLabel(t: string): string {
  return FIELD_TYPE_LABELS[t] ?? t.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

type PlusTab = 'access' | 'priority' | 'followup' | 'eligibility' | 'forms';

const TABS: Array<{ value: PlusTab; label: string }> = [
  { value: 'access', label: 'Team Access' },
  { value: 'priority', label: 'Calling Priority' },
  { value: 'followup', label: 'Follow-up Rules' },
  { value: 'eligibility', label: 'Lead Eligibility' },
  { value: 'forms', label: 'Call Form' },
];

export function PlusWorkspaceSettings() {
  const [tab, setTab] = useState<PlusTab>('access');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [priority, setPriority] = useState<string[]>(['overdue', 'due', 'new', 'retry']);
  const [rules, setRules] = useState({ in_progress_required: true, converted_required: false, lost_required: false });
  const [elig, setElig] = useState<{ flow_ids: string[] | null; since: string | null; include_all: boolean; auto_future: boolean }>({
    flow_ids: null,
    since: null,
    include_all: false,
    auto_future: true,
  });
  // Snapshot of the last saved settings (priority + rules + eligibility),
  // so the save footers can flag unsaved changes without changing
  // what is saved or when.
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  const [flows, setFlows] = useState<Array<{ id: string; name: string | null }>>([]);
  // Forms builder state
  const [forms, setForms] = useState<Array<{ id: string; flow_id: string | null; status: string }>>([]);
  const [selectedForm, setSelectedForm] = useState<string>('');
  const [fields, setFields] = useState<Array<{ id: string; field_key: string; label: string; field_type: string; required: boolean; position: number; options?: string[] | null; visibility?: { field?: string; equals?: string } | null }>>([]);
  const [newField, setNewField] = useState({ label: '', field_type: 'short_text', required: false, options: '', showIfKey: '', showIfValue: '' });
  const [previewOpen, setPreviewOpen] = useState(false);
  const [condOpen, setCondOpen] = useState<Set<string>>(new Set());
  const [addCondOpen, setAddCondOpen] = useState(false);
  // Feature Access state (reuses plus_workspace_feature_access + members-access API)
  const [accessMembers, setAccessMembers] = useState<Array<{ user_id: string; full_name: string | null; email: string | null; account_role: string; workspace_enabled: boolean; plus_enabled: boolean }>>([]);
  const [accessOriginal, setAccessOriginal] = useState<Map<string, { workspace_enabled: boolean; plus_enabled: boolean }>>(new Map());
  const [accessLoading, setAccessLoading] = useState(true);
  const [accessSaving, setAccessSaving] = useState(false);
  const [accessSearch, setAccessSearch] = useState('');
  const [bulkOption, setBulkOption] = useState<'workspace_only' | 'plus_only' | 'both'>('both');

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch('/api/plus-workspace/settings', { cache: 'no-store' }).then((r) => r.json().catch(() => null)),
      fetch('/api/flows', { cache: 'no-store' }).then((r) => r.json().catch(() => null)),
      fetch('/api/plus-workspace/forms', { cache: 'no-store' }).then((r) => r.json().catch(() => null)),
      fetch('/api/plus-workspace/members-access', { cache: 'no-store' }).then((r) => r.json().catch(() => null)),
    ])
      .then(([s, f, fo, am]) => {
        if (cancelled) return;
        if (s?.settings) {
          if (Array.isArray(s.settings.calling_priority)) setPriority(s.settings.calling_priority);
          if (s.settings.followup_rules) setRules(s.settings.followup_rules);
          if (s.settings.historical_eligibility) setElig(s.settings.historical_eligibility);
          setSavedSnapshot(
            JSON.stringify({
              priority: Array.isArray(s.settings.calling_priority) ? s.settings.calling_priority : ['overdue', 'due', 'new', 'retry'],
              rules: s.settings.followup_rules ?? { in_progress_required: true, converted_required: false, lost_required: false },
              elig: s.settings.historical_eligibility ?? { flow_ids: null, since: null, include_all: false, auto_future: true },
            }),
          );
        }
        if (f?.flows) setFlows(f.flows);
        if (fo?.forms) {
          setForms(fo.forms);
          const def = (fo.forms as Array<{ id: string; flow_id: string | null }>).find((x) => x.flow_id === null)?.id ?? '';
          if (def) {
            setSelectedForm(def);
            loadFields(def);
          }
        }
        if (am?.members) {
          const agents = (am.members as Array<{ user_id: string; full_name: string | null; email: string | null; account_role: string; workspace_enabled: boolean; plus_enabled: boolean }>).filter(
            (m) => m.account_role === 'agent'
          );
          setAccessMembers(agents);
          setAccessOriginal(new Map(agents.map((m) => [m.user_id, { workspace_enabled: m.workspace_enabled, plus_enabled: m.plus_enabled }])));
        }
        setAccessLoading(false);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function loadFields(formId: string) {
    const res = await fetch(`/api/plus-workspace/forms/${formId}`, { cache: 'no-store' });
    const json = (await res.json().catch(() => null)) as { fields?: typeof fields } | null;
    if (json?.fields) setFields(json.fields);
  }

  function move(i: number, dir: -1 | 1) {
    const j = i + dir;
    if (j < 0 || j >= priority.length) return;
    const next = [...priority];
    const [x] = next.splice(i, 1);
    next.splice(j, 0, x);
    setPriority(next);
  }

  // Feature Access helpers (reuse members-access API, no new tables/APIs)
  const accessDirty = accessMembers.some((m) => {
    const orig = accessOriginal.get(m.user_id);
    return !orig || orig.workspace_enabled !== m.workspace_enabled || orig.plus_enabled !== m.plus_enabled;
  });
  const filteredAccessMembers = accessMembers.filter((m) => {
    const q = accessSearch.trim().toLowerCase();
    if (!q) return true;
    return (m.full_name ?? '').toLowerCase().includes(q) || (m.email ?? '').toLowerCase().includes(q);
  });

  function applyBulkToAll() {
    const config =
      bulkOption === 'workspace_only'
        ? { workspace_enabled: true, plus_enabled: false }
        : bulkOption === 'plus_only'
          ? { workspace_enabled: false, plus_enabled: true }
          : { workspace_enabled: true, plus_enabled: true };
    setAccessMembers((prev) => prev.map((m) => ({ ...m, ...config })));
  }

  async function saveAccess() {
    const dirty = accessMembers.filter((m) => {
      const orig = accessOriginal.get(m.user_id);
      return !orig || orig.workspace_enabled !== m.workspace_enabled || orig.plus_enabled !== m.plus_enabled;
    });
    if (dirty.length === 0) {
      toast.success('Feature access is already up to date.');
      return;
    }
    setAccessSaving(true);
    try {
      // Reuse existing individual update logic (bulk API also available server-side).
      for (const m of dirty) {
        const res = await fetch('/api/plus-workspace/members-access', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: m.user_id, workspace_enabled: m.workspace_enabled, plus_enabled: m.plus_enabled }),
        });
        if (!res.ok) {
          const j = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(j?.error || `Could not save access for ${m.full_name || m.email || 'agent'}.`);
        }
      }
      setAccessOriginal(new Map(accessMembers.map((m) => [m.user_id, { workspace_enabled: m.workspace_enabled, plus_enabled: m.plus_enabled }])));
      toast.success(`Feature access saved for ${dirty.length} agent${dirty.length === 1 ? '' : 's'}.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save feature access.');
    } finally {
      setAccessSaving(false);
    }
  }

  const settingsDirty =
    savedSnapshot !== null &&
    savedSnapshot !== JSON.stringify({ priority, rules, elig });

  // Human-readable label for the selected form (the trigger shows the
  // raw id otherwise).
  const selectedFormLabel = (() => {
    const f = forms.find((x) => x.id === selectedForm);
    if (!f) return undefined;
    return (f.flow_id ? flows.find((x) => x.id === f.flow_id)?.name ?? f.flow_id : 'Default Form') + ` (${f.status})`;
  })();

  async function saveAll() {
    setSaving(true);
    try {
      const res = await fetch('/api/plus-workspace/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          calling_priority: priority,
          followup_rules: rules,
          historical_eligibility: elig,
        }),
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(j?.error || 'Could not save.');
      }
      setSavedSnapshot(JSON.stringify({ priority, rules, elig }));
      toast.success('Workspace Plus settings saved.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  }

  async function ensureDefaultForm() {
    const res = await fetch('/api/plus-workspace/forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flow_id: null }),
    });
    const json = (await res.json().catch(() => null)) as { form?: { id: string } } | null;
    if (json?.form) {
      setSelectedForm(json.form.id);
      void loadFields(json.form.id);
      const r = await fetch('/api/plus-workspace/forms', { cache: 'no-store' });
      const j = (await r.json().catch(() => null)) as { forms?: typeof forms } | null;
      if (j?.forms) setForms(j.forms);
    }
  }

  async function addField() {
    if (!selectedForm) {
      await ensureDefaultForm();
      return;
    }
    if (!newField.label.trim()) {
      toast.error('Field label is required.');
      return;
    }
    // No duplicate labels (case-insensitive) to keep snapshots stable
    if (fields.some((f) => f.label.trim().toLowerCase() === newField.label.trim().toLowerCase())) {
      toast.error('A field with this label already exists.');
      return;
    }
    const visibility =
      newField.showIfKey.trim() !== ''
        ? { field: newField.showIfKey.trim(), equals: newField.showIfValue.trim() }
        : null;
    // Validate conditional references existing field key
    if (visibility && !fields.some((f) => f.field_key === visibility.field)) {
      toast.error('Conditional field must reference an existing field key.');
      return;
    }
    const res = await fetch(`/api/plus-workspace/forms/${selectedForm}/fields`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: newField.label.trim(),
        field_type: newField.field_type,
        required: newField.required,
        options: ['dropdown', 'radio', 'checkbox'].includes(newField.field_type)
          ? newField.options.split('\n').map((s) => s.trim()).filter(Boolean)
          : null,
        visibility,
      }),
    });
    if (!res.ok) {
      const j = (await res.json().catch(() => null)) as { error?: string } | null;
      toast.error(j?.error || 'Could not add field.');
      return;
    }
    setNewField({ label: '', field_type: 'short_text', required: false, options: '', showIfKey: '', showIfValue: '' });
    await loadFields(selectedForm);
  }

  async function publish() {
    if (!selectedForm) return;
    const res = await fetch(`/api/plus-workspace/forms/${selectedForm}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'publish' }),
    });
    if (!res.ok) toast.error('Could not publish.');
    else toast.success('Form published. New calls will use it; history keeps old snapshots.');
  }

  function toggleCond(id: string) {
    setCondOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="size-6 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <SettingsPanelHead title="Workspace Plus" description="Independent calling workflow over existing Workspace leads. Sales activities stay separate." />

      {/* Section tabs — text only, one section visible at a time.
          All form state lives above, so switching tabs never loses
          unsaved changes. */}
      <nav aria-label="Workspace Plus sections" role="tablist" className="border-b border-border">
        <div className="flex gap-6 overflow-x-auto">
          {TABS.map((t) => {
            const active = tab === t.value;
            return (
              <button
                key={t.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(t.value)}
                className={`flex shrink-0 items-center gap-1.5 border-b-2 px-1 py-2.5 text-sm whitespace-nowrap transition-colors ${
                  active
                    ? 'border-primary font-medium text-primary'
                    : 'border-transparent text-muted-foreground hover:border-muted-foreground/30 hover:text-foreground'
                }`}
              >
                {t.label}
                {t.value === 'access' && accessDirty ? (
                  <span className="size-1.5 rounded-full bg-amber-500" aria-label="Unsaved access changes" />
                ) : null}
                {t.value !== 'access' && t.value !== 'forms' && settingsDirty ? (
                  <span className="size-1.5 rounded-full bg-amber-500" aria-label="Unsaved settings changes" />
                ) : null}
              </button>
            );
          })}
        </div>
      </nav>

      {tab === 'access' ? (
        <section aria-label="Team Access" className="space-y-4">
          <Card>
            <CardContent className="space-y-4 p-5">
              <div>
                <h3 className="font-semibold">Team Access</h3>
                <p className="mt-1 text-sm text-muted-foreground">Manage which workspaces your team members can access.</p>
              </div>

              <div className="flex flex-wrap items-end gap-2">
                <div className="w-56 max-w-full space-y-1.5">
                  <Label htmlFor="plus-access-bulk">Apply to all agents</Label>
                  <Select value={bulkOption} onValueChange={(v) => { if (v === 'workspace_only' || v === 'plus_only' || v === 'both') setBulkOption(v); }}>
                    <SelectTrigger id="plus-access-bulk"><SelectValue>{BULK_LABELS[bulkOption]}</SelectValue></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="workspace_only">Workspace only</SelectItem>
                      <SelectItem value="plus_only">Workspace Plus only</SelectItem>
                      <SelectItem value="both">Both workspaces</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <Button variant="outline" onClick={applyBulkToAll} disabled={accessLoading || accessMembers.length === 0}>
                  Apply to All
                </Button>
                <Button onClick={saveAccess} disabled={accessSaving || !accessDirty}>
                  {accessSaving ? (
                    <>
                      <Loader2 className="size-4 animate-spin" /> Saving…
                    </>
                  ) : (
                    <>Save Access{accessDirty ? ' *' : ''}</>
                  )}
                </Button>
              </div>

              <div className="relative max-w-md">
                <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  placeholder="Search agents by name or email"
                  value={accessSearch}
                  onChange={(e) => setAccessSearch(e.target.value)}
                  className="pl-9"
                  aria-label="Search agents by name or email"
                />
              </div>

              {accessLoading ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="size-5 animate-spin text-muted-foreground" />
                </div>
              ) : accessMembers.length === 0 ? (
                <p className="rounded-md border border-dashed border-border p-4 text-center text-sm text-muted-foreground">
                  No agents in this account yet. Invite agents from Team Members, then enable their workspace access here.
                </p>
              ) : filteredAccessMembers.length === 0 ? (
                <p className="rounded-md border border-dashed border-border p-4 text-center text-sm text-muted-foreground">
                  No agents match “{accessSearch.trim()}”.
                </p>
              ) : (
                <div className="overflow-x-auto rounded-md border border-border">
                  <table className="w-full min-w-[560px] text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/40 text-left">
                        <th scope="col" className="px-4 py-2.5 font-medium">Team Member</th>
                        <th scope="col" className="w-32 px-4 py-2.5 text-center font-medium">Workspace</th>
                        <th scope="col" className="w-36 px-4 py-2.5 text-center font-medium">Workspace Plus</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredAccessMembers.map((m) => (
                        <tr key={m.user_id} className="border-b border-border last:border-0">
                          <td className="px-4 py-2">
                            <p className="font-medium break-words">{m.full_name || 'Unnamed agent'}</p>
                            <p className="text-xs break-words text-muted-foreground">{m.email || '—'}</p>
                          </td>
                          <td className="px-4 py-2 text-center">
                            <Switch
                              checked={m.workspace_enabled}
                              onCheckedChange={(v) =>
                                setAccessMembers((prev) => prev.map((x) => (x.user_id === m.user_id ? { ...x, workspace_enabled: v } : x)))
                              }
                              aria-label={`Workspace access for ${m.full_name || m.email || 'agent'}`}
                            />
                          </td>
                          <td className="px-4 py-2 text-center">
                            <Switch
                              checked={m.plus_enabled}
                              onCheckedChange={(v) =>
                                setAccessMembers((prev) => prev.map((x) => (x.user_id === m.user_id ? { ...x, plus_enabled: v } : x)))
                              }
                              aria-label={`Workspace Plus access for ${m.full_name || m.email || 'agent'}`}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {accessDirty ? (
                <p className="text-xs text-amber-600 dark:text-amber-400">You have unsaved access changes. Click Save Access to apply them.</p>
              ) : null}
            </CardContent>
          </Card>
        </section>
      ) : null}

      {tab === 'priority' ? (
        <section aria-label="Calling Priority" className="space-y-4">
          <Card>
            <CardContent className="space-y-3 p-5">
              <div>
                <h3 className="font-semibold">Calling Priority</h3>
                <p className="mt-1 text-sm text-muted-foreground">Leads are selected according to the order below, from top to bottom.</p>
              </div>
              <ol className="space-y-2">
                {priority.map((p, i) => (
                  <li key={p} className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
                    <span className="min-w-0">
                      <span className="text-sm font-medium tabular-nums">{i + 1}. {PRIORITY_LABELS[p] ?? p}</span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">{PRIORITY_DESCRIPTIONS[p] ?? 'Custom priority bucket.'}</span>
                    </span>
                    <span className="flex shrink-0 gap-1">
                      <Button variant="ghost" size="sm" onClick={() => move(i, -1)} disabled={i === 0} aria-label={`Move ${PRIORITY_LABELS[p] ?? p} up`}>
                        <ArrowUp className="size-4" />
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => move(i, 1)} disabled={i === priority.length - 1} aria-label={`Move ${PRIORITY_LABELS[p] ?? p} down`}>
                        <ArrowDown className="size-4" />
                      </Button>
                    </span>
                  </li>
                ))}
              </ol>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => setPriority(['overdue', 'due', 'new', 'retry'])}>
                  Restore Defaults
                </Button>
                <SaveSettingsFooter saving={saving} dirty={settingsDirty} onSave={saveAll} />
              </div>
            </CardContent>
          </Card>
        </section>
      ) : null}

      {tab === 'followup' ? (
        <section aria-label="Follow-up Rules" className="space-y-4">
          <Card>
            <CardContent className="space-y-3 p-5">
              <div>
                <h3 className="font-semibold">Require a follow-up</h3>
                <p className="mt-1 text-sm text-muted-foreground">Choose the lead stages where agents must schedule a follow-up.</p>
              </div>
              {(
                [
                  ['in_progress_required', 'In Progress'],
                  ['converted_required', 'Converted'],
                  ['lost_required', 'Lost'],
                ] as const
              ).map(([k, label]) => (
                <label key={k} className="flex cursor-pointer items-center justify-between gap-3 rounded-md border border-border px-3 py-2.5">
                  <span className="text-sm">{label}</span>
                  <Switch checked={rules[k]} onCheckedChange={(v) => setRules((r) => ({ ...r, [k]: v }))} aria-label={`${label} requires a follow-up`} />
                </label>
              ))}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <SaveSettingsFooter saving={saving} dirty={settingsDirty} onSave={saveAll} />
              </div>
            </CardContent>
          </Card>
        </section>
      ) : null}

      {tab === 'eligibility' ? (
        <section aria-label="Lead Eligibility" className="space-y-4">
          <Card>
            <CardContent className="space-y-4 p-5">
              <div>
                <h3 className="font-semibold">Lead Eligibility</h3>
                <p className="mt-1 text-sm text-muted-foreground">Old leads stay out of the queue until you allow them. Future leads join automatically once received.</p>
              </div>
              <label className="flex cursor-pointer items-start gap-2.5 text-sm">
                <Checkbox checked={elig.include_all} onCheckedChange={(v) => setElig((e) => ({ ...e, include_all: v === true }))} className="mt-0.5" aria-label="Include existing leads" />
                <span>
                  <span className="font-medium">Include existing leads</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">Allow leads already in the workspace into the calling queue.</span>
                </span>
              </label>
              <div className="max-w-xs space-y-1.5">
                <Label>Leads received after (optional)</Label>
                <Input type="date" value={elig.since ? elig.since.slice(0, 10) : ''} onChange={(e) => setElig((x) => ({ ...x, since: e.target.value ? new Date(e.target.value).toISOString() : null }))} />
                <p className="text-xs text-muted-foreground">Only leads received on or after this date can enter the queue.</p>
              </div>
              <div className="space-y-1.5">
                <Label>Limit to campaigns (optional)</Label>
                <p className="text-xs text-muted-foreground">Leave empty for all campaigns. Each campaign is an existing Workspace table.</p>
                <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-border p-2">
                  {flows.length === 0 ? (
                    <p className="px-1 py-1 text-xs text-muted-foreground">No campaigns found.</p>
                  ) : (
                    flows.map((f) => (
                      <label key={f.id} className="flex cursor-pointer items-center gap-2.5 rounded px-1.5 py-1.5 text-sm hover:bg-muted/50">
                        <Checkbox
                          checked={elig.flow_ids?.includes(f.id) ?? false}
                          onCheckedChange={(v) => {
                            setElig((x) => {
                              const cur = new Set(x.flow_ids ?? []);
                              if (v === true) cur.add(f.id);
                              else cur.delete(f.id);
                              return { ...x, flow_ids: cur.size > 0 ? [...cur] : null };
                            });
                          }}
                          aria-label={`Include campaign ${f.name ?? f.id}`}
                        />
                        <span className="min-w-0 flex-1 truncate">{f.name ?? f.id}</span>
                      </label>
                    ))
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <SaveSettingsFooter saving={saving} dirty={settingsDirty} onSave={saveAll} />
              </div>
            </CardContent>
          </Card>
        </section>
      ) : null}

      {tab === 'forms' ? (
        <section aria-label="Call Form" className="space-y-4">
          <Card>
            <CardContent className="space-y-4 p-5">
              <div>
                <h3 className="font-semibold">Form selection</h3>
                <p className="mt-1 text-sm text-muted-foreground">Choose which form agents fill in after connected calls.</p>
              </div>
              <div className="max-w-md space-y-1.5">
                <Label>Apply form to</Label>
                <Select
                  value={selectedForm}
                  onValueChange={(v) => {
                    const next = typeof v === 'string' ? v : '';
                    setSelectedForm(next);
                    if (next) void loadFields(next);
                  }}
                >
                  <SelectTrigger><SelectValue placeholder="Select form">{selectedFormLabel}</SelectValue></SelectTrigger>
                  <SelectContent>
                    {forms.map((f) => (
                      <SelectItem key={f.id} value={f.id}>
                        {(f.flow_id ? flows.find((x) => x.id === f.flow_id)?.name ?? f.flow_id : 'Default Form') + ` (${f.status})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="space-y-3 p-5">
              <div>
                <h3 className="font-semibold">Existing questions</h3>
                <p className="mt-1 text-sm text-muted-foreground">Questions on the selected form, in the order agents see them.</p>
              </div>
              <div className="space-y-2">
                {fields.map((f, idx) => {
                  const open = condOpen.has(f.id);
                  return (
                    <div key={f.id} className="rounded-md border border-border px-3 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium">{f.label}</p>
                          <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                            <span>{fieldTypeLabel(f.field_type)}</span>
                            <span aria-hidden="true">·</span>
                            {f.required ? (
                              <Badge variant="outline" className="border-amber-500/40 text-amber-600 dark:text-amber-400">Required</Badge>
                            ) : (
                              <span>Optional</span>
                            )}
                            {f.position !== undefined ? <span aria-hidden="true">·</span> : null}
                            {f.position !== undefined ? <span>Order {f.position}</span> : null}
                          </p>
                        </div>
                        <div className="flex shrink-0 gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={idx === 0}
                            aria-label={`Move "${f.label}" up`}
                            onClick={async () => {
                              const prev = fields[idx - 1];
                              if (!prev) return;
                              await fetch(`/api/plus-workspace/forms/${selectedForm}/fields/${f.id}`, {
                                method: 'PUT',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ position: prev.position ?? idx - 1 }),
                              });
                              await fetch(`/api/plus-workspace/forms/${selectedForm}/fields/${prev.id}`, {
                                method: 'PUT',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ position: f.position ?? idx }),
                              });
                              await loadFields(selectedForm);
                            }}
                          >
                            ↑
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={idx === fields.length - 1}
                            aria-label={`Move "${f.label}" down`}
                            onClick={async () => {
                              const next = fields[idx + 1];
                              if (!next) return;
                              await fetch(`/api/plus-workspace/forms/${selectedForm}/fields/${f.id}`, {
                                method: 'PUT',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ position: next.position ?? idx + 1 }),
                              });
                              await fetch(`/api/plus-workspace/forms/${selectedForm}/fields/${next.id}`, {
                                method: 'PUT',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ position: f.position ?? idx }),
                              });
                              await loadFields(selectedForm);
                            }}
                          >
                            ↓
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={f.required ? `Mark "${f.label}" as optional` : `Mark "${f.label}" as required`}
                            title={f.required ? 'Mark as optional' : 'Mark as required'}
                            onClick={async () => {
                              await fetch(`/api/plus-workspace/forms/${selectedForm}/fields/${f.id}`, {
                                method: 'PUT',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ required: !f.required }),
                              });
                              await loadFields(selectedForm);
                            }}
                          >
                            {f.required ? 'Required' : 'Optional'}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={`Delete field "${f.label}"`}
                            onClick={async () => {
                              if (!confirm(`Archive field "${f.label}"? History is preserved.`)) return;
                              await fetch(`/api/plus-workspace/forms/${selectedForm}/fields/${f.id}`, { method: 'DELETE' });
                              await loadFields(selectedForm);
                            }}
                          >
                            <Trash2 className="size-4" />
                          </Button>
                        </div>
                      </div>
                      {f.visibility?.field ? (
                        <div className="mt-2 border-t border-border pt-2">
                          <button
                            type="button"
                            onClick={() => toggleCond(f.id)}
                            aria-expanded={open}
                            className="text-xs font-medium text-muted-foreground hover:text-foreground"
                          >
                            {open ? 'Hide conditional visibility' : 'Show conditional visibility'}
                          </button>
                          {open ? (
                            <p className="mt-1 rounded bg-muted/50 px-2 py-1.5 font-mono text-xs">
                              Shows only if <span className="font-semibold">{f.visibility.field}</span> equals “{f.visibility.equals}”
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
                {fields.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No fields yet. An empty published form is allowed (stage + follow-up only).</p>
                ) : null}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="space-y-3 p-5">
              <div>
                <h3 className="font-semibold">Add a question</h3>
                <p className="mt-1 text-sm text-muted-foreground">New questions are added to the selected form.</p>
              </div>
              <div className="grid max-w-md gap-2">
                <Input placeholder="Field label *" value={newField.label} onChange={(e) => setNewField((n) => ({ ...n, label: e.target.value }))} aria-label="New field label" />
                <Select value={newField.field_type} onValueChange={(v) => setNewField((n) => ({ ...n, field_type: typeof v === 'string' && v ? v : 'short_text' }))}>
                  <SelectTrigger aria-label="New field type"><SelectValue>{fieldTypeLabel(newField.field_type)}</SelectValue></SelectTrigger>
                  <SelectContent>
                    {['short_text', 'long_text', 'number', 'currency', 'dropdown', 'radio', 'checkbox', 'yes_no', 'date', 'datetime'].map((t) => (
                      <SelectItem key={t} value={t}>{fieldTypeLabel(t)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {['dropdown', 'radio', 'checkbox'].includes(newField.field_type) ? (
                  <Input placeholder="Options (one per line)" value={newField.options} onChange={(e) => setNewField((n) => ({ ...n, options: e.target.value }))} aria-label="New field options, one per line" />
                ) : null}
              </div>
              <div className="max-w-md rounded-md border border-border">
                <button
                  type="button"
                  onClick={() => setAddCondOpen((v) => !v)}
                  aria-expanded={addCondOpen}
                  className="flex w-full items-center justify-between px-3 py-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
                >
                  Conditional visibility
                  <span aria-hidden="true">{addCondOpen ? '−' : '+'}</span>
                </button>
                {addCondOpen ? (
                  <div className="grid gap-2 border-t border-border p-3 sm:grid-cols-2">
                    <Input placeholder="Show only if field key (optional)" value={newField.showIfKey} onChange={(e) => setNewField((n) => ({ ...n, showIfKey: e.target.value }))} aria-label="Conditional field key" />
                    <Input placeholder="Equals value (optional)" value={newField.showIfValue} onChange={(e) => setNewField((n) => ({ ...n, showIfValue: e.target.value }))} aria-label="Conditional equals value" />
                    <p className="text-xs text-muted-foreground sm:col-span-2">Conditional: use another field&apos;s key (e.g. customer_response) + value. Hidden required fields never block submit (server-validated).</p>
                  </div>
                ) : null}
              </div>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={newField.required} onCheckedChange={(v) => setNewField((n) => ({ ...n, required: v === true }))} />
                Required question
              </label>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={addField}>
                  <Plus className="size-4" /> Add Field
                </Button>
                <Button size="sm" variant="outline" onClick={ensureDefaultForm}>
                  New Default Form
                </Button>
                <Button size="sm" variant="outline" onClick={() => setPreviewOpen((v) => !v)}>
                  {previewOpen ? 'Hide Preview' : 'Preview'}
                </Button>
                <Button size="sm" variant="secondary" onClick={publish}>
                  Publish Form
                </Button>
              </div>
              {previewOpen ? (
                <div className="rounded-md border border-border bg-muted/30 p-3">
                  <p className="mb-2 text-sm font-medium">Agent preview (draft, no reservation, no customer effect)</p>
                  {fields.length === 0 ? (
                    <p className="text-sm text-muted-foreground">Empty form — agents see only stage + follow-up.</p>
                  ) : (
                    <div className="space-y-2">
                      {fields.map((f) => (
                        <div key={f.id} className="text-sm">
                          <span className="font-medium">{f.label}</span>
                          <span className="text-muted-foreground"> ({fieldTypeLabel(f.field_type)}{f.required ? ', required' : ''}{f.visibility?.field ? `, shows if ${f.visibility.field}=${f.visibility.equals}` : ''})</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}
            </CardContent>
          </Card>
        </section>
      ) : null}
    </div>
  );
}

function SaveSettingsFooter({ saving, dirty, onSave }: { saving: boolean; dirty: boolean; onSave: () => void }) {
  return (
    <>
      <Button onClick={onSave} disabled={saving || !dirty}>
        {saving ? (
          <>
            <Loader2 className="size-4 animate-spin" /> Saving…
          </>
        ) : (
          <>Save Settings{dirty ? ' *' : ''}</>
        )}
      </Button>
      {dirty ? (
        <p className="text-xs text-amber-600 dark:text-amber-400" role="status">You have unsaved changes.</p>
      ) : null}
    </>
  );
}
