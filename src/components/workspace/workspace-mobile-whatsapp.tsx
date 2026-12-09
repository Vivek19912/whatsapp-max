'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Check, ChevronDown } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useAuth } from '@/hooks/use-auth';
import {
  isDialablePhoneNumber,
  normalizeDialNumber,
} from '@/lib/dial/validation';
import { WhatsappIcon } from '@/components/icons/whatsapp-icon';
import { MobileBottomSheet } from '@/components/workspace/workspace-mobile-editors';

/**
 * External WhatsApp app chat — mobile Workspace footer action.
 *
 * Opens the lead's chat directly in the installed WhatsApp or
 * WhatsApp Business phone app. This is intentionally NOT the Inbox
 * deep link: it requires no linked conversation and no WhatsApp
 * Cloud API integration, sends nothing, and creates nothing — it
 * only navigates the device to the existing app (or its wa.me
 * fallback page) with the lead's phone number.
 */

// ---------------------------------------------------------------------------
// App identity + preference model (pure, unit-tested).
// ---------------------------------------------------------------------------

export type WhatsappExternalApp = 'whatsapp' | 'whatsapp-business';

/** Stored footer-button behaviour. 'ask' shows the chooser every tap. */
export type WhatsappAppPreference = 'ask' | WhatsappExternalApp;

export const WHATSAPP_PACKAGE_IDS: Record<WhatsappExternalApp, string> = {
  whatsapp: 'com.whatsapp',
  'whatsapp-business': 'com.whatsapp.w4b',
};

export const WHATSAPP_APP_LABELS: Record<WhatsappExternalApp, string> = {
  whatsapp: 'WhatsApp',
  'whatsapp-business': 'WhatsApp Business',
};

const PREF_KEY_PREFIX = 'leadfix:wa-app';

/** Device-local preference key, scoped per account + user so one
 *  user's choice never leaks to another user on a shared device. */
export function waAppPrefKey(
  accountId: string | null | undefined,
  userId: string | null | undefined
): string {
  return `${PREF_KEY_PREFIX}:${accountId ?? 'noacct'}:${userId ?? 'nouser'}`;
}

function isValidPreference(value: unknown): value is WhatsappAppPreference {
  return value === 'ask' || value === 'whatsapp' || value === 'whatsapp-business';
}

function storage(): Storage | null {
  // typeof-check (never a bare global read) so node/test runtimes
  // without a DOM simply report "no storage" instead of throwing.
  // Callers treat null as ask / best-effort.
  try {
    const ls =
      typeof localStorage !== 'undefined'
        ? (localStorage as Storage | undefined)
        : undefined;
    return ls ?? null;
  } catch {
    return null;
  }
}

/** Stored preference, 'ask' when unset, corrupt, or unreadable. */
export function readWaAppPreference(
  accountId: string | null | undefined,
  userId: string | null | undefined
): WhatsappAppPreference {
  try {
    const raw = storage()?.getItem(waAppPrefKey(accountId, userId));
    return isValidPreference(raw) ? raw : 'ask';
  } catch {
    return 'ask';
  }
}

/** Persist a preference for this account + user only. */
export function writeWaAppPreference(
  accountId: string | null | undefined,
  userId: string | null | undefined,
  pref: WhatsappAppPreference
): void {
  try {
    if (pref === 'ask') {
      storage()?.removeItem(waAppPrefKey(accountId, userId));
      return;
    }
    storage()?.setItem(waAppPrefKey(accountId, userId), pref);
  } catch {
    // Private mode / blocked storage: choosing still works for
    // this tap; it just isn't remembered.
  }
}

// ---------------------------------------------------------------------------
// Phone + deep-link construction (pure, unit-tested).
//
// Number handling reuses the Dial validation/normalization (never
// invents a country code, strips separators) and only drops the
// leading '+' because wa.me/intents want bare digits.
// ---------------------------------------------------------------------------

/** Bare international digits for wa.me / intent URLs, or null. */
export function waDigits(raw: string | null | undefined): string | null {
  if (!isDialablePhoneNumber(raw)) return null;
  const digits = normalizeDialNumber(raw).replace(/\D/g, '');
  return digits ? digits : null;
}

/** Universal click-to-chat link (fallback + non-Android path). */
export function buildWaMeUrl(raw: string | null | undefined): string | null {
  const digits = waDigits(raw);
  if (!digits) return null;
  return `https://wa.me/${digits}`;
}

/**
 * Android intent URL targeting ONE installed app by package.
 * Opens that app's chat directly (never the app home screen).
 * Includes an S.browser_fallback_url so a missing app falls back
 * to the wa.me page instead of a dead end. Must be assigned to
 * window.location.href from within the tap handler.
 */
export function buildAndroidIntentUrl(
  app: WhatsappExternalApp,
  raw: string | null | undefined
): string | null {
  const digits = waDigits(raw);
  if (!digits) return null;
  const fallback = encodeURIComponent(`https://wa.me/${digits}`);
  return (
    `intent://send?phone=${digits}` +
    `#Intent;scheme=whatsapp;package=${WHATSAPP_PACKAGE_IDS[app]};` +
    `S.browser_fallback_url=${fallback};end`
  );
}

