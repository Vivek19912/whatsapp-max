'use client';

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import {
  ArrowLeft,
  ChevronDown,
  Plus,
  Trash2,
  GripVertical,
  MessageSquare,
  FileText,
  Image as ImageIcon,
  Paperclip,
  Upload,
  Loader2,
  X,
  Tag,
  TagIcon,
  UserCheck,
  Users,
  PencilLine,
  Briefcase,
  Hourglass,
  GitBranch,
  Webhook,
  CircleSlash,
  Zap,
  ArrowDown,
  ArrowUp,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type {
  AccountMember,
  AssignPerson,
  AutomationStepType,
  AutomationTriggerType,
  CustomField,
  KeywordMatchTriggerConfig,
  MessageTemplate,
  SendMediaRotationMessage,
  SendMediaRotationScope,
  SendMediaSelectionMode,
  Tag as TagRecord,
} from '@/types';
import { createClient } from '@/lib/supabase/client';
import {
  uploadAccountMedia,
  MEDIA_MAX_BYTES,
} from '@/lib/storage/upload-media';
import { normalizeSupabaseStorageUrl } from '@/lib/supabase/storage-host';
import { cn } from '@/lib/utils';

// ------------------------------------------------------------
// Types (builder-local — mirror the flattened rows we POST)
// ------------------------------------------------------------

export interface BuilderStep {
  /** Client id; the API assigns real UUIDs server-side. */
  cid: string;
  step_type: AutomationStepType;
  step_config: Record<string, unknown>;
  branches?: { yes: BuilderStep[]; no: BuilderStep[] };
}

export interface BuilderInitial {
  id?: string;
  name: string;
  description: string;
  trigger_type: AutomationTriggerType;
  trigger_config: Record<string, unknown>;
  is_active: boolean;
  steps: BuilderStep[];
}

// ------------------------------------------------------------
// Step metadata — one source of truth for icon + label + border color
// ------------------------------------------------------------

interface StepMeta {
  label: string;
  icon: typeof Zap;
  /** Left-border accent color per spec. */
  border: string;
}

const STEP_META: Record<AutomationStepType, StepMeta> = {
  send_message: {
    label: 'Send Message',
    icon: MessageSquare,
    border: 'border-l-primary',
  },
  send_template: {
    label: 'Send Template',
    icon: FileText,
    border: 'border-l-primary',
  },
  send_media: {
    label: 'Send Media',
    icon: ImageIcon,
    border: 'border-l-primary',
  },
  add_tag: { label: 'Add Tag', icon: Tag, border: 'border-l-primary' },
  remove_tag: {
    label: 'Remove Tag',
    icon: TagIcon,
    border: 'border-l-primary',
  },
  assign_conversation: {
    label: 'Assign Conversation',
    icon: UserCheck,
    border: 'border-l-primary',
  },
  assign_person: {
    label: 'Assign Person',
    icon: Users,
    border: 'border-l-primary',
  },
  update_contact_field: {
    label: 'Update Contact Field',
    icon: PencilLine,
    border: 'border-l-primary',
  },
  create_deal: {
    label: 'Create Deal',
    icon: Briefcase,
    border: 'border-l-primary',
  },
  wait: { label: 'Wait', icon: Hourglass, border: 'border-l-border' },
  condition: {
    label: 'Condition (If/Else)',
    icon: GitBranch,
    border: 'border-l-amber-500',
  },
  send_webhook: {
    label: 'Send Webhook',
    icon: Webhook,
    border: 'border-l-primary',
  },
  close_conversation: {
    label: 'Close Conversation',
    icon: CircleSlash,
    border: 'border-l-primary',
  },
};

const ADDABLE_STEPS: AutomationStepType[] = [
  'send_message',
  'send_template',
  'send_media',
  'add_tag',
  'remove_tag',
  'assign_conversation',
  'assign_person',
  'update_contact_field',
  'create_deal',
  'wait',
  'condition',
  'send_webhook',
  'close_conversation',
];

const TRIGGER_OPTIONS: {
  value: AutomationTriggerType;
  label: string;
  hint: string;
}[] = [
  {
    value: 'new_message_received',
    label: 'New Message Received',
    hint: 'Any incoming message',
  },
  {
    value: 'first_inbound_message',
    label: 'First Message from Contact',
    hint: 'First time this contact ever messages you (works for manually-added contacts too)',
  },
  {
    value: 'keyword_match',
    label: 'Keyword Match',
    hint: 'Message contains specific keyword(s)',
  },
  {
    value: 'new_contact_created',
    label: 'New Contact Created',
    hint: 'When a contact is auto-created from an incoming message',
  },
  {
    value: 'conversation_assigned',
    label: 'Conversation Assigned',
    hint: 'When assigned to an agent',
  },
  {
    value: 'tag_added',
    label: 'Tag Added',
    hint: 'When a tag is added to a contact',
  },
  { value: 'time_based', label: 'Time-Based', hint: 'On a recurring schedule' },
];

function cid(): string {
  return (
    'c_' +
    (typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2) + Date.now().toString(36))
  );
}

function blankConfig(type: AutomationStepType): Record<string, unknown> {
  switch (type) {
    case 'send_message':
      return { text: '' };
    case 'send_template':
      return { template_name: '', language: 'en_US' };
    case 'send_media':
      return { media_type: 'image', media_url: '', caption: '', filename: '' };
    case 'add_tag':
    case 'remove_tag':
      return { tag_id: '' };
    case 'assign_conversation':
      return { mode: 'round_robin' };
    case 'assign_person':
      return {
        assignment_key: cid(),
        persons: [
          {
            name: '',
            percentage: 100,
            message_type: 'text',
            message: '',
            tag_id: '',
          },
        ],
      };
    case 'update_contact_field':
      return { field: 'name', value: '' };
    case 'create_deal':
      return { pipeline_id: '', stage_id: '', title: '', value: 0 };
    case 'wait':
      return { amount: 1, unit: 'hours' };
    case 'condition':
      return { subject: 'tag_presence', operand: '', value: '' };
    case 'send_webhook':
      return { url: '', headers: {}, body_template: '' };
    case 'close_conversation':
      return {};
    default:
      return {};
  }
}

// ------------------------------------------------------------
// Account resources (tags, members, approved templates, pipelines)
//
// Loaded once at the builder root and shared via context so the
// tag / agent / template pickers below can offer existing resources
// by name instead of asking the user to paste raw UUIDs. Every picker
// falls back to a raw input when its list is empty (fresh account or
// an older deployment), so an automation is always authorable.
// ------------------------------------------------------------

interface AutomationResources {
  tags: TagRecord[];
  members: AccountMember[];
  templates: MessageTemplate[];
  customFields: CustomField[];
  pipelines: PipelineOption[];
  stages: PipelineStageOption[];
}

interface PipelineOption {
  id: string;
  name: string;
}

interface PipelineStageOption {
  id: string;
  name: string;
  pipeline_id: string;
  position: number;
}

const ResourcesContext = createContext<AutomationResources>({
  tags: [],
  members: [],
  templates: [],
  customFields: [],
  pipelines: [],
  stages: [],
});

function useResources(): AutomationResources {
  return useContext(ResourcesContext);
}

