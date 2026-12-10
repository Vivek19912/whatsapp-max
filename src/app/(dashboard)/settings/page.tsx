'use client';

import { useEffect, useMemo, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAuth } from '@/hooks/use-auth';
import { useIsMobile } from '@/hooks/use-is-mobile';
import { useTheme } from '@/hooks/use-theme';
import { FONTS } from '@/lib/themes';
import { canEditSettings } from '@/lib/auth/roles';
import { SettingsRail } from '@/components/settings/settings-rail';
import { SettingsOverview } from '@/components/settings/settings-overview';
import { ProfileForm } from '@/components/settings/profile-form';
import { ConnectedNumberPanel } from '@/components/settings/connected-number-panel';
import { SecurityPanel } from '@/components/settings/security-panel';
import { AppearancePanel } from '@/components/settings/appearance-panel';
import { NotificationsPanel } from '@/components/settings/notifications-panel';
import { WhatsAppConfig } from '@/components/settings/whatsapp-config';
import { CallRecorderPanel } from '@/components/settings/call-recorder-panel';
import { ReminderNumberSettings } from
'@/components/settings/reminder-number-panel';
import { BusinessProfileSettings } from '@/components/settings/business-profile';
import { TravelCrmSettings } from '@/components/settings/travel-crm-settings';
import { PlusWorkspaceSettings } from '@/components/settings/plus-workspace-settings';
import { MetaIntegrationSettings } from '@/components/settings/meta-integration-settings';
import { MetaLeadSheetsSettings } from '@/components/settings/meta-lead-sheets-settings';
import { SettingsPanelHead } from '@/components/settings/settings-panel-head';
import { FieldsAndTagsPanel } from '@/components/settings/fields-and-tags-panel';
import { MobileWhatsappPrefCard } from '@/components/workspace/workspace-mobile-whatsapp';
import { DealsSettings } from '@/components/settings/deals-settings';
import { ApiKeysSettings } from '@/components/settings/api-keys-settings';
import { WebhookSettings } from '@/components/settings/webhook-settings';
import {
  resolveSection,
  SECTION_META,
  SETTINGS_SECTIONS,
  type SettingsSection,
} from '@/components/settings/settings-sections';

export default function SettingsPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { accountRole } = useAuth();
  const isMobileViewport = useIsMobile();
  const { mode, font } = useTheme();
  const fontName = FONTS.find((item) => item.id === font)?.name ?? font;
  const isAdmin = accountRole ? canEditSettings(accountRole) : false;
  const isOwner = accountRole === 'owner';

  const visibleSections = useMemo(() => {
    const set = new Set<SettingsSection>();
    for (const s of SETTINGS_SECTIONS) {
      const group = SECTION_META[s].group;
      if (s === 'connected-number' && !isOwner) continue;
      if (s === 'security' && !isAdmin) continue;
      // Business Profile lives under the Account rail group for placement
      // (directly below Your profile) but stays admin-only as before —
      // the `account` group below is otherwise visible to every role.
      if (s === 'business-profile' && !isAdmin) continue;
      // Reminder settings are personal: every agent manages their OWN
      // WhatsApp number + fallback template (server-scoped to the
      // authenticated user), so agents must see this section.
      if (s === 'reminder-number') {
        if (isAdmin || accountRole === 'agent') set.add(s);
        continue;
      }
      if (group === 'top' || group === 'account' || isAdmin) set.add(s);
    }
    return set;
  }, [isAdmin, isOwner, accountRole]);

  // Legacy deep link: Team Members moved to /team-members.
  // Redirect instead of rendering a duplicate page; every other
  // tab resolves exactly as before.
  const rawTab = searchParams.get('tab');
  useEffect(() => {
    if (rawTab === 'members') router.replace('/team-members');
  }, [rawTab, router]);

  // The URL (`?tab=`) is the single source of truth for the active
  // section — deep-linkable, and it keeps the existing links in the
  // app sidebar/header working. Legacy tab values (tags, custom-fields)
  // resolve onto their new home; unknown/empty → the Overview landing.
  const resolved = resolveSection(rawTab);
  const section = visibleSections.has(resolved) ? resolved : 'overview';

  const go = (next: SettingsSection) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', next);
    router.replace(`/settings?${params.toString()}`, { scroll: false });
  };

  // Cheap, fetch-free rail hints. The Overview landing carries the
  // full live status/counts; the rail just surfaces the two that are
  // already in context.
  const hints: Partial<Record<SettingsSection, ReactNode>> = useMemo(
    () => ({
      appearance: `${mode.charAt(0).toUpperCase() + mode.slice(1)} · ${fontName}`,
    }),
    [mode, fontName],
  );

  const panel: Record<SettingsSection, ReactNode> = {
    overview: <SettingsOverview onSelect={go} visibleSections={visibleSections} />,
    profile: <ProfileForm />,
    'connected-number': <ConnectedNumberPanel />,
    security: <SecurityPanel />,
    appearance: <AppearancePanel />,
    notifications: <NotificationsPanel />,
    whatsapp: <WhatsAppConfig />,
    'call-recorder': <CallRecorderPanel />,
    'reminder-number': <ReminderNumberSettings />,
    'business-profile': <BusinessProfileSettings />,
    'travel-crm': <TravelCrmSettings />,
    'plus-workspace': <PlusWorkspaceSettings />,
    'meta-lead-ads': <MetaIntegrationSettings />,
    'google-sheets-meta': (
      <section className="space-y-5">
        <SettingsPanelHead
          title="Google Sheets — Meta Lead Ads"
          description="Google account connection for Meta Lead Ads Workspace tables. Each table's spreadsheet, worksheet tab, and columns are configured separately from the Workspace page (“Configure Sheet”), with its own spreadsheet, worksheet, and columns. Meta-only — Flow Tables are never synced here."
        />
        <MetaLeadSheetsSettings />
      </section>
    ),
    fields: <FieldsAndTagsPanel />,
    deals: <DealsSettings />,
    api: <ApiKeysSettings />,
     webhooks: <WebhookSettings />
  };

  return (
    <div>
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-foreground">
          Settings
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Everything in one place — your account and your workspace. Pick a
          section to manage it.
        </p>
        {/* Mobile-only: which app the mobile Workspace WhatsApp
            button opens. Desktop and tablet render nothing here. */}
        {isMobileViewport ? (
          <div className="mt-6">
            <MobileWhatsappPrefCard />
          </div>
        ) : null}
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[236px_minmax(0,1fr)] lg:items-start">
        <SettingsRail active={section} onSelect={go} hints={hints} visibleSections={visibleSections} showSheetsLinks={isOwner} showFlowsLink={isOwner} />
        <div className="min-w-0">{panel[section]}</div>
      </div>
    </div>
  );
}