export type ChatPlatform = 'android' | 'ios' | 'other';

/** Platform from a user-agent string (pure for tests; the component
 *  passes navigator.userAgent). */
export function platformFromUA(ua: string | null | undefined): ChatPlatform {
  if (!ua) return 'other';
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  return 'other';
}

export interface ExternalChatLaunch {
  /** Exact URL to navigate to from the tap handler. */
  url: string;
  /** How the URL opens the chat. */
  via: 'intent' | 'universal';
  /** Toast copy shown at launch (never claims more than it does). */
  toast: string;
}

/**
 * Resolve how tapping opens the chat. Android gets the
 * package-targeted intent (exact app); every other platform gets
 * the universal wa.me link (the OS picks the installed app).
 * Returns null when the number can't produce a chat URL.
 */
export function resolveExternalChatLaunch(
  app: WhatsappExternalApp,
  raw: string | null | undefined,
  platform: ChatPlatform
): ExternalChatLaunch | null {
  if (platform === 'android') {
    const url = buildAndroidIntentUrl(app, raw);
    if (!url) return null;
    return {
      url,
      via: 'intent',
      toast: `Opening ${WHATSAPP_APP_LABELS[app]}…`,
    };
  }
  const url = buildWaMeUrl(raw);
  if (!url) return null;
  return {
    url,
    via: 'universal',
    toast: 'Opening chat in WhatsApp…',
  };
}

// ---------------------------------------------------------------------------
// Footer button + "Open with" sheet.
// ---------------------------------------------------------------------------

function currentPlatform(): ChatPlatform {
  if (typeof navigator === 'undefined') return 'other';
  return platformFromUA(navigator.userAgent);
}

function launchExternalChat(app: WhatsappExternalApp, phone: string | null): boolean {
  const launch = resolveExternalChatLaunch(app, phone, currentPlatform());
  if (!launch) {
    toast.error('No valid phone number for this lead.');
    return false;
  }
  // Toast first so the confirmation is visible even as navigation
  // starts, then direct assignment in the tap handler: no popup to
  // block, no new tab — the OS takes over (app or fallback page).
  toast.info(launch.toast);
  window.location.href = launch.url;
  return true;
}

export function MobileWhatsappAppSheet({
  onClose,
  onPick,
  selected,
}: {
  onClose: () => void;
  /** (app, remember) from a full-width option tap. */
  onPick: (app: WhatsappExternalApp, remember: boolean) => void;
  /** Currently remembered app, if any — shown with a checkmark. */
  selected: WhatsappAppPreference;
}) {
  const [remember, setRemember] = useState(false);
  const nonAndroid = currentPlatform() !== 'android';
  const options: WhatsappExternalApp[] = ['whatsapp', 'whatsapp-business'];
  return (
    <MobileBottomSheet
      title="Open with"
      onClose={onClose}
      footer={
        <label
          htmlFor="mws-wa-remember"
          className="flex min-h-[48px] flex-1 cursor-pointer items-center gap-3 text-left"
        >
          <input
            id="mws-wa-remember"
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            className="size-5 shrink-0 accent-[var(--primary)]"
          />
          <span className="text-foreground text-sm font-medium">
            Remember my choice
          </span>
        </label>
      }
    >
      <div className="flex flex-col gap-1 px-4 pt-1 pb-2">
        {options.map((app) => (
          <button
            key={app}
            type="button"
            onClick={() => onPick(app, remember)}
            aria-label={`Open chat in ${WHATSAPP_APP_LABELS[app]}`}
            className="flex min-h-[52px] w-full items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-muted active:bg-muted"
          >
            <WhatsappIcon size={26} aria-hidden />
            <span className="text-foreground flex-1 text-[15px] font-medium">
              {WHATSAPP_APP_LABELS[app]}
            </span>
            {selected === app ? (
              <Check className="text-primary size-5 shrink-0" aria-label="Selected" />
            ) : null}
          </button>
        ))}
        {nonAndroid ? (
          <p className="text-muted-foreground px-2 pt-1 text-xs">
            Your device will open the chat in the installed WhatsApp app.
          </p>
        ) : null}
      </div>
    </MobileBottomSheet>
  );
}

/**
 * Mobile footer WhatsApp button: opens the lead's chat in the
 * installed phone app (never the Inbox, never wa.me-in-a-tab).
 * A split button: the main area launches the remembered app (or
 * opens the chooser when undecided); the chevron always re-opens
 * the chooser so the preference can be changed. Invalid numbers
 * keep the grey disabled look with the actual reason on tap.
 */