function ResourcesProvider({ children }: { children: ReactNode }) {
  const [tags, setTags] = useState<TagRecord[]>([]);
  const [members, setMembers] = useState<AccountMember[]>([]);
  const [templates, setTemplates] = useState<MessageTemplate[]>([]);
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [pipelines, setPipelines] = useState<PipelineOption[]>([]);
  const [stages, setStages] = useState<PipelineStageOption[]>([]);

  useEffect(() => {
    let cancelled = false;
    const supabase = createClient();

    // Tags, templates and custom fields come straight from the DB — RLS
    // scopes them to the caller's account. Only APPROVED templates can
    // actually be sent (anything else 400s at send time), matching the
    // broadcast picker.
    void (async () => {
      const [tagsRes, templatesRes, customFieldsRes, pipelinesRes, stagesRes] =
        await Promise.all([
          supabase.from('tags').select('*').order('name'),
          supabase
            .from('message_templates')
            .select('*')
            .eq('status', 'APPROVED')
            .order('name'),
          supabase.from('custom_fields').select('*').order('field_name'),
          supabase.from('pipelines').select('id, name').order('name'),
          supabase
            .from('pipeline_stages')
            .select('id, name, pipeline_id, position')
            .order('position'),
        ]);
      if (cancelled) return;
      setTags((tagsRes.data as TagRecord[] | null) ?? []);
      setTemplates((templatesRes.data as MessageTemplate[] | null) ?? []);
      setCustomFields((customFieldsRes.data as CustomField[] | null) ?? []);
      setPipelines((pipelinesRes.data as PipelineOption[] | null) ?? []);
      setStages((stagesRes.data as PipelineStageOption[] | null) ?? []);
    })();

    // Members go through the API so we inherit its email-visibility
    // rules (agents/viewers don't see emails). Unreachable on older
    // deployments → pickers fall back to a raw agent-id input.
    void (async () => {
      try {
        const res = await fetch('/api/account/members', { cache: 'no-store' });
        if (!res.ok) return;
        const json = (await res.json()) as { members?: AccountMember[] };
        if (!cancelled) setMembers(json.members ?? []);
      } catch {
        // Members endpoint absent — caller falls back to raw input.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <ResourcesContext.Provider
      value={{ tags, members, templates, customFields, pipelines, stages }}
    >
      {children}
    </ResourcesContext.Provider>
  );
}

const SELECT_CLASS =
  'w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm text-foreground focus:border-primary focus:outline-none';

/** Tag dropdown by name + color, storing the tag's id. Falls back to a
 *  raw id input when no tags exist yet. */
function TagSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  const { tags } = useResources();
  if (tags.length === 0) {
    return (
      <Input
        placeholder="Tag id"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="bg-muted text-foreground"
      />
    );
  }
  const selected = tags.find((t) => t.id === value);
  return (
    <div className="flex items-center gap-2">
      <span
        className="border-border h-3 w-3 shrink-0 rounded-full border"
        style={{ backgroundColor: selected?.color ?? 'transparent' }}
        aria-hidden
      />
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={SELECT_CLASS}
      >
        <option value="">Select a tag…</option>
        {tags.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
        {/* Preserve a saved tag that's since been deleted so editing an
            existing automation doesn't silently drop it. */}
        {value && !selected && (
          <option value={value}>{value} (unknown tag)</option>
        )}
      </select>
    </div>
  );
}

/** Contact-field dropdown for "Update Contact Field": built-in columns plus
 *  any account custom fields (stored as `custom:<id>`). A saved custom field
 *  that's since been deleted is preserved as a labelled option so editing an
 *  existing automation doesn't silently drop it. */
function ContactFieldSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  const { customFields } = useResources();
  const customValue = value.startsWith('custom:') ? value : '';
  const knownCustom =
    customValue && customFields.some((f) => `custom:${f.id}` === customValue);
  return (
    <select
      value={value || 'name'}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="name">Name</option>
      <option value="email">Email</option>
      <option value="company">Company</option>
      {customFields.length > 0 && (
        <optgroup label="Custom fields">
          {customFields.map((f) => (
            <option key={f.id} value={`custom:${f.id}`}>
              {f.field_name}
            </option>
          ))}
        </optgroup>
      )}
      {customValue && !knownCustom && (
        <option value={customValue}>{customValue} (unknown field)</option>
      )}
    </select>
  );
}

/** Agent dropdown by name, storing the member's user_id. Falls back to
 *  a raw id input when the member list is unavailable. */
function AgentSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  const { members } = useResources();
  if (members.length === 0) {
    return (
      <Input
        placeholder="Agent id"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="bg-muted text-foreground"
      />
    );
  }
  const selected = members.find((m) => m.user_id === value);
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={SELECT_CLASS}
    >
      <option value="">Select an agent…</option>
      {members.map((m) => (
        <option key={m.user_id} value={m.user_id}>
          {m.full_name || m.email || m.user_id}
        </option>
      ))}
      {value && !selected && (
        <option value={value}>{value} (unknown agent)</option>
      )}
    </select>
  );
}

/**
 * Image picker for one assignment person (Text with Image). Same proven
 * transport as Send Media steps: `uploadAccountMedia` into the shared
 * automation media bucket, storing the public URL Meta fetches at send
 * time. No new media system.
 */
function PersonImageField({
  mediaUrl,
  onChange,
}: {
  mediaUrl: string;
  onChange: (media_url: string) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  const handleFile = async (file: File) => {
    if (file.size > MEDIA_MAX_BYTES) {
      toast.error(
        `File is ${(file.size / 1024 / 1024).toFixed(1)} MB — limit is 16 MB.`
      );
      return;
    }
    setUploading(true);
    try {
      const { publicUrl } = await uploadAccountMedia(
        AUTOMATION_MEDIA_BUCKET,
        file
      );
      onChange(publicUrl);
      toast.success('Image uploaded.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploading(false);
    }
  };

  if (mediaUrl) {
    return (
      <div className="border-border bg-muted flex items-center gap-2 rounded-md border px-3 py-2 text-xs">
        <Paperclip className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
        <a
          href={normalizeSupabaseStorageUrl(mediaUrl)}
          target="_blank"
          rel="noopener noreferrer"
          className="text-foreground min-w-0 flex-1 truncate hover:text-cyan-300"
          title={normalizeSupabaseStorageUrl(mediaUrl)}
        >
          {mediaUrl.split('/').pop() ?? mediaUrl}
        </a>
        <button
          type="button"
          onClick={() => onChange('')}
          className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-1"
          aria-label="Remove image"
          disabled={uploading}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => fileInputRef.current?.click()}
        disabled={uploading}
        className="border-border bg-card text-muted-foreground hover:border-border hover:bg-muted hover:text-foreground flex w-full items-center justify-center gap-2 rounded-md border border-dashed px-3 py-4 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-60"
      >
        {uploading ? (
          <>
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Uploading…
          </>
        ) : (
          <>
            <Upload className="h-3.5 w-3.5" />
            Click to upload image (max 16 MB)
          </>
        )}
      </button>
      <input
        ref={fileInputRef}
        type="file"
        accept={AUTOMATION_MEDIA_ACCEPT.image}
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleFile(f);
          e.target.value = '';
        }}
      />
    </>
  );
}

/**
 * Lightweight assignment people list — one card per person (name,
 * percentage, message type, message/caption, optional image, tag).
 * Modelled on SendMediaFields rotation list: per-entry sub-form,
 * add/remove/reorder, stale entries preserved.
 * These are NOT CRM users — configuration belonging to this automation
 * only. Percentages must total 100 (validated at activation).
 */
function AssignmentPersonsFields({
  persons,
  onChange,
}: {
  persons: AssignPerson[];
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const list = Array.isArray(persons) ? persons : [];
  const total = list.reduce((s, p) => s + (Number(p?.percentage) || 0), 0);

  const setPerson = (index: number, patch: Partial<AssignPerson>) => {
    onChange({
      persons: list.map((p, i) => (i === index ? { ...p, ...patch } : p)),
    });
  };
  const addPerson = () => {
    onChange({
      persons: [
        ...list,
        {
          name: '',
          percentage: 0,
          message_type: 'text',
          message: '',
          tag_id: '',
        },
      ],
    });
  };
  const removePerson = (index: number) => {
    onChange({ persons: list.filter((_, i) => i !== index) });
  };
  const movePerson = (index: number, direction: -1 | 1) => {
    const j = index + direction;
    if (j < 0 || j >= list.length) return;
    const copy = [...list];
    [copy[index], copy[j]] = [copy[j], copy[index]];
    onChange({ persons: copy });
  };

  return (
    <>
      <p className="text-muted-foreground mb-2 text-xs">
        Lightweight people for this automation only — not CRM users. One person
        is picked per run by percentage, their message is sent, then their tag
        is added. Avoid using this automation&apos;s own trigger tag to prevent
        loops.
      </p>
      {list.map((p, i) => (
        <div
          key={i}
          className="border-border bg-card/50 mb-2 rounded-md border p-3"
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="text-foreground text-xs font-semibold">
              Person {i + 1}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => movePerson(i, -1)}
                disabled={i === 0}
                className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-1 disabled:cursor-not-allowed disabled:opacity-40"
                aria-label={`Move person ${i + 1} up`}
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => movePerson(i, 1)}
                disabled={i === list.length - 1}
                className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-1 disabled:cursor-not-allowed disabled:opacity-40"
                aria-label={`Move person ${i + 1} down`}
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => removePerson(i)}
                className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-1"
                aria-label={`Remove person ${i + 1}`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <FieldBlock label="Name">
            <Input
              value={p?.name ?? ''}
              onChange={(e) => setPerson(i, { name: e.target.value })}
              placeholder="Rahul"
              className="bg-muted text-foreground"
            />
          </FieldBlock>
          <FieldBlock label="Percentage">
            <Input
              type="number"
              min={0}
              max={100}
              value={String(p?.percentage ?? 0)}
              onChange={(e) =>
                setPerson(i, { percentage: Number(e.target.value) })
              }
              className="bg-muted text-foreground"
            />
          </FieldBlock>
          <FieldBlock label="Message Type">
            <select
              value={p?.message_type ?? 'text'}
              onChange={(e) =>
                setPerson(i, {
                  message_type: e.target.value as AssignPerson['message_type'],
                  // Switching back to text drops the image so a stale URL
                  // can never send an unintended picture.
                  ...(e.target.value === 'text' ? { media_url: '' } : {}),
                })
              }
              className={SELECT_CLASS}
            >
              <option value="text">Text</option>
              <option value="image">Text with Image</option>
            </select>
          </FieldBlock>
          {(p?.message_type ?? 'text') === 'image' && (
            <FieldBlock label="Image">
              <PersonImageField
                mediaUrl={p?.media_url ?? ''}
                onChange={(media_url) => setPerson(i, { media_url })}
              />
            </FieldBlock>
          )}
          <FieldBlock
            label={
              (p?.message_type ?? 'text') === 'image' ? 'Caption' : 'Message'
            }
          >
            <Textarea
              value={p?.message ?? ''}
              onChange={(e) => setPerson(i, { message: e.target.value })}
              placeholder="Hi, I'm Rahul..."
              className="bg-muted text-foreground min-h-20"
            />
          </FieldBlock>
          <FieldBlock label="Tag">
            <TagSelect
              value={p?.tag_id ?? ''}
              onChange={(v) => setPerson(i, { tag_id: v })}
            />
          </FieldBlock>
        </div>
      ))}
      <button
        type="button"
        onClick={addPerson}
        className="border-border bg-card text-muted-foreground hover:border-primary hover:bg-muted hover:text-foreground flex w-full items-center justify-center gap-2 rounded-md border border-dashed px-3 py-2 text-xs transition-colors"
      >
        <Plus className="h-3.5 w-3.5" />
        Add Person
      </button>
      <p
        className={cn(
          'mt-2 text-xs',
          Math.abs(total - 100) > 0.001
            ? 'text-destructive font-semibold'
            : 'text-muted-foreground'
        )}
      >
        Total: {total}%
        {Math.abs(total - 100) > 0.001 ? ' — must total 100%' : ''}
      </p>
    </>
  );
}

