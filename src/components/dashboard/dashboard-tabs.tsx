'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Infinity as InfinityIcon, LayoutGrid } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { cn } from '@/lib/utils';

export type DashboardTab = 'overview' | 'ads';

export const DASHBOARD_OVERVIEW_HREF = '/meta-lead-ads/dashboard';
export const DASHBOARD_ADS_HREF = '/meta-ads-analytics';

/**
 * Active subtab derived purely from the URL — the sidebar uses the
 * same rule to keep Dashboard highlighted on both subtabs.
 */
export function getDashboardTab(pathname: string | null): DashboardTab {
  return pathname != null && pathname.startsWith(DASHBOARD_ADS_HREF) ? 'ads' : 'overview';
}

const tabClass = (isActive: boolean) =>
  cn(
    // Minimal underline tabs: no filled background, no heavy borders.
    'flex shrink-0 items-center gap-1.5 border-b-2 px-1 py-2.5 text-sm whitespace-nowrap transition-colors',
    isActive
      ? 'border-primary font-medium text-primary'
      : 'border-transparent text-muted-foreground hover:border-muted-foreground/30 hover:text-foreground',
  );

/**
 * Shared Dashboard subtab bar, rendered by both the Overview page
 * (/meta-lead-ads/dashboard) and the Meta Ads Analytics page
 * (/meta-ads-analytics). Real links — each route keeps its own
 * implementation and data fetching, so the Overview tab never
 * triggers Meta Ads requests and vice versa.
 *
 * The Meta Ads Analytics tab mirrors the old sidebar gate: owners
 * only. Route/API authorization is unchanged and still enforced
 * server-side.
 */
export function DashboardTabs() {
  const pathname = usePathname();
  const { accountRole, profileLoading } = useAuth();
  const active = getDashboardTab(pathname);
  const showAds = !profileLoading && accountRole === 'owner';

  return (
    <nav aria-label="Dashboard views" className="border-b border-border">
      <div className="flex gap-6 overflow-x-auto">
        <Link
          href={DASHBOARD_OVERVIEW_HREF}
          aria-current={active === 'overview' ? 'page' : undefined}
          className={tabClass(active === 'overview')}
        >
          <LayoutGrid className="size-4 shrink-0" aria-hidden="true" />
          Overview
        </Link>
        {showAds ? (
          <Link
            href={DASHBOARD_ADS_HREF}
            aria-current={active === 'ads' ? 'page' : undefined}
            className={tabClass(active === 'ads')}
          >
            <InfinityIcon className="size-4 shrink-0" aria-hidden="true" />
            Meta Ads Analytics
          </Link>
        ) : null}
      </div>
    </nav>
  );
}
