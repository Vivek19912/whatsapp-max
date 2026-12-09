import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  buildAndroidIntentUrl,
  buildWaMeUrl,
  MobileWhatsappAppSheet,
  MobileWhatsappLauncher,
  MobileWhatsappPrefCard,
  platformFromUA,
  readWaAppPreference,
  resolveExternalChatLaunch,
  waAppPrefKey,
  waDigits,
  WHATSAPP_APP_LABELS,
  writeWaAppPreference,
} from './workspace-mobile-whatsapp';

// ---------------------------------------------------------------------------
// External WhatsApp app launch — pure link/intent builders, per-user
// device preference, and static markup contracts. No network, no
// Inbox, no Cloud API. Actual app launching needs a physical device.
// ---------------------------------------------------------------------------

// Shared stubbed storage backing across suites (cleared per test).
const backing = new Map<string, string>();

beforeEach(() => {
  backing.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => void backing.set(k, v),
    removeItem: (k: string) => void backing.delete(k),
  } as unknown as Storage);
});

describe('waDigits', () => {
  it('normalizes Indian numbers with spaces and symbols', () => {
    expect(waDigits('91 95309 49306')).toBe('919530949306');
    expect(waDigits('+91-95309-49306')).toBe('919530949306');
    expect(waDigits('(919) 530-4930 ext 123')).toBe('9195304930');
  });
  it('passes international numbers through without adding a code', () => {
    expect(waDigits('+14155552671')).toBe('14155552671');
    expect(waDigits('14155552671')).toBe('14155552671');
  });
  it('rejects missing, placeholder and malformed numbers', () => {
    expect(waDigits(null)).toBeNull();
    expect(waDigits('')).toBeNull();
    expect(waDigits('n/a')).toBeNull();
    expect(waDigits('abc')).toBeNull();
    expect(waDigits('123')).toBeNull();
    expect(waDigits('0000000000')).toBeNull();
  });
});

describe('buildWaMeUrl', () => {
  it('builds a universal chat link without a plus sign', () => {
    expect(buildWaMeUrl('919530949306')).toBe('https://wa.me/919530949306');
    expect(buildWaMeUrl('+1 (415) 555-2671')).toBe('https://wa.me/14155552671');
  });
  it('returns null for invalid numbers', () => {
    expect(buildWaMeUrl('abc')).toBeNull();
    expect(buildWaMeUrl(null)).toBeNull();
  });
});

describe('buildAndroidIntentUrl', () => {
  it('targets WhatsApp by package with a wa.me fallback', () => {
    const url = buildAndroidIntentUrl('whatsapp', '919530949306')!;
    expect(url.startsWith('intent://send?phone=919530949306')).toBe(true);
    expect(url).toContain('scheme=whatsapp');
    expect(url).toContain('package=com.whatsapp');
    expect(url).toContain(
      'S.browser_fallback_url=' + encodeURIComponent('https://wa.me/919530949306')
    );
    expect(url.endsWith(';end')).toBe(true);
  });
  it('targets WhatsApp Business by package, never the same package', () => {
    const url = buildAndroidIntentUrl('whatsapp-business', '+14155552671')!;
    expect(url).toContain('package=com.whatsapp.w4b');
    expect(url).not.toContain('package=com.whatsapp;');
    expect(url).toContain('phone=14155552671');
  });
  it('returns null for invalid numbers', () => {
    expect(buildAndroidIntentUrl('whatsapp', null)).toBeNull();
    expect(buildAndroidIntentUrl('whatsapp-business', 'nope')).toBeNull();
  });
});

describe('platformFromUA', () => {
  it('classifies Android, iOS and desktop agents', () => {
    expect(
      platformFromUA(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36'
      )
    ).toBe('android');
    expect(
      platformFromUA(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 Version/17.2 Mobile/15E148 Safari/604.1'
      )
    ).toBe('ios');
    expect(
      platformFromUA('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15')
    ).toBe('ios');
    expect(
      platformFromUA('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120')
    ).toBe('other');
    expect(platformFromUA(null)).toBe('other');
    expect(platformFromUA('')).toBe('other');
  });
});

describe('resolveExternalChatLaunch', () => {
  it('uses the package-targeted intent on Android', () => {
    const launch = resolveExternalChatLaunch('whatsapp-business', '919530949306', 'android')!;
    expect(launch.via).toBe('intent');
    expect(launch.url).toContain('package=com.whatsapp.w4b');
  });
  it('uses the universal link on iOS and desktop without claiming an app', () => {
    for (const platform of ['ios', 'other'] as const) {
      const launch = resolveExternalChatLaunch('whatsapp-business', '919530949306', platform)!;
      expect(launch.via).toBe('universal');
      expect(launch.url).toBe('https://wa.me/919530949306');
      expect(launch.toast).not.toContain('Business');
    }
  });
  it('returns null for invalid numbers on every platform', () => {
    expect(resolveExternalChatLaunch('whatsapp', 'abc', 'android')).toBeNull();
    expect(resolveExternalChatLaunch('whatsapp', 'abc', 'ios')).toBeNull();
  });
});

