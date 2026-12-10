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
import { SettingsPanelHead } from './settings-panel-head';

const PRIORITY_LABELS: Record<string, string> = {
  overdue: 'Overdue Follow-ups',
  due: 'Due Follow-ups',
  new: 'New Leads',
  retry: 'Not Connected Retries',
};

export function PlusWorkspaceSettings() {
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
  const [flows, setFlows] = useState<Array<{ id: string; name: string | null }>>([]);
  // Forms builder state
  const [forms, setForms] = useState<Array<{ id: string; flow_id: string | null; status: string }>>([]);
  const [selectedForm, setSelectedForm] = useState<string>('');
  const [fields, setFields] = useState<Array<{ id: string; field_key: string; label: string; field_type: string; required: boolean; position: number; options?: string[] | null; visibility?: { field?: string; equals?: string } | null }>>([]);
  const [newField, setNewField] = useState({ label: '', field_type: 'short_text', required: false, options: '', showIfKey: '', showIfValue: '' });
  const [previewOpen, setPreviewOpen] = useState(false);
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
      toast.success('Plus Workspace settings saved.');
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

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="size-6 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <SettingsPanelHead title="Plus Workspace" description="Independent calling workflow over existing Workspace leads. Sales activities stay separate." />

      {/* Feature Access */}
      <Card>
        <CardContent className="space-y-4 p-5">
          <div>
            <h3 className="font-semibold">Feature Access</h3>
            <p className="mt-1 text-sm text-muted-foreground">Manage which workspaces your team members can access.</p>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="grid flex-1 gap-2 sm:grid-cols-[1fr_auto_auto] sm:items-end">
              <div className="space-y-1.5">
                <Label htmlFor="plus-access-bulk">Apply to all agents</Label>
                <Select value={bulkOption} onValueChange={(v) => { if (v === 'workspace_only' || v === 'plus_only' || v === 'both') setBulkOption(v); }}>
                  <SelectTrigger id="plus-access-bulk"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="workspace_only">Workspace only</SelectItem>
                    <SelectItem value="plus_only">Plus Workspace only</SelectItem>
                    <SelectItem value="both">Both Workspaces</SelectItem>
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
          </div>

          <div className="relative">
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
                    <th scope="col" className="px-4 py-2.5 text-center font-medium">Workspace</th>
                    <th scope="col" className="px-4 py-2.5 text-center font-medium">Plus Workspace</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredAccessMembers.map((m) => (
                    <tr key={m.user_id} className="border-b border-border last:border-0">
                      <td className="px-4 py-2.5">
                        <p className="font-medium break-words">{m.full_name || 'Unnamed agent'}</p>
                        <p className="text-xs break-words text-muted-foreground">{m.email || '—'}</p>
                      </td>
                      <td className="px-4 py-2.5 text-center">
                        <Checkbox
                          checked={m.workspace_enabled}
                          onCheckedChange={(v) =>
                            setAccessMembers((prev) => prev.map((x) => (x.user_id === m.user_id ? { ...x, workspace_enabled: v === true } : x)))
                          }
                          aria-label={`Workspace access for ${m.full_name || m.email || 'agent'}`}
                        />
                      </td>
                      <td className="px-4 py-2.5 text-center">
                        <Checkbox
                          checked={m.plus_enabled}
                          onCheckedChange={(v) =>
                            setAccessMembers((prev) => prev.map((x) => (x.user_id === m.user_id ? { ...x, plus_enabled: v === true } : x)))
                          }
                          aria-label={`Plus Workspace access for ${m.full_name || m.email || 'agent'}`}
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

      {/* Calling Priority */}
      <Card>
        <CardContent className="space-y-3 p-5">
          <h3 className="font-semibold">Calling Priority</h3>
          <p className="text-sm text-muted-foreground">Leads are selected according to the order below.</p>
          <ol className="space-y-2">
            {priority.map((p, i) => (
              <li key={p} className="flex items-center justify-between rounded-md border border-border px-3 py-2">
                <span className="text-sm">
                  {i + 1}. {PRIORITY_LABELS[p] ?? p}
                </span>
                <span className="flex gap-1">
                  <Button variant="ghost" size="sm" onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move up">
                    <ArrowUp className="size-4" />
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => move(i, 1)} disabled={i === priority.length - 1} aria-label="Move down">
                    <ArrowDown className="size-4" />
                  </Button>
                </span>
              </li>
            ))}
          </ol>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => setPriority(['overdue', 'due', 'new', 'retry'])}>
              Restore Defaults
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Follow-up Rules */}
      <Card>
        <CardContent className="space-y-3 p-5">
          <h3 className="font-semibold">Follow-up Rules</h3>
          <p className="text-sm text-muted-foreground">Configure which lead stages require a follow-up.</p>
          {(
            [
              ['in_progress_required', 'In Progress'],
              ['converted_required', 'Converted'],
              ['lost_required', 'Lost'],
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="flex cursor-pointer items-center justify-between rounded-md border border-border p-3">
              <span className="text-sm">{label}</span>
              <Checkbox checked={rules[k]} onCheckedChange={(v) => setRules((r) => ({ ...r, [k]: v === true }))} />
            </label>
          ))}
        </CardContent>
      </Card>

      {/* Historical Eligibility */}
      <Card>
        <CardContent className="space-y-3 p-5">
          <h3 className="font-semibold">Historical Lead Eligibility</h3>
          <p className="text-sm text-muted-foreground">Old leads stay out of the queue until you allow them. Future leads are automatic.</p>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={elig.include_all} onCheckedChange={(v) => setElig((e) => ({ ...e, include_all: v === true }))} />
            Include all existing leads
          </label>
          <div className="space-y-1.5">
            <Label>Leads received after (optional)</Label>
            <Input type="date" value={elig.since ? elig.since.slice(0, 10) : ''} onChange={(e) => setElig((x) => ({ ...x, since: e.target.value ? new Date(e.target.value).toISOString() : null }))} />
          </div>
          <div className="space-y-1.5">
            <Label>Limit to campaigns (optional)</Label>
            <p className="text-xs text-muted-foreground">Leave empty for all campaigns. Campaigns = existing Workspace tables.</p>
            <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-border p-2">
              {flows.map((f) => (
                <label key={f.id} className="flex items-center gap-2 text-sm">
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
                  />
                  {f.name ?? f.id}
                </label>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Connected Call Form */}
      <Card>
        <CardContent className="space-y-3 p-5">
          <h3 className="font-semibold">Connected Call Form</h3>
          <p className="text-sm text-muted-foreground">Configure the questions agents answer after connected calls.</p>
          <div className="space-y-1.5">
            <Label>Apply form to</Label>
            <Select
              value={selectedForm}
              onValueChange={(v) => {
                const next = typeof v === 'string' ? v : '';
                setSelectedForm(next);
                if (next) void loadFields(next);
              }}
            >
              <SelectTrigger><SelectValue placeholder="Select form" /></SelectTrigger>
              <SelectContent>
                {forms.map((f) => (
                  <SelectItem key={f.id} value={f.id}>
                    {(f.flow_id ? flows.find((x) => x.id === f.flow_id)?.name ?? f.flow_id : 'Default Form') + ` (${f.status})`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            {fields.map((f, idx) => (
              <div key={f.id} className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{f.label}</p>
                  <p className="text-xs text-muted-foreground">{f.field_type} · {f.required ? 'Required' : 'Optional'}{f.position !== undefined ? ` · order ${f.position}` : ''}</p>
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={idx === 0}
                    aria-label="Move up"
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
                    aria-label="Move down"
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
                    aria-label="Toggle required"
                    title="Toggle required"
                    onClick={async () => {
                      await fetch(`/api/plus-workspace/forms/${selectedForm}/fields/${f.id}`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ required: !f.required }),
                      });
                      await loadFields(selectedForm);
                    }}
                  >
                    {f.required ? 'Req' : 'Opt'}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label="Delete field"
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
            ))}
            {fields.length === 0 ? (
              <p className="text-sm text-muted-foreground">No fields yet. An empty published form is allowed (stage + follow-up only).</p>
            ) : null}
          </div>
          <div className="grid gap-2 rounded-md border border-dashed border-border p-3">
            <Label>Add field</Label>
            <Input placeholder="Field label *" value={newField.label} onChange={(e) => setNewField((n) => ({ ...n, label: e.target.value }))} />
            <Select value={newField.field_type} onValueChange={(v) => setNewField((n) => ({ ...n, field_type: typeof v === 'string' && v ? v : 'short_text' }))}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {['short_text', 'long_text', 'number', 'currency', 'dropdown', 'radio', 'checkbox', 'yes_no', 'date', 'datetime'].map((t) => (
                  <SelectItem key={t} value={t}>{t}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {['dropdown', 'radio', 'checkbox'].includes(newField.field_type) ? (
              <Input placeholder="Options (one per line)" value={newField.options} onChange={(e) => setNewField((n) => ({ ...n, options: e.target.value }))} />
            ) : null}
            <div className="grid gap-2 sm:grid-cols-2">
              <Input placeholder="Show only if field key (optional)" value={newField.showIfKey} onChange={(e) => setNewField((n) => ({ ...n, showIfKey: e.target.value }))} />
              <Input placeholder="Equals value (optional)" value={newField.showIfValue} onChange={(e) => setNewField((n) => ({ ...n, showIfValue: e.target.value }))} />
            </div>
            <p className="text-xs text-muted-foreground">Conditional: use another field&apos;s key (e.g. customer_response) + value. Hidden required fields never block submit (server-validated).</p>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={newField.required} onCheckedChange={(v) => setNewField((n) => ({ ...n, required: v === true }))} />
              Required field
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
                        <span className="text-muted-foreground"> ({f.field_type}{f.required ? ', required' : ''}{f.visibility?.field ? `, shows if ${f.visibility.field}=${f.visibility.equals}` : ''})</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <div className="flex justify-end">
        <Button onClick={saveAll} disabled={saving}>
          {saving ? (
            <>
              <Loader2 className="size-4 animate-spin" /> Saving…
            </>
          ) : (
            'Save Settings'
          )}
        </Button>
      </div>
    </div>
  );
}
