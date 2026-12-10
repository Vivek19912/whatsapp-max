'use client';

import { useEffect, useState } from 'react';
import { Headset, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

interface Props {
  member: { user_id: string; full_name: string } | null;
  onClose: () => void;
}

export function PlusAccessDialog({ member, onClose }: Props) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [workspace, setWorkspace] = useState(true);
  const [plus, setPlus] = useState(false);

  useEffect(() => {
    if (!member) return;
    let cancelled = false;
    setLoading(true);
    fetch('/api/plus-workspace/members-access', { cache: 'no-store' })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as {
          members?: Array<{ user_id: string; workspace_enabled: boolean; plus_enabled: boolean }>;
        } | null;
        if (!cancelled) {
          const row = json?.members?.find((m) => m.user_id === member.user_id);
          if (row) {
            setWorkspace(row.workspace_enabled);
            setPlus(row.plus_enabled);
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [member]);

  async function save() {
    if (!member || saving) return;
    setSaving(true);
    try {
      const res = await fetch('/api/plus-workspace/members-access', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: member.user_id, workspace_enabled: workspace, plus_enabled: plus }),
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(j?.error || 'Could not save.');
      }
      toast.success(`Updated feature access for ${member.full_name || 'agent'}.`);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={member !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="border-border bg-popover sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Headset className="size-4 text-primary" /> Feature access — {member?.full_name || 'agent'}
          </DialogTitle>
          <DialogDescription>Choose which workspaces this agent can open. Hiding a menu is not security — APIs enforce it too.</DialogDescription>
        </DialogHeader>
        {loading ? (
          <div className="flex justify-center py-6"><Loader2 className="size-5 animate-spin" /></div>
        ) : (
          <div className="space-y-3 py-2">
            <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3">
              <Checkbox checked={workspace} onCheckedChange={(v) => setWorkspace(v === true)} />
              <span><span className="text-sm font-medium">Workspace</span><span className="mt-0.5 block text-xs text-muted-foreground">Existing sales tables and dispositions.</span></span>
            </label>
            <label className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3">
              <Checkbox checked={plus} onCheckedChange={(v) => setPlus(v === true)} />
              <span><span className="text-sm font-medium">Plus Workspace</span><span className="mt-0.5 block text-xs text-muted-foreground">Independent calling queue and dispositions.</span></span>
            </label>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={save} disabled={loading || saving}>
            {saving ? (<><Loader2 className="size-4 animate-spin" /> Saving…</>) : 'Save access'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