describe('WhatsApp app preference (per-user device storage)', () => {
  beforeEach(() => {
    backing.clear();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => void backing.set(k, v),
      removeItem: (k: string) => void backing.delete(k),
    } as unknown as Storage);
  });

  it('keys preferences per account and user', () => {
    expect(waAppPrefKey('a1', 'u1')).not.toBe(waAppPrefKey('a1', 'u2'));
    expect(waAppPrefKey('a1', 'u1')).not.toBe(waAppPrefKey('a2', 'u1'));
  });

  it('defaults to ask, validates stored values, and resets cleanly', () => {
    expect(readWaAppPreference('a1', 'u1')).toBe('ask');
    writeWaAppPreference('a1', 'u1', 'whatsapp');
    expect(readWaAppPreference('a1', 'u1')).toBe('whatsapp');
    // Another user on the same device is unaffected.
    expect(readWaAppPreference('a1', 'u2')).toBe('ask');
    // Corrupt values fall back to ask.
    backing.set(waAppPrefKey('a1', 'u1'), 'signal');
    expect(readWaAppPreference('a1', 'u1')).toBe('ask');
    // Ask removes the stored key (reset).
    writeWaAppPreference('a1', 'u1', 'whatsapp-business');
    writeWaAppPreference('a1', 'u1', 'ask');
    expect(backing.has(waAppPrefKey('a1', 'u1'))).toBe(false);
    expect(readWaAppPreference('a1', 'u1')).toBe('ask');
  });
});

describe('MobileWhatsappAppSheet', () => {
  function sheet(selected: 'ask' | 'whatsapp' | 'whatsapp-business' = 'ask') {
    return renderToStaticMarkup(
      <MobileWhatsappAppSheet onClose={vi.fn()} onPick={vi.fn()} selected={selected} />
    );
  }
  it('shows the heading, close button, both apps and the remember option', () => {
    const out = sheet();
    expect(out).toContain('Open with');
    expect(out).toContain('aria-label="Close Open with editor"');
    expect(out).toContain('WhatsApp');
    expect(out).toContain('WhatsApp Business');
    expect(out).toContain('Remember my choice');
    expect(out).toContain('data-icon="whatsapp-brand"');
    // Entire rows are buttons (tappable), no text inputs (no keyboard).
    expect(out.match(/<button/g)?.length).toBeGreaterThanOrEqual(3);
    expect(out).not.toContain('type="text"');
    expect(out).not.toContain('<input type="search"');
  });
  it('marks only the currently selected app with a checkmark', () => {
    const wa = sheet('whatsapp');
    expect(wa.match(/aria-label="Selected"/g)?.length ?? 0).toBe(1);
    const biz = sheet('whatsapp-business');
    const bizRows = biz.split('aria-label="Selected"');
    expect(bizRows).toHaveLength(2);
    expect(biz.indexOf('aria-label="Selected"')).toBeGreaterThan(
      biz.indexOf('WhatsApp Business')
    );
    expect(sheet('ask')).not.toContain('aria-label="Selected"');
  });
});

describe('MobileWhatsappLauncher (split button)', () => {
  const launcherProps = {
    disabledClassName: 'wa-disabled',
    splitClassName: 'wa-split',
    splitMainClassName: 'wa-split-main',
    splitDividerClassName: 'wa-split-divider',
    splitMenuClassName: 'wa-split-menu',
  };
  function launcher(phone: string | null) {
    return renderToStaticMarkup(
      <MobileWhatsappLauncher phone={phone} {...launcherProps} />
    );
  }

  it('shows the selected app name on the main area plus an independent chevron', () => {
    backing.set(waAppPrefKey('noacct', 'nouser'), 'whatsapp-business');
    const out = launcher('919530949306');
    // Main area names the remembered app; chevron re-opens the chooser.
    expect(out).toContain('aria-label="Open chat in WhatsApp Business"');
    expect(out).toContain('aria-label="Choose WhatsApp app"');
    expect(out).toContain('wa-split-divider');
    expect(out).toContain(WHATSAPP_APP_LABELS['whatsapp-business']);
    backing.delete(waAppPrefKey('noacct', 'nouser'));
  });

  it('falls back to the generic label with no stored preference', () => {
    const out = launcher('919530949306');
    expect(out).toContain('aria-label="Open chat in WhatsApp"');
    expect(out).toContain('aria-label="Choose WhatsApp app"');
  });

  it('keeps the grey single button with the reason for invalid numbers', () => {
    const out = launcher('abc');
    expect(out).toContain('aria-disabled="true"');
    expect(out).toContain('title="No valid phone number for this lead."');
    expect(out).not.toContain('Choose WhatsApp app');
  });
});

describe('MobileWhatsappPrefCard', () => {
  it('offers ask-every-time plus both apps', () => {
    const out = renderToStaticMarkup(<MobileWhatsappPrefCard />);
    expect(out).toContain('WhatsApp app');
    expect(out).toContain('Ask every time');
    expect(out).toContain('WhatsApp Business');
  });
});
