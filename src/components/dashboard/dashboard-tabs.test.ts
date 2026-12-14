import { describe, expect, it } from 'vitest';

import {
  DASHBOARD_ADS_HREF,
  DASHBOARD_OVERVIEW_HREF,
  getDashboardTab,
} from './dashboard-tabs';

describe('dashboard subtabs — URL mapping', () => {
  it('defaults to overview for the dashboard route and unknown paths', () => {
    expect(getDashboardTab('/meta-lead-ads/dashboard')).toBe('overview');
    expect(getDashboardTab('/')).toBe('overview');
    expect(getDashboardTab(null)).toBe('overview');
  });

  it('selects the ads tab for the Meta Ads Analytics route', () => {
    expect(getDashboardTab('/meta-ads-analytics')).toBe('ads');
    expect(getDashboardTab('/meta-ads-analytics?foo=bar')).toBe('ads');
  });

  it('links both subtabs to the existing preserved URLs', () => {
    expect(DASHBOARD_OVERVIEW_HREF).toBe('/meta-lead-ads/dashboard');
    expect(DASHBOARD_ADS_HREF).toBe('/meta-ads-analytics');
  });
});
