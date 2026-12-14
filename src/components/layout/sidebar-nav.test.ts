import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  navItems,
} from './sidebar';

const root = process.cwd();

describe('Features removal — sidebar', () => {
  it('contains no Features entry', () => {
    expect(navItems.some((i) => i.href === '/features')).toBe(false);
    expect(navItems.some((i) => i.label.toLowerCase() === 'features')).toBe(
      false
    );
  });

  it('leads with Dashboard, Call Analytics, then Workspace', () => {
    expect(navItems[0]).toMatchObject({ href: '/meta-lead-ads/dashboard', label: 'Dashboard' });
    expect(navItems[1]).toMatchObject({ href: '/calls', label: 'Call Analytics' });
    expect(navItems[2]).toMatchObject({ href: '/workspace', label: 'Workspace' });
  });

  it('follows the required sidebar order', () => {
    expect(navItems[3]).toMatchObject({ href: '/plus-workspace' });
    expect(navItems[4]).toMatchObject({ href: '/recordings' });
    expect(navItems[5]).toMatchObject({ href: '/inbox' });
    expect(navItems[6]).toMatchObject({ href: '/broadcasts' });
  });

  it('keeps every other entry in the required order', () => {
    expect(navItems.map((i) => i.href)).toEqual([
      '/meta-lead-ads/dashboard',
      '/calls',
      '/workspace',
      '/plus-workspace',
      '/recordings',
      '/inbox',
      '/broadcasts',
      '/quick-replies',
      '/followups',
      '/table-assignments',
      '/team-availability',
      '/chat-assignment',
    ]);
  });

  it('contains no Contacts entry', () => {
    expect(navItems.some((i) => i.href === '/contacts')).toBe(false);
    expect(navItems.some((i) => i.label.toLowerCase() === 'contacts')).toBe(
      false
    );
  });

  it('contains no AI Agents entry (sidebar-only visibility change)', () => {
    expect(navItems.some((i) => i.href === '/agents')).toBe(false);
    expect(navItems.some((i) => i.label.toLowerCase() === 'ai agents')).toBe(
      false
    );
  });

  it('contains no old Dashboard route entry (sidebar-only visibility change)', () => {
    // Exact href match only: the label 'Dashboard' now belongs to
    // the Meta Lead Ads route (/meta-lead-ads/dashboard), which
    // stays in the sidebar.
    expect(navItems.some((i) => i.href === '/dashboard')).toBe(false);
    expect(
      navItems.find((i) => i.href === '/meta-lead-ads/dashboard')?.label
    ).toBe('Dashboard');
  });

  it('moved Meta Ads Analytics inside Dashboard (no sidebar entry; pages untouched)', () => {
    // Active feature relocated as Dashboard subtabs — not retired.
    // The /meta-ads-analytics page, API route, RPCs, and data are
    // untouched and both URLs keep working.
    const hrefs = navItems.map((i) => i.href);
    expect(hrefs).not.toContain('/meta-ads-analytics');
    expect(
      navItems.some((i) => i.label === 'Meta Ads Analytics')
    ).toBe(false);
    expect(existsSync(join(root, 'src/app/(dashboard)/meta-ads-analytics/page.tsx'))).toBe(true);
    const tabsSrc = readFileSync(join(root, 'src/components/dashboard/dashboard-tabs.tsx'), 'utf8');
    expect(tabsSrc).toContain("DASHBOARD_ADS_HREF = '/meta-ads-analytics'");
    expect(tabsSrc).toContain("DASHBOARD_OVERVIEW_HREF = '/meta-lead-ads/dashboard'");
    const sidebarSrc = readFileSync(join(root, 'src/components/layout/sidebar.tsx'), 'utf8');
    expect(sidebarSrc).toContain('pathname.startsWith("/meta-ads-analytics")');
  });

  it('places Workspace third with no Beta badge', () => {
    expect(navItems[2]).toMatchObject({ href: '/workspace' });
    expect(navItems[2].beta ?? false).toBe(false);
  });

  it('places Chat Assignment last', () => {
    const hrefs = navItems.map((i) => i.href);
    expect(hrefs[hrefs.length - 1]).toBe('/chat-assignment');
  });

  it('shows Table Assignments after Reminders and only to owners', () => {
    const hrefs = navItems.map((i) => i.href);
    expect(hrefs.indexOf('/table-assignments')).toBe(hrefs.indexOf('/followups') + 1);
    expect(navItems.find((i) => i.href === '/table-assignments')?.label).toBe(
      'Table Assignments',
    );
    // Owner-only gate lives next to the other owner-only gates (the
    // API enforces 403 for everyone else — this is display-only).
    const sidebarSrc = readFileSync(join(root, 'src/components/layout/sidebar.tsx'), 'utf8');
    expect(sidebarSrc).toContain('if (item.href === "/table-assignments") return isOwner;');
  });

  it('shows Team Availability after Table Assignments and only to owners', () => {
    const hrefs = navItems.map((i) => i.href);
    expect(hrefs.indexOf('/team-availability')).toBe(hrefs.indexOf('/table-assignments') + 1);
    expect(navItems.find((i) => i.href === '/team-availability')?.label).toBe(
      'Team Availability',
    );
    const sidebarSrc = readFileSync(join(root, 'src/components/layout/sidebar.tsx'), 'utf8');
    expect(sidebarSrc).toContain('if (item.href === "/team-availability") return isOwner;');
  });

  it('contains no Team Performance entry (retired sidebar-only visibility change)', () => {
    // RETIRED — the /meta-lead-ads/team-performance page, API route,
    // RPCs, migrations, and historical data are untouched and the
    // direct URL keeps working — only its sidebar entry is gone for
    // all accounts and roles. Do not restore without explicit approval.
    const hrefs = navItems.map((i) => i.href);
    expect(hrefs).not.toContain('/meta-lead-ads/team-performance');
    expect(
      navItems.some((i) => i.label === 'Team Performance')
    ).toBe(false);
    expect(existsSync(join(root, 'src/app/(dashboard)/meta-lead-ads/team-performance/page.tsx'))).toBe(true);
  });

  it('contains no Templates entry (moved to Settings, sidebar-only visibility change)', () => {
    // The /templates page, route, APIs, and configuration are untouched —
    // only its sidebar entry is gone (it now lives in Settings as a
    // "Message Templates" rail link to the same page). Active feature:
    // not retired, no role gate.
    const hrefs = navItems.map((i) => i.href);
    expect(hrefs).not.toContain('/templates');
    expect(navItems.some((i) => i.label === 'Templates')).toBe(false);
    expect(existsSync(join(root, 'src/app/(dashboard)/templates/page.tsx'))).toBe(true);
    const railSrc = readFileSync(join(root, 'src/components/settings/settings-rail.tsx'), 'utf8');
    expect(railSrc).toContain("href: '/templates'");
    expect(railSrc).toContain('Message Templates');
  });

  it('contains no Automations entry (moved to Settings, sidebar-only visibility change)', () => {
    // The /automations page, route, APIs, and configuration are
    // untouched — only its sidebar entry is gone (it now lives in
    // Settings as a rail link to the same page).
    const hrefs = navItems.map((i) => i.href);
    expect(hrefs).not.toContain('/automations');
    expect(
      navItems.some((i) => i.label === 'Automations')
    ).toBe(false);
    expect(existsSync(join(root, 'src/app/(dashboard)/automations/page.tsx'))).toBe(true);
    const railSrc = readFileSync(join(root, 'src/components/settings/settings-rail.tsx'), 'utf8');
    expect(railSrc).toContain("href: '/automations'");
  });

  it('contains no Lead Assignment entry (sidebar-only visibility change)', () => {
    const hrefs = navItems.map((i) => i.href);
    expect(hrefs).not.toContain('/lead-assignment');
    expect(
      navItems.some((i) => i.label === 'Lead Assignment')
    ).toBe(false);
    expect(existsSync(join(root, 'src/app/(dashboard)/lead-assignment/page.tsx'))).toBe(true);
  });
});