/** Pipeline + stage picker for Create Deal. The automation stores ids because
 *  the engine writes directly to deals, but authors should choose by name. */
function DealPipelineFields({
  pipelineId,
  stageId,
  onChange,
}: {
  pipelineId: string;
  stageId: string;
  onChange: (patch: { pipeline_id: string; stage_id: string }) => void;
}) {
  const { pipelines, stages } = useResources();

  if (pipelines.length === 0) {
    return (
      <>
        <FieldBlock label="Pipeline id">
          <Input
            value={pipelineId}
            onChange={(e) =>
              onChange({ pipeline_id: e.target.value, stage_id: stageId })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
        <FieldBlock label="Stage id">
          <Input
            value={stageId}
            onChange={(e) =>
              onChange({ pipeline_id: pipelineId, stage_id: e.target.value })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
      </>
    );
  }

  const selectedPipeline = pipelines.find((p) => p.id === pipelineId);
  const stageOptions = stages.filter((s) => s.pipeline_id === pipelineId);
  const selectedStage = stageOptions.find((s) => s.id === stageId);

  return (
    <>
      <FieldBlock label="Pipeline">
        <select
          value={pipelineId}
          onChange={(e) => {
            const nextPipelineId = e.target.value;
            const firstStage = stages.find(
              (s) => s.pipeline_id === nextPipelineId
            );
            onChange({
              pipeline_id: nextPipelineId,
              stage_id: firstStage?.id ?? '',
            });
          }}
          className={SELECT_CLASS}
        >
          <option value="">Select a pipeline…</option>
          {pipelines.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          {pipelineId && !selectedPipeline && (
            <option value={pipelineId}>{pipelineId} (unknown pipeline)</option>
          )}
        </select>
      </FieldBlock>
      <FieldBlock label="Stage">
        <select
          value={stageId}
          onChange={(e) =>
            onChange({ pipeline_id: pipelineId, stage_id: e.target.value })
          }
          className={SELECT_CLASS}
          disabled={!pipelineId || stageOptions.length === 0}
        >
          <option value="">
            {pipelineId ? 'Select a stage…' : 'Select a pipeline first…'}
          </option>
          {stageOptions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
          {stageId && pipelineId && !selectedStage && (
            <option value={stageId}>{stageId} (unknown stage)</option>
          )}
        </select>
      </FieldBlock>
    </>
  );
}

/** Template dropdown showing approved templates by name + language,
 *  storing both template_name and language. Falls back to manual name +
 *  language inputs when no approved templates are synced yet. */
function SendTemplateFields({
  templateName,
  language,
  onChange,
}: {
  templateName: string;
  language: string;
  onChange: (patch: { template_name: string; language: string }) => void;
}) {
  const { templates } = useResources();

  if (templates.length === 0) {
    return (
      <>
        <FieldBlock label="Template name">
          <Input
            value={templateName}
            onChange={(e) =>
              onChange({ template_name: e.target.value, language })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
        <FieldBlock label="Language">
          <Input
            value={language}
            onChange={(e) =>
              onChange({
                template_name: templateName,
                language: e.target.value,
              })
            }
            className="bg-muted text-foreground"
          />
        </FieldBlock>
      </>
    );
  }

  // Encode name + language in the option value so two templates that
  // share a name across languages stay distinct.
  const toValue = (name: string, lang: string) => `${name}::${lang}`;
  const current = templateName ? toValue(templateName, language) : '';
  const hasMatch = templates.some(
    (t) => toValue(t.name, t.language ?? 'en_US') === current
  );

  return (
    <FieldBlock label="Template">
      <select
        value={current}
        onChange={(e) => {
          const [name, lang] = e.target.value.split('::');
          onChange({ template_name: name ?? '', language: lang ?? '' });
        }}
        className={SELECT_CLASS}
      >
        <option value="">Select a template…</option>
        {templates.map((t) => {
          const lang = t.language ?? 'en_US';
          return (
            <option key={t.id} value={toValue(t.name, lang)}>
              {t.name} ({lang})
            </option>
          );
        })}
        {current && !hasMatch && (
          <option value={current}>
            {templateName} ({language || 'unknown'}) — not in approved list
          </option>
        )}
      </select>
    </FieldBlock>
  );
}

// ------------------------------------------------------------
// Send Media
//
// Reuses the shared account-scoped upload helper + `flow-media` bucket
// from the Flows builder (`uploadAccountMedia`), so a media file chosen
// here lands in storage exactly like a Flows `send_media` node's file,
// and the automation engine sends it through the same
// `engineSendMedia` / `sendMediaMessage` path at runtime.
// ------------------------------------------------------------

const AUTOMATION_MEDIA_BUCKET = 'flow-media';

const AUTOMATION_MEDIA_ACCEPT: Record<string, string> = {
  image: 'image/png,image/jpeg,image/webp',
  video: 'video/mp4,video/3gpp',
  document:
    'application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/plain',
};

function SendMediaFields({
  mode,
  groupName,
  mediaType,
  mediaUrl,
  caption,
  filename,
  messages,
  rotationScope,
  onChange,
}: {
  mode: SendMediaSelectionMode;
  /** Unique per step instance so radio groups don't collide when two
   *  Send Media steps are expanded at once. */
  groupName: string;
  mediaType: string;
  mediaUrl: string;
  caption: string;
  filename: string;
  messages: SendMediaRotationMessage[];
  rotationScope: SendMediaRotationScope;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  // Toggling rotation on seeds the list with the existing fixed config
  // (so nothing already uploaded/captured is lost) plus one blank entry;
  // toggling back off keeps the list around so an accidental click never
  // destroys authored messages. The engine ignores `messages` unless
  // selection_mode is 'rotate', so a saved list next to fixed mode is inert.
  const setMode = (next: SendMediaSelectionMode) => {
    if (next === mode) return;
    if (next === 'rotate') {
      const seeded: SendMediaRotationMessage[] =
        messages.length >= 2
          ? messages
          : [
              {
                media_type:
                  (mediaType as SendMediaRotationMessage['media_type']) ||
                  'image',
                media_url: mediaUrl,
                caption,
                filename,
              },
              {
                media_type:
                  (mediaType as SendMediaRotationMessage['media_type']) ||
                  'image',
                media_url: '',
                caption: '',
                filename: '',
              },
            ];
      onChange({
        selection_mode: 'rotate',
        rotation_key: cid(),
        messages: seeded,
      });
    } else {
      onChange({ selection_mode: 'fixed' });
    }
  };

  const setMessage = (index: number, patch: Record<string, unknown>) => {
    const next = messages.map((m, i) => (i === index ? { ...m, ...patch } : m));
    onChange({ messages: next });
  };

  const addMessage = () => {
    const last = messages[messages.length - 1];
    onChange({
      messages: [
        ...messages,
        {
          media_type: last?.media_type ?? 'image',
          media_url: '',
          caption: '',
          filename: '',
        },
      ],
    });
  };

  const removeMessage = (index: number) => {
    onChange({ messages: messages.filter((_, i) => i !== index) });
  };

  const moveMessage = (index: number, direction: -1 | 1) => {
    const j = index + direction;
    if (j < 0 || j >= messages.length) return;
    const copy = [...messages];
    [copy[index], copy[j]] = [copy[j], copy[index]];
    onChange({ messages: copy });
  };

  return (
    <>
      <FieldBlock label="Message selection">
        <div className="border-border bg-muted flex flex-wrap items-center gap-4 rounded-md border px-3 py-2">
          <label className="text-foreground flex cursor-pointer items-center gap-2 text-xs">
            <input
              type="radio"
              name={groupName}
              checked={mode === 'fixed'}
              onChange={() => setMode('fixed')}
              className="accent-[var(--primary)]"
            />
            Fixed Message
          </label>
          <label className="text-foreground flex cursor-pointer items-center gap-2 text-xs">
            <input
              type="radio"
              name={groupName}
              checked={mode === 'rotate'}
              onChange={() => setMode('rotate')}
              className="accent-[var(--primary)]"
            />
            Rotate Messages
          </label>
        </div>
      </FieldBlock>

      {mode === 'rotate' ? (
        <>
          <FieldBlock label="Rotation scope">
            <div className="border-border bg-muted flex flex-wrap items-center gap-4 rounded-md border px-3 py-2">
              <label className="text-foreground flex cursor-pointer items-center gap-2 text-xs">
                <input
                  type="radio"
                  name={`${groupName}-scope`}
                  checked={rotationScope === 'contact'}
                  onChange={() => onChange({ rotation_scope: 'contact' })}
                  className="accent-[var(--primary)]"
                />
                Per contact
              </label>
              <label className="text-foreground flex cursor-pointer items-center gap-2 text-xs">
                <input
                  type="radio"
                  name={`${groupName}-scope`}
                  checked={rotationScope === 'global'}
                  onChange={() => onChange({ rotation_scope: 'global' })}
                  className="accent-[var(--primary)]"
                />
                Across contacts
              </label>
            </div>
          </FieldBlock>
          <p className="text-muted-foreground text-xs">
            {rotationScope === 'global'
              ? 'One shared cycle for every contact: contact 1 receives Message 1, contact 2 receives Message 2, and so on, wrapping around after the last message.'
              : 'Each contact receives the messages in order, one per automation run, then the cycle repeats. The rotation restarts from Message 1 for every new contact.'}
          </p>
          {messages.map((m, i) => (
            <div
              key={i}
              className="border-border bg-card/50 rounded-md border p-3"
            >
              <div className="mb-2 flex items-center justify-between">
                <span className="text-foreground text-xs font-semibold">
                  Message {i + 1}
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => moveMessage(i, -1)}
                    disabled={i === 0}
                    className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-1 disabled:cursor-not-allowed disabled:opacity-40"
                    aria-label={`Move message ${i + 1} up`}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => moveMessage(i, 1)}
                    disabled={i === messages.length - 1}
                    className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-1 disabled:cursor-not-allowed disabled:opacity-40"
                    aria-label={`Move message ${i + 1} down`}
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeMessage(i)}
                    className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-1"
                    aria-label={`Remove message ${i + 1}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              <SendMediaMessageFields
                mediaType={m.media_type ?? 'image'}
                mediaUrl={m.media_url ?? ''}
                caption={m.caption ?? ''}
                filename={m.filename ?? ''}
                onChange={(patch) => setMessage(i, patch)}
              />
            </div>
          ))}
          <button
            type="button"
            onClick={addMessage}
            className="border-border bg-card text-muted-foreground hover:border-primary hover:bg-muted hover:text-foreground flex w-full items-center justify-center gap-2 rounded-md border border-dashed px-3 py-2 text-xs transition-colors"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Message
          </button>
        </>
      ) : (
        <SendMediaMessageFields
          mediaType={mediaType}
          mediaUrl={mediaUrl}
          caption={caption}
          filename={filename}
          onChange={onChange}
        />
      )}
    </>
  );
}

// The single-message editor shared by fixed mode and every rotation
// entry — same fields, same validation, same upload path.
function SendMediaMessageFields({
  mediaType,
  mediaUrl,
  caption,
  filename,
  onChange,
}: {
  mediaType: string;
  mediaUrl: string;
  caption: string;
  filename: string;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  const isDocument = mediaType === 'document';
  const displayName =
    filename || (mediaUrl ? (mediaUrl.split('/').pop() ?? '') : '');

  const handleFile = async (file: File) => {
    if (file.size > MEDIA_MAX_BYTES) {
      toast.error(
        `File is ${(file.size / 1024 / 1024).toFixed(1)} MB — limit is 16 MB.`
      );
      return;
    }
    setUploading(true);
    try {
      const { publicUrl } = await uploadAccountMedia(
        AUTOMATION_MEDIA_BUCKET,
        file
      );
      onChange({ media_url: publicUrl, filename: file.name });
      toast.success('File uploaded.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploading(false);
    }
  };

  return (
    <>
      <FieldBlock label="Media type">
        <select
          value={mediaType}
          onChange={(e) => {
            // Changing type clears the file — the bucket accepts
            // different MIME sets per type (mirrors the Flows node).
            onChange({
              media_type: e.target.value,
              media_url: '',
              filename: '',
            });
          }}
          className={SELECT_CLASS}
        >
          <option value="image">Image (PNG, JPEG, WebP)</option>
          <option value="video">Video (MP4, 3GP)</option>
          <option value="document">
            Document (PDF, Word, Excel, PowerPoint, TXT)
          </option>
        </select>
      </FieldBlock>

      <FieldBlock label="File">
        {mediaUrl ? (
          <div className="border-border bg-muted flex items-center gap-2 rounded-md border px-3 py-2 text-xs">
            <Paperclip className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
            <a
              href={normalizeSupabaseStorageUrl(mediaUrl)}
              target="_blank"
              rel="noopener noreferrer"
              className="text-foreground min-w-0 flex-1 truncate hover:text-cyan-300"
              title={displayName || normalizeSupabaseStorageUrl(mediaUrl)}
            >
              {displayName || mediaUrl}
            </a>
            <button
              type="button"
              onClick={() => onChange({ media_url: '', filename: '' })}
              className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-1"
              aria-label="Remove file"
              disabled={uploading}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            className="border-border bg-card text-muted-foreground hover:border-border hover:bg-muted hover:text-foreground flex w-full items-center justify-center gap-2 rounded-md border border-dashed px-3 py-4 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-60"
          >
            {uploading ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                Uploading…
              </>
            ) : (
              <>
                <Upload className="h-3.5 w-3.5" />
                Click to upload (max 16 MB)
              </>
            )}
          </button>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept={AUTOMATION_MEDIA_ACCEPT[mediaType]}
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFile(f);
            e.target.value = '';
          }}
        />
      </FieldBlock>

      <FieldBlock label="Caption (optional, shown under the media)">
        <Textarea
          value={caption}
          onChange={(e) => onChange({ caption: e.target.value })}
          rows={2}
          className="bg-muted text-foreground min-h-12"
        />
      </FieldBlock>

      {isDocument && (
        <FieldBlock label="Filename shown to the customer (documents only)">
          <Input
            value={filename}
            onChange={(e) => onChange({ filename: e.target.value })}
            placeholder="invoice.pdf"
            className="bg-muted text-xs"
          />
        </FieldBlock>
      )}
    </>
  );
}

// ------------------------------------------------------------
// Main builder component
// ------------------------------------------------------------

export function AutomationBuilder({ initial }: { initial: BuilderInitial }) {
  const router = useRouter();
  const isEditing = !!initial.id;
  const [state, setState] = useState<BuilderInitial>(initial);
  const [saving, setSaving] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  function patchTop<K extends keyof BuilderInitial>(
    key: K,
    value: BuilderInitial[K]
  ) {
    setState((s) => ({ ...s, [key]: value }));
  }

  // --- Step tree mutations (immutable) ---

  function updateStep(
    path: StepPath,
    updater: (s: BuilderStep) => BuilderStep
  ) {
    setState((s) => ({ ...s, steps: mapAtPath(s.steps, path, updater) }));
  }

  function addStepAt(
    parent: ParentScope,
    index: number,
    type: AutomationStepType
  ) {
    const node: BuilderStep = {
      cid: cid(),
      step_type: type,
      step_config: blankConfig(type),
      branches: type === 'condition' ? { yes: [], no: [] } : undefined,
    };
    setState((s) => ({ ...s, steps: insertAt(s.steps, parent, index, node) }));
    setExpandedId(node.cid);
  }

  function deleteStepAt(path: StepPath) {
    setState((s) => ({ ...s, steps: removeAt(s.steps, path) }));
  }

  function moveStepAt(path: StepPath, direction: -1 | 1) {
    setState((s) => ({ ...s, steps: moveAt(s.steps, path, direction) }));
  }

  async function save() {
    setSaving(true);
    try {
      const payload = {
        name: state.name || 'Untitled automation',
        description: state.description || null,
        trigger_type: state.trigger_type,
        trigger_config: state.trigger_config,
        is_active: state.is_active,
        steps: toApiSteps(state.steps),
      };

      const res = isEditing
        ? await fetch(`/api/automations/${initial.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await fetch(`/api/automations`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });

      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        // If the server blocked activation with validation issues,
        // surface the first concrete problem so the user can fix it
        // without opening DevTools for the full array.
        const firstIssue: { path?: string; message?: string } | undefined =
          body?.issues?.[0];
        if (firstIssue?.message) {
          toast.error(firstIssue.message, {
            description: firstIssue.path ? `at ${firstIssue.path}` : undefined,
          });
        } else {
          toast.error(body?.error ?? 'Save failed');
        }
        return;
      }
      toast.success(isEditing ? 'Automation saved' : 'Automation created');
      if (!isEditing && body?.automation?.id) {
        router.replace(`/automations/${body.automation.id}/edit`);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="bg-background fixed inset-0 flex flex-col">
      {/* Top bar. At sub-sm widths the "Active" label is hidden and the
          switch moves to the right of the save button, so the name input
          gets maximum width. */}
      <header className="border-border bg-card/80 flex flex-shrink-0 items-center gap-2 border-b px-3 py-3 sm:gap-3 sm:px-4">
        <button
          type="button"
          onClick={() => router.push('/automations')}
          className="text-muted-foreground hover:bg-muted hover:text-foreground flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md transition-colors"
          aria-label="Back to automations"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <input
          value={state.name}
          onChange={(e) => patchTop('name', e.target.value)}
          placeholder="Untitled automation"
          className="text-foreground placeholder:text-muted-foreground focus:bg-muted min-w-0 flex-1 rounded-md bg-transparent px-2 py-1 text-sm font-semibold focus:outline-none sm:text-base"
        />
        <div className="text-muted-foreground flex items-center gap-2 text-xs">
          <span className="hidden sm:inline">Active</span>
          <Switch
            checked={state.is_active}
            onCheckedChange={(v) => patchTop('is_active', !!v)}
            aria-label="Active"
          />
        </div>
        <Button
          onClick={save}
          disabled={saving}
          className="bg-primary text-primary-foreground hover:bg-primary/90"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          {isEditing ? 'Save' : 'Save Draft'}
        </Button>
      </header>

      {/* Canvas */}
      <div className="relative flex-1 overflow-y-auto">
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle,var(--border)_1px,transparent_1px)] [background-size:20px_20px]" />
        <div className="relative mx-auto flex max-w-2xl flex-col items-center gap-0 px-4 py-10">
          <ResourcesProvider>
            <TriggerCard
              type={state.trigger_type}
              config={state.trigger_config}
              onTypeChange={(t) => patchTop('trigger_type', t)}
              onConfigChange={(c) => patchTop('trigger_config', c)}
            />
            <StepList
              steps={state.steps}
              parentPath={[]}
              expandedId={expandedId}
              setExpandedId={setExpandedId}
              updateStep={updateStep}
              addStepAt={addStepAt}
              deleteStepAt={deleteStepAt}
              moveStepAt={moveStepAt}
            />
          </ResourcesProvider>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------
// Trigger card
// ------------------------------------------------------------

function TriggerCard({
  type,
  config,
  onTypeChange,
  onConfigChange,
}: {
  type: AutomationTriggerType;
  config: Record<string, unknown>;
  onTypeChange: (t: AutomationTriggerType) => void;
  onConfigChange: (c: Record<string, unknown>) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    // Card width: full on mobile, fixed 320px on sm+. The canvas wrapper
    // (max-w-2xl + px-4) keeps this tidy on tablet/desktop.
    <div className="z-10 w-full max-w-[320px] sm:w-80">
      <div className="border-border bg-card rounded-lg border border-l-4 border-l-blue-500 shadow-lg">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex w-full items-center gap-3 px-4 py-3 text-left"
        >
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-blue-500/10 text-blue-400">
            <Zap className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[11px] tracking-wide text-blue-300 uppercase">
              Trigger
            </div>
            <div className="text-foreground truncate text-sm font-medium">
              {TRIGGER_OPTIONS.find((o) => o.value === type)?.label ?? type}
            </div>
          </div>
          <ChevronDown
            className={cn(
              'text-muted-foreground h-4 w-4 transition-transform',
              open && 'rotate-180'
            )}
          />
        </button>
        {open && (
          <div className="border-border space-y-3 border-t px-4 py-3">
            <div>
              <label className="text-muted-foreground mb-1 block text-xs font-medium">
                Trigger type
              </label>
              <select
                value={type}
                onChange={(e) =>
                  onTypeChange(e.target.value as AutomationTriggerType)
                }
                className="border-border bg-muted text-foreground focus:border-primary w-full rounded-md border px-2 py-1.5 text-sm focus:outline-none"
              >
                {TRIGGER_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <p className="text-muted-foreground mt-1 text-[11px]">
                {TRIGGER_OPTIONS.find((o) => o.value === type)?.hint}
              </p>
            </div>
            {type === 'keyword_match' && (
              <KeywordMatchConfig
                config={config as unknown as KeywordMatchTriggerConfig}
                onChange={onConfigChange}
              />
            )}
            {type === 'tag_added' && (
              <div>
                <label className="text-muted-foreground mb-1 block text-xs font-medium">
                  Tag
                </label>
                <TagSelect
                  value={(config.tag_id as string) ?? ''}
                  onChange={(v) => onConfigChange({ ...config, tag_id: v })}
                />
              </div>
            )}
            {type === 'time_based' && (
              <Input
                placeholder="Cron expression or HH:mm"
                value={(config.schedule as string) ?? ''}
                onChange={(e) =>
                  onConfigChange({ ...config, schedule: e.target.value })
                }
                className="bg-muted text-foreground"
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function KeywordMatchConfig({
  config,
  onChange,
}: {
  config: KeywordMatchTriggerConfig;
  onChange: (c: Record<string, unknown>) => void;
}) {
  const keywords = config?.keywords ?? [];
  // Keep a local draft string so the comma and trailing space aren't
  // stripped on every keystroke (which made multi-word, comma-separated
  // entry like "SEO, search engine optimization" impossible to type).
  // We only parse into the keywords array on blur, then re-display the
  // cleaned, rejoined form. Seeded once on mount; this component remounts
  // when the trigger type changes, so the seed stays in sync.
  const [draft, setDraft] = useState(keywords.join(', '));

  // Persist the default the <select> displays. The dropdown falls back to
  // "contains" for display, but leaving it untouched would otherwise omit
  // match_type from the saved config — and activation validation then
  // rejected it (trigger.match_type). Seed once on mount; the component
  // remounts when the trigger type changes, matching the keywords draft.
  useEffect(() => {
    if (config?.match_type == null) {
      onChange({ ...config, match_type: 'contains' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function commit() {
    const parsed = draft
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    setDraft(parsed.join(', '));
    onChange({ ...config, keywords: parsed });
  }

  return (
    <div className="space-y-2">
      <div>
        <label className="text-muted-foreground mb-1 block text-xs font-medium">
          Keywords (comma-separated)
        </label>
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commit();
            }
          }}
          placeholder="e.g. pricing, demo request, talk to sales"
          className="bg-muted text-foreground"
        />
      </div>
      <div>
        <label className="text-muted-foreground mb-1 block text-xs font-medium">
          Match type
        </label>
        <select
          value={config?.match_type ?? 'contains'}
          onChange={(e) =>
            onChange({
              ...config,
              match_type: e.target.value as 'exact' | 'contains',
            })
          }
          className="border-border bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm focus:outline-none"
        >
          <option value="contains">Contains</option>
          <option value="exact">Exact</option>
        </select>
      </div>
    </div>
  );
}

// ------------------------------------------------------------
// Step list + card + connectors
// ------------------------------------------------------------

type ParentScope =
  | { kind: 'root' }
  | { kind: 'branch'; parentCid: string; branch: 'yes' | 'no' };

type StepPath = (
  | { kind: 'root'; index: number }
  | { kind: 'branch'; parentCid: string; branch: 'yes' | 'no'; index: number }
)[];

interface StepListProps {
  steps: BuilderStep[];
  parentPath: StepPath;
  expandedId: string | null;
  setExpandedId: (id: string | null) => void;
  updateStep: (
    path: StepPath,
    updater: (s: BuilderStep) => BuilderStep
  ) => void;
  addStepAt: (
    parent: ParentScope,
    index: number,
    type: AutomationStepType
  ) => void;
  deleteStepAt: (path: StepPath) => void;
  moveStepAt: (path: StepPath, direction: -1 | 1) => void;
}

function StepList(props: StepListProps) {
  const { steps, parentPath, ...rest } = props;
  const parentScope: ParentScope =
    parentPath.length === 0
      ? { kind: 'root' }
      : (() => {
          const last = parentPath[parentPath.length - 1];
          if (last.kind !== 'branch') return { kind: 'root' } as const;
          return {
            kind: 'branch',
            parentCid: last.parentCid,
            branch: last.branch,
          } as const;
        })();

  return (
    <div className="flex flex-col items-center">
      <AddButton onPick={(t) => props.addStepAt(parentScope, 0, t)} />
      {steps.map((step, idx) => (
        <StepRenderer
          key={step.cid}
          step={step}
          index={idx}
          total={steps.length}
          parentScope={parentScope}
          parentPath={parentPath}
          {...rest}
        />
      ))}
    </div>
  );
}

function StepRenderer({
  step,
  index,
  total,
  parentScope,
  parentPath,
  ...props
}: {
  step: BuilderStep;
  index: number;
  total: number;
  parentScope: ParentScope;
  parentPath: StepPath;
} & Omit<StepListProps, 'steps' | 'parentPath'>) {
  const path: StepPath = [
    ...parentPath,
    parentScope.kind === 'root'
      ? { kind: 'root', index }
      : {
          kind: 'branch',
          parentCid: parentScope.parentCid,
          branch: parentScope.branch,
          index,
        },
  ];
  const meta = STEP_META[step.step_type];
  const Icon = meta.icon;
  const expanded = props.expandedId === step.cid;
  const isCondition = step.step_type === 'condition';
  // Card widths on mobile fill the full canvas column (max-w-2xl px-4
  // still keeps them reasonable). On sm+ the original fixed widths
  // come back so the flow visual stays recognisable.
  const width = isCondition
    ? 'w-full max-w-[400px] sm:w-[400px]'
    : 'w-full max-w-[320px] sm:w-80';

  return (
    <>
      <div className={cn('z-10 flex flex-col', width)}>
        <div
          className={cn(
            'border-border bg-card rounded-lg border border-l-4 shadow-lg',
            meta.border
          )}
        >
          <button
            type="button"
            onClick={() => props.setExpandedId(expanded ? null : step.cid)}
            className="flex w-full items-center gap-3 px-4 py-3 text-left"
          >
            <GripVertical
              className="text-muted-foreground h-4 w-4 flex-shrink-0"
              aria-hidden
            />
            <div className="bg-muted text-muted-foreground flex h-8 w-8 items-center justify-center rounded-md">
              <Icon className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-muted-foreground text-[11px] tracking-wide uppercase">
                {isCondition
                  ? 'Condition'
                  : step.step_type === 'wait'
                    ? 'Wait'
                    : 'Action'}
              </div>
              <div className="text-foreground truncate text-sm font-medium">
                {meta.label}
              </div>
              <div className="text-muted-foreground truncate text-[11px]">
                {previewFor(step)}
              </div>
            </div>
            <ChevronDown
              className={cn(
                'text-muted-foreground h-4 w-4 transition-transform',
                expanded && 'rotate-180'
              )}
            />
          </button>
          {expanded && (
            <div className="border-border border-t px-4 py-3">
              <StepEditor
                step={step}
                onChange={(next) => props.updateStep(path, () => next)}
              />
              <div className="border-border mt-3 flex items-center justify-between gap-2 border-t pt-3">
                <div className="flex gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={index === 0}
                    aria-label="Move up"
                    onClick={() => props.moveStepAt(path, -1)}
                  >
                    <ArrowUp className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={index === total - 1}
                    aria-label="Move down"
                    onClick={() => props.moveStepAt(path, 1)}
                  >
                    <ArrowDown className="h-4 w-4" />
                  </Button>
                </div>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => props.deleteStepAt(path)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete
                </Button>
              </div>
            </div>
          )}
        </div>

        {isCondition && (
          <ConditionBranches step={step} parentPath={path} {...props} />
        )}
      </div>

      {/* A condition branches into Yes/No (rendered above by
          ConditionBranches), so it has no linear "continue" path — adding
          the trailing connector here would produce a spurious third output. */}
      {!isCondition && (
        <AddButton onPick={(t) => props.addStepAt(parentScope, index + 1, t)} />
      )}
    </>
  );
}

function ConditionBranches({
  step,
  parentPath,
  ...props
}: {
  step: BuilderStep;
  parentPath: StepPath;
} & Omit<StepListProps, 'steps' | 'parentPath'>) {
  const yes = step.branches?.yes ?? [];
  const no = step.branches?.no ?? [];
  // Build the child scope by appending a branch marker. The scope the
  // StepList uses is driven by the LAST element of parentPath, so the
  // tail's `index` doesn't matter — it's replaced per child during walks.
  const yesPath: StepPath = [
    ...parentPath,
    { kind: 'branch', parentCid: step.cid, branch: 'yes', index: 0 },
  ];
  const noPath: StepPath = [
    ...parentPath,
    { kind: 'branch', parentCid: step.cid, branch: 'no', index: 0 },
  ];
  return (
    // Stack Yes/No vertically on mobile — two columns at 375px would
    // cram each branch to ~170px which is too narrow for the nested
    // cards. Two-column grid returns on sm+.
    <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
      <BranchColumn label="Yes" color="text-primary">
        <StepList {...props} steps={yes} parentPath={yesPath} />
      </BranchColumn>
      <BranchColumn label="No" color="text-rose-400">
        <StepList {...props} steps={no} parentPath={noPath} />
      </BranchColumn>
    </div>
  );
}

function BranchColumn({
  label,
  color,
  children,
}: {
  label: string;
  color: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center">
      <div className={cn('mb-2 text-[11px] font-semibold uppercase', color)}>
        {label}
      </div>
      {children}
    </div>
  );
}

function AddButton({ onPick }: { onPick: (t: AutomationStepType) => void }) {
  return (
    <div className="relative flex flex-col items-center">
      <div className="bg-border h-4 w-[2px]" aria-hidden />
      <DropdownMenu>
        <DropdownMenuTrigger
          className="border-border bg-background text-muted-foreground hover:border-primary hover:bg-primary/10 hover:text-primary data-[popup-open]:border-primary data-[popup-open]:bg-primary/20 data-[popup-open]:text-primary flex h-8 w-8 items-center justify-center rounded-full border-2 border-dashed transition-colors"
          aria-label="Add step"
        >
          <Plus className="h-4 w-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="border-border bg-popover max-h-80 min-w-56 overflow-y-auto"
        >
          {ADDABLE_STEPS.map((t) => {
            const Icon = STEP_META[t].icon;
            return (
              <DropdownMenuItem key={t} onClick={() => onPick(t)}>
                <Icon className="h-4 w-4" />
                {STEP_META[t].label}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="bg-border h-4 w-[2px]" aria-hidden />
    </div>
  );
}

// ------------------------------------------------------------
// Per-step config editor
// ------------------------------------------------------------

function StepEditor({
  step,
  onChange,
}: {
  step: BuilderStep;
  onChange: (s: BuilderStep) => void;
}) {
  const cfg = step.step_config;
  const set = (patch: Record<string, unknown>) =>
    onChange({ ...step, step_config: { ...cfg, ...patch } });

  switch (step.step_type) {
    case 'send_message':
      return (
        <FieldBlock label="Message text">
          <Textarea
            value={(cfg.text as string) ?? ''}
            onChange={(e) => set({ text: e.target.value })}
            placeholder="Hi! Thanks for reaching out…"
            className="bg-muted text-foreground min-h-24"
          />
        </FieldBlock>
      );
    case 'send_template':
      return (
        <SendTemplateFields
          templateName={(cfg.template_name as string) ?? ''}
          language={(cfg.language as string) ?? ''}
          onChange={(patch) => set(patch)}
        />
      );
    case 'send_media':
      return (
        <SendMediaFields
          mode={(cfg.selection_mode as SendMediaSelectionMode) ?? 'fixed'}
          groupName={step.cid}
          mediaType={(cfg.media_type as string) ?? 'image'}
          mediaUrl={(cfg.media_url as string) ?? ''}
          caption={(cfg.caption as string) ?? ''}
          filename={(cfg.filename as string) ?? ''}
          messages={(cfg.messages as SendMediaRotationMessage[]) ?? []}
          rotationScope={
            (cfg.rotation_scope as SendMediaRotationScope) ?? 'contact'
          }
          onChange={(patch) => set(patch)}
        />
      );
    case 'add_tag':
    case 'remove_tag':
      return (
        <FieldBlock label="Tag">
          <TagSelect
            value={(cfg.tag_id as string) ?? ''}
            onChange={(v) => set({ tag_id: v })}
          />
        </FieldBlock>
      );
    case 'assign_conversation':
      return (
        <>
          <FieldBlock label="Mode">
            <select
              value={(cfg.mode as string) ?? 'round_robin'}
              onChange={(e) => set({ mode: e.target.value })}
              className="border-border bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="round_robin">Round-robin</option>
              <option value="specific">Specific agent</option>
            </select>
          </FieldBlock>
          {cfg.mode === 'specific' && (
            <FieldBlock label="Agent">
              <AgentSelect
                value={(cfg.agent_id as string) ?? ''}
                onChange={(v) => set({ agent_id: v })}
              />
            </FieldBlock>
          )}
        </>
      );
    case 'assign_person': {
      const persons = (cfg.persons as AssignPerson[] | undefined) ?? [];
      return (
        <AssignmentPersonsFields
          persons={persons}
          onChange={(patch) => {
            // Stable step identity for the durable pick (same reason as
            // send_media rotation_key — row UUIDs churn on every save).
            if (!cfg.assignment_key) set({ assignment_key: cid() });
            set(patch);
          }}
        />
      );
    }
    case 'update_contact_field':
      return (
        <>
          <FieldBlock label="Field">
            <ContactFieldSelect
              value={(cfg.field as string) ?? 'name'}
              onChange={(v) => set({ field: v })}
            />
          </FieldBlock>
          <FieldBlock label="Value">
            <Input
              value={(cfg.value as string) ?? ''}
              onChange={(e) => set({ value: e.target.value })}
              placeholder="Text or {{ vars.x }} / {{ message.text }}"
              className="bg-muted text-foreground"
            />
          </FieldBlock>
        </>
      );
    case 'create_deal':
      return (
        <>
          <DealPipelineFields
            pipelineId={(cfg.pipeline_id as string) ?? ''}
            stageId={(cfg.stage_id as string) ?? ''}
            onChange={(patch) => set(patch)}
          />
          <FieldBlock label="Title">
            <Input
              value={(cfg.title as string) ?? ''}
              onChange={(e) => set({ title: e.target.value })}
              className="bg-muted text-foreground"
            />
          </FieldBlock>
          <FieldBlock label="Value">
            <Input
              type="number"
              value={(cfg.value as number) ?? 0}
              onChange={(e) => set({ value: Number(e.target.value) })}
              className="bg-muted text-foreground"
            />
          </FieldBlock>
        </>
      );
    case 'wait':
      return (
        <div className="grid grid-cols-2 gap-2">
          <FieldBlock label="Amount">
            <Input
              type="number"
              min={1}
              value={(cfg.amount as number) ?? 1}
              onChange={(e) =>
                set({ amount: Math.max(1, Number(e.target.value)) })
              }
              className="bg-muted text-foreground"
            />
          </FieldBlock>
          <FieldBlock label="Unit">
            <select
              value={(cfg.unit as string) ?? 'hours'}
              onChange={(e) => set({ unit: e.target.value })}
              className="border-border bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="seconds">Seconds</option>
              <option value="minutes">Minutes</option>
              <option value="hours">Hours</option>
              <option value="days">Days</option>
            </select>
          </FieldBlock>
        </div>
      );
    case 'condition':
      return (
        <>
          <FieldBlock label="Subject">
            <select
              value={(cfg.subject as string) ?? 'tag_presence'}
              onChange={(e) => set({ subject: e.target.value })}
              className="border-border bg-muted text-foreground w-full rounded-md border px-2 py-1.5 text-sm"
            >
              <option value="tag_presence">Tag presence</option>
              <option value="contact_field">Contact field</option>
              <option value="message_content">Message content</option>
              <option value="time_of_day">Time of day</option>
            </select>
          </FieldBlock>
          <FieldBlock label="Operand">
            <Input
              placeholder={
                cfg.subject === 'time_of_day'
                  ? 'HH:mm-HH:mm'
                  : cfg.subject === 'contact_field'
                    ? 'name / email / company'
                    : cfg.subject === 'tag_presence'
                      ? 'tag id'
                      : ''
              }
              value={(cfg.operand as string) ?? ''}
              onChange={(e) => set({ operand: e.target.value })}
              className="bg-muted text-foreground"
            />
          </FieldBlock>
          {(cfg.subject === 'contact_field' ||
            cfg.subject === 'message_content') && (
            <FieldBlock label="Value">
              <Input
                value={(cfg.value as string) ?? ''}
                onChange={(e) => set({ value: e.target.value })}
                className="bg-muted text-foreground"
              />
            </FieldBlock>
          )}
        </>
      );
    case 'send_webhook':
      return (
        <>
          <FieldBlock label="URL">
            <Input
              value={(cfg.url as string) ?? ''}
              onChange={(e) => set({ url: e.target.value })}
              className="bg-muted text-foreground"
            />
          </FieldBlock>
          <FieldBlock label="Body template (JSON)">
            <Textarea
              value={(cfg.body_template as string) ?? ''}
              onChange={(e) => set({ body_template: e.target.value })}
              className="bg-muted text-foreground min-h-20 font-mono text-xs"
            />
          </FieldBlock>
        </>
      );
    case 'close_conversation':
      return (
        <p className="text-muted-foreground text-xs">
          Sets the conversation status to &quot;closed&quot;. No configuration
          needed.
        </p>
      );
    default:
      return null;
  }
}

function FieldBlock({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mb-2 last:mb-0">
      <label className="text-muted-foreground mb-1 block text-xs font-medium">
        {label}
      </label>
      {children}
    </div>
  );
}

function previewFor(step: BuilderStep): string {
  switch (step.step_type) {
    case 'send_message':
      return (step.step_config.text as string) || 'no text yet';
    case 'send_template':
      return (step.step_config.template_name as string) || 'pick a template';
    case 'send_media': {
      if (step.step_config.selection_mode === 'rotate') {
        const n = Array.isArray(step.step_config.messages)
          ? (step.step_config.messages as SendMediaRotationMessage[]).length
          : 0;
        const scope =
          step.step_config.rotation_scope === 'global' ? ' (shared)' : '';
        return `rotate ${n} message${n === 1 ? '' : 's'}${scope}`;
      }
      const mt = step.step_config.media_type as string;
      const name =
        (step.step_config.filename as string) ||
        ((step.step_config.media_url as string) ?? '').split('/').pop() ||
        '';
      return `send ${mt || 'media'}${name ? `: ${name}` : ''}`;
    }
    case 'assign_person': {
      const persons =
        (step.step_config.persons as AssignPerson[] | undefined) ?? [];
      if (persons.length === 0) return 'no people yet';
      return persons
        .map((p) => `${p?.name || '?'} ${Number(p?.percentage) || 0}%`)
        .join(' · ');
    }
    case 'wait':
      return `${step.step_config.amount ?? '?'} ${step.step_config.unit ?? ''}`;
    case 'condition':
      return `when ${step.step_config.subject ?? '?'}`;
    case 'send_webhook':
      return (step.step_config.url as string) || 'no url';
    default:
      return '';
  }
}

// ------------------------------------------------------------
// Tree mutation helpers
// ------------------------------------------------------------

function insertAt(
  steps: BuilderStep[],
  parent: ParentScope,
  index: number,
  node: BuilderStep
): BuilderStep[] {
  if (parent.kind === 'root') {
    const copy = [...steps];
    copy.splice(index, 0, node);
    return copy;
  }
  return steps.map((s) => {
    if (s.cid !== parent.parentCid || !s.branches) return s;
    const list = [...s.branches[parent.branch]];
    list.splice(index, 0, node);
    return { ...s, branches: { ...s.branches, [parent.branch]: list } };
  });
}

function mapAtPath(
  steps: BuilderStep[],
  path: StepPath,
  updater: (s: BuilderStep) => BuilderStep
): BuilderStep[] {
  if (path.length === 0) return steps;
  const head = path[0];
  const rest = path.slice(1);

  if (head.kind === 'root') {
    return steps.map((s, i) => {
      if (i !== head.index) return s;
      return rest.length === 0
        ? updater(s)
        : { ...s, branches: walkBranches(s.branches, rest, updater) };
    });
  }
  return steps.map((s) => {
    if (s.cid !== head.parentCid || !s.branches) return s;
    const bucket = s.branches[head.branch];
    const updated = bucket.map((child, i) => {
      if (i !== head.index) return child;
      return rest.length === 0
        ? updater(child)
        : { ...child, branches: walkBranches(child.branches, rest, updater) };
    });
    return { ...s, branches: { ...s.branches, [head.branch]: updated } };
  });
}

function walkBranches(
  branches: BuilderStep['branches'],
  path: StepPath,
  updater: (s: BuilderStep) => BuilderStep
): BuilderStep['branches'] {
  if (!branches) return branches;
  const head = path[0];
  if (head.kind !== 'branch') return branches;
  const bucket = branches[head.branch];
  const rest = path.slice(1);
  const updated = bucket.map((child, i) => {
    if (i !== head.index) return child;
    return rest.length === 0
      ? updater(child)
      : { ...child, branches: walkBranches(child.branches, rest, updater) };
  });
  return { ...branches, [head.branch]: updated };
}

function removeAt(steps: BuilderStep[], path: StepPath): BuilderStep[] {
  if (path.length === 0) return steps;
  const head = path[0];
  const rest = path.slice(1);
  if (head.kind === 'root') {
    if (rest.length === 0) return steps.filter((_, i) => i !== head.index);
    return steps.map((s, i) =>
      i !== head.index
        ? s
        : { ...s, branches: removeFromBranches(s.branches, rest) }
    );
  }
  return steps.map((s) => {
    if (s.cid !== head.parentCid || !s.branches) return s;
    const bucket = s.branches[head.branch];
    const next =
      rest.length === 0
        ? bucket.filter((_, i) => i !== head.index)
        : bucket.map((child, i) =>
            i !== head.index
              ? child
              : { ...child, branches: removeFromBranches(child.branches, rest) }
          );
    return { ...s, branches: { ...s.branches, [head.branch]: next } };
  });
}

function removeFromBranches(
  branches: BuilderStep['branches'],
  path: StepPath
): BuilderStep['branches'] {
  if (!branches) return branches;
  const head = path[0];
  if (head.kind !== 'branch') return branches;
  const rest = path.slice(1);
  const bucket = branches[head.branch];
  const next =
    rest.length === 0
      ? bucket.filter((_, i) => i !== head.index)
      : bucket.map((child, i) =>
          i !== head.index
            ? child
            : { ...child, branches: removeFromBranches(child.branches, rest) }
        );
  return { ...branches, [head.branch]: next };
}

function moveAt(
  steps: BuilderStep[],
  path: StepPath,
  direction: -1 | 1
): BuilderStep[] {
  if (path.length === 0) return steps;
  const head = path[0];
  const rest = path.slice(1);
  const swap = <T,>(arr: T[], i: number) => {
    const j = i + direction;
    if (j < 0 || j >= arr.length) return arr;
    const copy = [...arr];
    [copy[i], copy[j]] = [copy[j], copy[i]];
    return copy;
  };
  if (head.kind === 'root') {
    if (rest.length === 0) return swap(steps, head.index);
    return steps.map((s, i) =>
      i !== head.index
        ? s
        : { ...s, branches: moveInBranches(s.branches, rest, direction) }
    );
  }
  return steps.map((s) => {
    if (s.cid !== head.parentCid || !s.branches) return s;
    const bucket = s.branches[head.branch];
    const next = rest.length === 0 ? swap(bucket, head.index) : bucket;
    return { ...s, branches: { ...s.branches, [head.branch]: next } };
  });
}

function moveInBranches(
  branches: BuilderStep['branches'],
  path: StepPath,
  direction: -1 | 1
): BuilderStep['branches'] {
  if (!branches) return branches;
  const head = path[0];
  if (head.kind !== 'branch') return branches;
  const rest = path.slice(1);
  const bucket = branches[head.branch];
  const swap = <T,>(arr: T[], i: number) => {
    const j = i + direction;
    if (j < 0 || j >= arr.length) return arr;
    const copy = [...arr];
    [copy[i], copy[j]] = [copy[j], copy[i]];
    return copy;
  };
  const next = rest.length === 0 ? swap(bucket, head.index) : bucket;
  return { ...branches, [head.branch]: next };
}

// ------------------------------------------------------------
// Serialize builder tree → API payload (flattened shape)
// ------------------------------------------------------------

interface ApiStep {
  step_type: string;
  step_config: Record<string, unknown>;
  branches?: { yes?: ApiStep[]; no?: ApiStep[] };
}

export function toApiSteps(steps: BuilderStep[]): ApiStep[] {
  return steps.map((s) => ({
    step_type: s.step_type,
    step_config: s.step_config,
    branches: s.branches
      ? { yes: toApiSteps(s.branches.yes), no: toApiSteps(s.branches.no) }
      : undefined,
  }));
}

/**
 * Convert server-returned step tree (from loadStepsTree) into the
 * builder-local shape with client ids.
 */
export interface ServerStepNode {
  id: string;
  step_type: string;
  step_config: Record<string, unknown>;
  branches: { yes: ServerStepNode[]; no: ServerStepNode[] };
}

export function fromServerSteps(nodes: ServerStepNode[]): BuilderStep[] {
  return nodes.map((n) => ({
    cid: cid(),
    step_type: n.step_type as AutomationStepType,
    step_config: n.step_config ?? {},
    branches:
      n.step_type === 'condition'
        ? {
            yes: fromServerSteps(n.branches?.yes ?? []),
            no: fromServerSteps(n.branches?.no ?? []),
          }
        : undefined,
  }));
}
