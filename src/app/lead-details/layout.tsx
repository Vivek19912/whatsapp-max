// ============================================================
// /lead-details/[token] layout — minimal public shell outside
// both (auth) and (dashboard), like /join: the page must render
// for anonymous visitors holding a bearer link, with no login
// redirect in either direction.
//
// Privacy metadata mirrors /join:
//   - robots noindex/nofollow (also disallowed in robots.ts)
//   - Referrer-Policy: no-referrer so the token in the URL path
//     can never leak via Referer to any loaded resource.
// The page itself loads no third-party resources or analytics.
// ============================================================

import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default function LeadDetailsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-start justify-center bg-background px-4 py-6 sm:items-center sm:py-10">
      <div className="w-full max-w-md">{children}</div>
    </div>
  );
}
