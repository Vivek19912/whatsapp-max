// Available Balance — prepaid stored-funds parsing + lightweight fetcher.
//
// Source of truth (per Meta docs + live verification): the ad account's
// funding_source_details entry with type == 20 (STORED_BALANCE); the
// *display_string* of that entry carries the human-readable funds
// figure. `balance` is the bill due (never funds), spend_cap /
// amount_spent are limits/counters (never funds), coupons are excluded.
//
// The parser below is deliberately strict: a figure is returned ONLY
// when the string is identifiable as an available-funds statement —
// exactly one monetary amount, adjacent to a marker of the account's
// own currency, in an unambiguous format, AND carrying an explicit
// available-funds label (balance/funds wording). A bare number —
// including a bare zero — is never enough on its own. Anything else
// yields null (caller renders N/A): never a fabricated number,
// never a divisor guess: display strings already express major units,
// so no minor-unit conversion is applied here at all.
export interface ParsedStoredFunds {
  amount: number;
  currency: string;
}

// Words that identify a display string as an available-funds statement
// (matched case-insensitively as substrings). Kept intentionally narrow:
// without one of these, the figure cannot be tied to available funds,
// so the result is N/A rather than a guess.
const FUNDS_SEMANTIC_MARKERS = [
  "available", // EN
  "balance", // EN
  "fund", // EN (funds, funding)
  "saldo", // PT/ES/IT
  "dispon", // PT/ES/FR (disponível, disponible, disponible)
  "guthaben", // DE (account balance/credit)
  "verfügbar", // DE (available)
  "prepaid", // EN
  "pré-pag", // PT
  "prepag", // PT (unaccented)
];

const CURRENCY_MARKERS: Record<string, string[]> = {
  INR: ["₹", "INR", "Rs.", "Rs"],
  USD: ["$", "USD"],
  EUR: ["€", "EUR"],
  GBP: ["£", "GBP"],
  BRL: ["R$", "BRL"],
};

// Currencies whose everyday formatting uses a decimal comma. Everywhere
// else a lone comma is a thousands separator (or malformed input).
const DECIMAL_COMMA_CURRENCIES = new Set(["EUR", "BRL"]);

function parseToken(token: string, currency: string): number | null {
  const hasDot = token.includes(".");
  const hasComma = token.includes(",");
  let normalized: string | null = null;
  if (hasDot && hasComma) {
    // Rightmost separator is the decimal mark; the other groups thousands.
    const lastDot = token.lastIndexOf(".");
    const lastComma = token.lastIndexOf(",");
    if (lastDot > lastComma) {
      normalized = token.replace(/,/g, "");
    } else {
      normalized = token.replace(/\./g, "").replace(/,/g, ".");
    }
    if (!/^\d+\.\d+$/.test(normalized)) return null;
  } else if (hasComma) {
    const parts = token.split(",");
    if (parts.length > 2 || !parts.every((p) => /^\d+$/.test(p))) return null;
    const trailing = parts[1] ?? "";
    if (parts.length === 2 && trailing.length === 3) {
      normalized = parts.join(""); // thousands group, e.g. Indian "1,234"
    } else if (
      parts.length === 2 &&
      (trailing.length === 1 || trailing.length === 2) &&
      DECIMAL_COMMA_CURRENCIES.has(currency)
    ) {
      normalized = `${parts[0]}.${trailing}`; // decimal comma locale
    } else {
      return null; // Ambiguous or malformed — never guess.
    }
  } else if (hasDot) {
    const parts = token.split(".");
    if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) return null;
    if (parts[1].length === 0 || parts[1].length > 2) return null;
    normalized = token;
  } else {
    if (!/^\d+$/.test(token)) return null;
    normalized = token;
  }
  const n = Number(normalized);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/**
 * Extract verified prepaid funds from a STORED_BALANCE display string.
 * Returns null unless the string is identifiable as an available-funds
 * statement: exactly one monetary figure, adjacent to a marker of the
 * account's own currency, in an unambiguous format, AND carrying an
 * explicit funds label. Bare numbers (including bare zeros) never verify.
 */
export function parseStoredBalanceFunds(display: unknown, currency: unknown): ParsedStoredFunds | null {
  if (typeof display !== "string" || display.trim() === "") return null;
  if (typeof currency !== "string" || !/^[A-Za-z]{3}$/.test(currency)) return null;
  const code = currency.toUpperCase();
  const markers = CURRENCY_MARKERS[code] ?? [code];

  // Numeric tokens; spaces never join a token (French-style "1 234,56" is
  // therefore ambiguous by construction and yields null).
  const tokens = display.match(/-?\d+(?:[.,]\d+)*/g) ?? [];
  if (tokens.length !== 1) return null;
  const token = tokens[0];

  // The token must sit directly next to a marker of THIS account's
  // currency (at most one space between), on either side.
  const idx = display.indexOf(token);
  const before = display.slice(0, idx).replace(/\s+$/, "");
  const after = display.slice(idx + token.length).replace(/^\s+/, "");
  const adjacent = markers.some(
    (m) => before.endsWith(m) || after.startsWith(m),
  );
  if (!adjacent) return null;

  // The string must read as an available-funds statement, not merely
  // contain a number next to a currency symbol. This is what keeps a
  // bare figure (including a bare zero) from ever being labelled
  // verified: without funds semantics, the amount is N/A.
  const lowered = display.toLowerCase();
  const hasFundsMeaning = FUNDS_SEMANTIC_MARKERS.some((m) => lowered.includes(m));
  if (!hasFundsMeaning) return null;

  const amount = parseToken(token, code);
  if (amount === null) return null;
  return { amount, currency: code };
}

export type AdsBalanceResult =
  | { status: "verified"; amount: number; currency: string; fetchedAt: string }
  | { status: "postpaid"; amount: null; currency: string | null; fetchedAt: string }
  | { status: "unavailable"; amount: null; currency: string | null; fetchedAt: string };

export async function loadAdsBalance(adAccountId: string, signal?: AbortSignal): Promise<AdsBalanceResult> {
  const qs = new URLSearchParams({ ad_account: adAccountId });
  const res = await fetch(`/api/meta-ads-analytics/balance?${qs.toString()}`, { cache: "no-store", signal });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Balance request failed (${res.status}).`);
  }
  const body = (await res.json().catch(() => null)) as AdsBalanceResult | null;
  if (!body || (body.status !== "verified" && body.status !== "postpaid" && body.status !== "unavailable")) {
    throw new Error("Balance request failed.");
  }
  return body;
}
