import { describe, expect, it } from "vitest";

import {
  DEFAULT_SECTION,
  SECTION_META,
  resolveSection,
} from "./settings-sections";

describe("Settings default section (Your profile)", () => {
  it("makes Your profile the default landing", () => {
    expect(DEFAULT_SECTION).toBe("profile");
    expect(resolveSection(null)).toBe("profile");
    expect(resolveSection("")).toBe("profile");
    expect(resolveSection("unknown-tab")).toBe("profile");
  });

  it("normalizes legacy ?tab=overview to Your profile", () => {
    expect(resolveSection("overview")).toBe("profile");
  });

  it("hides Overview from the rail while keeping the section defined", () => {
    // Component/section stay intact (UI-only removal from navigation);
    // the rail simply never renders it, and its now-empty top group
    // renders nothing — no leftover spacing.
    expect(SECTION_META.overview.hideFromRail).toBe(true);
    expect(SECTION_META.overview.label).toBe("Overview");
    expect(SECTION_META.profile.label).toBe("Your profile");
  });

  it("keeps every other tab resolving exactly as before", () => {
    expect(resolveSection("profile")).toBe("profile");
    expect(resolveSection("appearance")).toBe("appearance");
    expect(resolveSection("meta-lead-ads")).toBe("meta-lead-ads");
    expect(resolveSection("tags")).toBe("fields");
    expect(resolveSection("custom-fields")).toBe("fields");
    expect(resolveSection("conversions-api")).toBe("meta-lead-ads");
    expect(resolveSection("members")).toBe("profile");
  });
});