export function MobileWhatsappLauncher({
  phone,
  disabledClassName,
  splitClassName,
  splitMainClassName,
  splitDividerClassName,
  splitMenuClassName,
}: {
  phone: string | null;
  /** Grey single-button look for numbers that can't open a chat. */
  disabledClassName: string;
  /** Green split container (main area + divider + chevron area). */
  splitClassName: string;
  /** Tappable main area (icon + selected app name). */
  splitMainClassName: string;
  /** Subtle vertical separator between the two areas. */
  splitDividerClassName: string;
  /** Tappable chevron area that re-opens the chooser. */
  splitMenuClassName: string;
}) {
  const { accountId, user } = useAuth();
  const userId = user?.id ?? null;
  const [sheetOpen, setSheetOpen] = useState(false);
  // Read live on every render (cheap sync read): picks made here or
  // in Settings take effect immediately without extra state sync.
  const pref = readWaAppPreference(accountId, userId);
  const dialable = isDialablePhoneNumber(phone);

  const launch = useCallback(
    (app: WhatsappExternalApp) => launchExternalChat(app, phone),
    [phone]
  );

  const openSheet = useCallback(() => {
    setSheetOpen(true);
  }, []);

  const openPreferredOrSheet = useCallback(() => {
    if (pref === 'whatsapp' || pref === 'whatsapp-business') {
      launch(pref);
      return;
    }
    openSheet();
  }, [pref, launch, openSheet]);

  const pickFromSheet = useCallback(
    (app: WhatsappExternalApp, remember: boolean) => {
      // Split-button contract: any explicit pick becomes the saved
      // preference (sheet checkmark + main label follow it). The
      // Remember checkbox is kept for sheet reuse; it no longer gates
      // persistence here.
      void remember;
      writeWaAppPreference(accountId, userId, app);
      setSheetOpen(false);
      launch(app);
    },
    [accountId, userId, launch]
  );

  if (!dialable) {
    return (
      <button
        type="button"
        aria-disabled="true"
        title="No valid phone number for this lead."
        className={disabledClassName}
        onClick={(e) => {
          e.stopPropagation();
          toast.info('No valid phone number for this lead.');
        }}
      >
        <WhatsappIcon size={20} className="mr-2" aria-hidden />
        WhatsApp
      </button>
    );
  }

  const mainLabel = pref === 'ask' ? 'WhatsApp' : WHATSAPP_APP_LABELS[pref];
  return (
    <>
      <div className={splitClassName}>
        <button
          type="button"
          aria-label={`Open chat in ${mainLabel}`}
          className={splitMainClassName}
          onClick={(e) => {
            e.stopPropagation();
            openPreferredOrSheet();
          }}
        >
          <WhatsappIcon size={20} className="mr-2" aria-hidden />
          {mainLabel}
        </button>
        <span className={splitDividerClassName} aria-hidden="true" />
        <button
          type="button"
          aria-label="Choose WhatsApp app"
          title="Choose WhatsApp app"
          className={splitMenuClassName}
          onClick={(e) => {
            e.stopPropagation();
            openSheet();
          }}
        >
          <ChevronDown className="size-5" aria-hidden />
        </button>
      </div>
      {sheetOpen ? (
        <MobileWhatsappAppSheet
          onClose={() => setSheetOpen(false)}
          onPick={pickFromSheet}
          selected={pref}
        />
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Mobile-only preference card (rendered only under useIsMobile).
// Ask every time === reset (stored key removed).
// ---------------------------------------------------------------------------

export function MobileWhatsappPrefCard() {
  const { accountId, user } = useAuth();
  const userId = user?.id ?? null;
  const [pref, setPref] = useState<WhatsappAppPreference>(() =>
    readWaAppPreference(accountId, userId)
  );

  // Re-read when the account/user resolves after load.
  useEffect(() => {
    setPref(readWaAppPreference(accountId, userId));
  }, [accountId, userId]);

  const choose = (next: WhatsappAppPreference) => {
    writeWaAppPreference(accountId, userId, next);
    setPref(next);
    toast.success(
      next === 'ask'
        ? 'WhatsApp will ask which app to use.'
        : `WhatsApp will open in ${WHATSAPP_APP_LABELS[next as WhatsappExternalApp]}.`
    );
  };

  const options: Array<{ value: WhatsappAppPreference; label: string }> = [
    { value: 'ask', label: 'Ask every time' },
    { value: 'whatsapp', label: 'WhatsApp' },
    { value: 'whatsapp-business', label: 'WhatsApp Business' },
  ];

  return (
    <section aria-label="WhatsApp app preference">
      <h2 className="text-foreground text-base font-semibold">WhatsApp app</h2>
      <p className="text-muted-foreground mt-1 text-sm">
        Choose which app the mobile Workspace WhatsApp button opens. Saved on
        this device only.
      </p>
      <div className="mt-3 flex flex-col gap-1" role="radiogroup" aria-label="WhatsApp app preference">
        {options.map((o) => {
          const selected = pref === o.value;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => choose(o.value)}
              className={cn(
                'flex min-h-[48px] w-full items-center gap-3 rounded-xl px-3 text-left transition-colors hover:bg-muted active:bg-muted',
                selected && 'bg-muted'
              )}
            >
              {o.value === 'ask' ? null : (
                <WhatsappIcon size={22} aria-hidden />
              )}
              <span className="text-foreground flex-1 text-sm font-medium">
                {o.label}
              </span>
              {selected ? (
                <span aria-hidden className="text-primary text-base leading-none">✓</span>
              ) : null}
            </button>
          );
        })}
      </div>
    </section>
  );
}
