import { describe, expect, it } from "vitest";

import {
  RELEASED_EMAIL_DOMAIN,
  isReleasedPlaceholderEmail,
  releasedPlaceholderEmail,
} from "./released-email";

const UUID = "aa2229bf-200b-4930-baee-e99b85baf939";

describe("released-email placeholder", () => {
  it("uses the full UUID with the reserved domain", () => {
    expect(releasedPlaceholderEmail(UUID)).toBe(
      `removed-${UUID}@${RELEASED_EMAIL_DOMAIN}`,
    );
  });

  it("normalizes case and whitespace", () => {
    expect(releasedPlaceholderEmail(`  ${UUID.toUpperCase()} `)).toBe(
      `removed-${UUID}@deleted.invalid`,
    );
  });

  it("refuses non-UUID input instead of minting an imprecise placeholder", () => {
    expect(() => releasedPlaceholderEmail("sales1@travelixy.com")).toThrow();
    expect(() => releasedPlaceholderEmail("")).toThrow();
    expect(() => releasedPlaceholderEmail("aa2229bf")).toThrow();
  });

  it("recognizes placeholders and rejects ordinary mail", () => {
    expect(
      isReleasedPlaceholderEmail(`removed-${UUID}@deleted.invalid`),
    ).toBe(true);
    expect(isReleasedPlaceholderEmail("sales1@travelixy.com")).toBe(false);
    expect(isReleasedPlaceholderEmail(`removed-${UUID}@travelixy.com`)).toBe(
      false,
    );
    expect(isReleasedPlaceholderEmail("removed-xyz@deleted.invalid")).toBe(
      false,
    );
  });
});