describe('Flows moved to Settings (main sidebar clean)', () => {
  it('has no Flows entry in the main sidebar', () => {
    const hrefs = navItems.map((i) => i.href);
    expect(hrefs).not.toContain('/flows');
    expect(navItems.some((i) => i.label === 'Flows')).toBe(false);
  });

  it('keeps the Flows page (navigation-only move)', () => {
    // The page, routes, APIs, and configuration are untouched —
    // only the sidebar entry is gone (it now lives under
    // Settings → Workspace, above Google Sheets).
    expect(existsSync(join(root, 'src/app/(dashboard)/flows/page.tsx'))).toBe(true);
  });
});
describe('Features removal — route is gone', () => {
  it('has no /features route directory or page', () => {
    expect(existsSync(join(root, 'src/app/(dashboard)/features'))).toBe(false);
  });

  it('has no features-only components left', () => {
    expect(existsSync(join(root, 'src/components/features'))).toBe(false);
  });
});

describe('Contacts removal — sidebar and route are gone', () => {
  it('has no /contacts route directory or page', () => {
    expect(existsSync(join(root, 'src/app/(dashboard)/contacts'))).toBe(false);
  });

  it('points no dashboard quick action at the removed page', () => {
    expect(navItems.some((i) => i.href === '/contacts')).toBe(false);
  });
});

