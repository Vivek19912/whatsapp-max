import { describe, expect, it } from "vitest";

import { parseStoredBalanceFunds } from "./balance";

describe("parseStoredBalanceFunds — strict prepaid display parsing", () => {
  it("parses labelled available-funds statements", () => {
    expect(parseStoredBalanceFunds("Available balance: ₹1,23,456.78", "INR")).toEqual({ amount: 123456.78, currency: "INR" });
    expect(parseStoredBalanceFunds("Available Funds INR 500", "INR")).toEqual({ amount: 500, currency: "INR" });
    expect(parseStoredBalanceFunds("Available balance: $1,234.56", "USD")).toEqual({ amount: 1234.56, currency: "USD" });
    expect(parseStoredBalanceFunds("Saldo disponível (R$1.234,56)", "BRL")).toEqual({ amount: 1234.56, currency: "BRL" });
    expect(parseStoredBalanceFunds("Available balance: €1.234,56", "EUR")).toEqual({ amount: 1234.56, currency: "EUR" });
  });

  it("verifies an identifiable zero balance", () => {
    expect(parseStoredBalanceFunds("Available balance: ₹0.00", "INR")).toEqual({ amount: 0, currency: "INR" });
  });

  it("rejects bare figures with no funds meaning — including bare zeros", () => {
    expect(parseStoredBalanceFunds("₹1,23,456.78", "INR")).toBeNull();
    expect(parseStoredBalanceFunds("INR 500", "INR")).toBeNull();
    expect(parseStoredBalanceFunds("₹0.00", "INR")).toBeNull();
    expect(parseStoredBalanceFunds("Rs. 0.00", "INR")).toBeNull();
    expect(parseStoredBalanceFunds("$1,234.56", "USD")).toBeNull();
    expect(parseStoredBalanceFunds("R$1.234,56", "BRL")).toBeNull();
  });

  it("rejects ambiguous, multi-figure and marker-less strings", () => {
    // Two figures (e.g. masked card digits plus an amount) — never guess.
    expect(parseStoredBalanceFunds("Card ending 1234 · Available balance ₹500.00", "INR")).toBeNull();
    // No currency marker of the account's currency.
    expect(parseStoredBalanceFunds("Available balance: 500.00", "INR")).toBeNull();
    expect(parseStoredBalanceFunds("Available balance: $500.00", "INR")).toBeNull();
    // Ambiguous separators and negatives.
    expect(parseStoredBalanceFunds("Available balance: ₹1.234", "INR")).toBeNull();
    expect(parseStoredBalanceFunds("Available balance: ₹-5", "INR")).toBeNull();
    expect(parseStoredBalanceFunds("", "INR")).toBeNull();
    expect(parseStoredBalanceFunds(null, "INR")).toBeNull();
    expect(parseStoredBalanceFunds("Available balance: ₹100", "XX1")).toBeNull();
    expect(parseStoredBalanceFunds("Available balance: ₹100", null)).toBeNull();
  });

  it("only accepts the account's own currency marker", () => {
    expect(parseStoredBalanceFunds("Verfügbares Guthaben: €1.234,56", "EUR")).toEqual({ amount: 1234.56, currency: "EUR" });
    expect(parseStoredBalanceFunds("Available balance: €1.234,56", "USD")).toBeNull();
  });
});
