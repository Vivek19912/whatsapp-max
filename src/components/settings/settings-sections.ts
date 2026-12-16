import {
  ArrowLeftRight,
  Bell,
  Coins,
  Download,
  Headset,
  Megaphone,
  KeyRound,
  LayoutGrid,
  Palette,
  Phone,
  PlugZap,
  Shield,
  Smartphone,
  Store,
  Table2,
  Tags,
  User,
  Webhook,
  type LucideIcon,
} from 'lucide-react';

/**
 * Settings information architecture for the redesigned page.
 *
 * The flat tab strip became a grouped left rail. The URL query param
 * stays `?tab=` (deep-linkable, and it keeps the existing links in
 * sidebar.tsx / header.tsx working) — we just map the old values onto
 * the new sections. "Your profile" is the default landing; the legacy
 * Overview section stays defined (component intact) but is hidden from
 * the rail and normalizes to Your profile.
 */
export const SETTINGS_SECTIONS = [
  'overview',
  'profile',
  'business-profile',
  'connected-number',
  'security',
  'appearance',
  'notifications',
  'travel-crm',
  'meta-lead-ads',
  'google-sheets-meta',
  'whatsapp',
  'call-recorder',
  'reminder-number',
  'fields',
  'deals',
  'api',
  'webhooks',
  'plus-workspace',
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export const DEFAULT_SECTION: SettingsSection = 'profile';

/** Rail grouping. `adminOnly` items are hidden for non-admins. */
export interface SectionMeta {
  id: SettingsSection;
  label: string;
  /**
   * Optional sidebar-only override. When set, the settings rail renders
   * this instead of `label`; every other surface keeps `label`.
   */
  railLabel?: string;
  icon: LucideIcon;
  group: 'top' | 'account' | 'integrations' | 'workspace';
  /**
   * When true the section stays reachable (deep-link + panel render)
   * but is omitted from the rail — used for navigation-only sections
   * like Deals.
   */
  hideFromRail?: boolean;
}

export const SECTION_META: Record<SettingsSection, SectionMeta> = {
  // Hidden from the rail (navigation-only removal): the section and its
  // SettingsOverview component stay defined and rendered nowhere by
  // default; ?tab=overview normalizes to Your profile in resolveSection.
  overview: { id: 'overview', label: 'Overview', icon: LayoutGrid, group: 'top', hideFromRail: true },
  profile: { id: 'profile', label: 'Your profile', icon: User, group: 'account' },
  'connected-number': {
    id: 'connected-number',
    label: 'Connected number',
    icon: Phone,
    group: 'account',
    hideFromRail: true,
  },
  security: { id: 'security', label: 'Login & security', icon: Shield, group: 'account' },
  appearance: { id: 'appearance', label: 'Appearance', icon: Palette, group: 'account' },  notifications: { id: 'notifications', label: 'Notifications', icon: Bell, group: 'account' },
  'travel-crm': { id: 'travel-crm', label: 'Travel Agency CRM', icon: ArrowLeftRight, group: 'integrations' },
  'meta-lead-ads': { id: 'meta-lead-ads', label: 'Meta', icon: Megaphone, group: 'integrations' },
  'google-sheets-meta': { id: 'google-sheets-meta', label: 'Google Sheets — Meta Lead Ads', icon: Table2, group: 'integrations', hideFromRail: true },
  whatsapp: { id: 'whatsapp', label: 'WhatsApp', icon: PlugZap, group: 'workspace' },
  'call-recorder': {
    id: 'call-recorder',
    label: 'Call Recorder',
    /** Sidebar-only text; the panel keeps `label`. */
    railLabel: 'Download Call Recorder app',
    icon: Download,
    group: 'workspace',
  },
  'reminder-number': { id: 'reminder-number', label: 'Reminder WhatsApp Number', icon: Smartphone, group: 'workspace' },
  'business-profile': { id: 'business-profile', label: 'Business Profile', icon: Store, group: 'account' },
  fields: { id: 'fields', label: 'Fields & tags', icon: Tags, group: 'workspace' },
  // Navigation-only: hidden from the left rail but still reachable
  // via deep-link/panel render — the underlying functionality,
  // routes, APIs, and components are untouched.
  deals: { id: 'deals', label: 'Deals & currency', icon: Coins, group: 'workspace', hideFromRail: true },
  api: { id: 'api', label: 'API keys', icon: KeyRound, group: 'workspace', hideFromRail: true },
   webhooks: { id: 'webhooks', label: 'Webhooks', icon: Webhook, group: 'workspace' },
  'plus-workspace': { id: 'plus-workspace', label: 'Workspace Plus', icon: Headset, group: 'workspace' },
};

export const RAIL_GROUPS: { label: string | null; group: SectionMeta['group'] }[] = [
  { label: null, group: 'top' },
  { label: 'Account', group: 'account' },
  { label: 'Integrations', group: 'integrations' },
  { label: 'Workspace', group: 'workspace' },
];

function isSection(value: string | null): value is SettingsSection {
  return !!value && (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

/**
 * Resolve a raw `?tab=` value to a section. Legacy tabs from the old
 * flat layout collapse onto their new home (Tags + Custom fields → the
 * merged "Fields & tags" section; the removed Overview subtab →
 * "Your profile"). Anything unknown falls back to Your profile.
 */
export function resolveSection(raw: string | null): SettingsSection {
  if (raw === 'overview') return 'profile';
  if (raw === 'tags' || raw === 'custom-fields') return 'fields';
  // DEAD FEATURE — Meta Conversions API UI. The "conversions-api" tab was
  // retired from Settings → Meta; old URLs pointing at it normalize to the
  // Meta (Lead capture) section so they safely open Lead capture.
  if (raw === 'conversions-api') return 'meta-lead-ads';
  if (isSection(raw)) return raw;
  return DEFAULT_SECTION;
}