describe('Google Sheets moved to Settings (main sidebar clean)', () => {
  it('has no Google Sheets accordion helpers or markup anymore', () => {
    const sidebarSrc = readFileSync(join(root, 'src/components/layout/sidebar.tsx'), 'utf8');
    expect(sidebarSrc).not.toContain('GOOGLE SHEETS');
    expect(sidebarSrc).not.toContain('resolveSheetsOpen');
    expect(sidebarSrc).not.toContain('DEFAULT_SHEETS_COLLAPSED');
    expect(sidebarSrc).not.toContain('sheetsCollapsed');
  });

  it('shows no sheets group, header, or children', () => {
    const hrefs = navItems.map((i) => i.href);
    expect(hrefs).not.toContain('/data-export');
    expect(hrefs).not.toContain('/all-sheets');
    expect(
      navItems.some((i) => i.label.toLowerCase().includes('sheet'))
    ).toBe(false);
  });

  it('keeps the Flow Sheets and All Sheets pages (navigation-only move)', () => {
    // The pages, routes, APIs, and configuration are untouched —
    // only their sidebar entries are gone (they now live under
    // Settings → Workspace → Google Sheets).
    expect(existsSync(join(root, 'src/app/(dashboard)/data-export/page.tsx'))).toBe(true);
    expect(existsSync(join(root, 'src/app/(dashboard)/all-sheets/page.tsx'))).toBe(true);
  });
});

describe('Features removal — protected areas intact', () => {
  it('Google Sheets navigation moved out (pages untouched)', () => {
    const hrefs = navItems.map((i) => i.href);
    expect(hrefs).not.toContain('/data-export');
    expect(hrefs).not.toContain('/all-sheets');
  });

  it('Workspace navigation still present', () => {
    expect(navItems.map((i) => i.href)).toContain('/workspace');
  });

  it('Follow-ups navigation still present', () => {
    expect(navItems.map((i) => i.href)).toContain('/followups');
  });

  it('Dashboard route still exists (sidebar entry removed only)', () => {
    // The /dashboard page and route are untouched — only its
    // sidebar entry is gone.
    expect(existsSync(join(root, 'src/app/(dashboard)/dashboard'))).toBe(true);
  });
});
