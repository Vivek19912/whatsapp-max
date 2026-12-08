'use client';

import { useEffect, useState } from 'react';

/**
 * Reactive mobile-viewport flag for the Workspace mobile layout.
 *
 * Matches the Tailwind `md` breakpoint boundary used across the app:
 * viewports narrower than 768px render the mobile lead list + bottom
 * sheet, while tablet (>=768px) and desktop keep the existing table.
 * SSR-safe: renders `false` on the server/first paint (desktop markup),
 * then syncs on mount. The Workspace table is conditionally rendered
 * (never hidden with CSS), so a mismatch can never leave the desktop
 * table mounted behind the mobile layout.
 */
export function useIsMobile(breakpointPx = 768): boolean {
  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return;
    }
    const query = window.matchMedia(`(max-width: ${breakpointPx - 1}px)`);
    const sync = () => setIsMobile(query.matches);
    sync();
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', sync);
      return () => query.removeEventListener('change', sync);
    }
    // Legacy Safari fallback.
    query.addListener(sync);
    return () => query.removeListener(sync);
  }, [breakpointPx]);

  return isMobile;
}
