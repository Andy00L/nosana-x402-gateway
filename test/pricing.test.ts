import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { type GatewayMarket, computeRentQuote, creditsCoverQuote, formatAtomicUsd, parseMarketRecord } from "../src/nosana/pricing.ts";

const marketAt = (usdPerHour: number): GatewayMarket => ({
  address: "Market1111111111111111111111111111111111111",
  slug: "test-market",
  name: "Test",
  type: "PREMIUM",
  usdPerHour,
});

test("the agent pays Nosana's cost plus the markup, rounded up by less than one atomic unit, and Nosana's debit is the cost rounded up to $0.001", () => {
  fc.assert(
    fc.property(
      fc.double({ min: 0.000001, max: 100, noNaN: true }),
      fc.integer({ min: 0, max: 10_000 }),
      fc.integer({ min: 1, max: 1440 }),
      (usdPerHour, markupBasisPoints, durationMinutes) => {
        const { amountAtomic, nosanaCostAtomic } = computeRentQuote(marketAt(usdPerHour), durationMinutes, markupBasisPoints);
        const baseCostScaled = BigInt(Math.round(usdPerHour * 1_000_000)) * BigInt(durationMinutes);
        const exactPriceScaled = baseCostScaled * BigInt(10_000 + markupBasisPoints);
        expect(amountAtomic * 600_000n >= exactPriceScaled).toBe(true);
        expect(amountAtomic * 600_000n - exactPriceScaled < 600_000n).toBe(true);
        expect(nosanaCostAtomic % 1_000n).toBe(0n);
        expect(nosanaCostAtomic * 60n >= baseCostScaled).toBe(true);
        expect(nosanaCostAtomic * 60n - baseCostScaled < 60_000n).toBe(true);
      },
    ),
  );
});

test("a 10% markup keeps the mainnet sign-off price, and no markup charges Nosana's rate alone", () => {
  expect(computeRentQuote(marketAt(0.0436), 5, 0).amountAtomic).toBe(3634n);
  expect(computeRentQuote(marketAt(0.0436), 5, 1000).amountAtomic).toBe(3997n);
  expect(computeRentQuote(marketAt(0.0436), 5, 1000).nosanaCostAtomic).toBe(4000n);
});

test("credits are read as dollars, not cents (commit 0348581 regression)", () => {
  expect(creditsCoverQuote(50.13, 10_000_000n, 0)).toBe(true);
  expect(creditsCoverQuote(50.13, 50_140_000n, 0)).toBe(false);
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 10_000_000 }), fc.integer({ min: 0, max: 100_000 }), fc.bigInt({ min: 1n, max: 10_000_000_000n }), (availableCents, floorCents, amountAtomic) => {
      const covered = creditsCoverQuote(availableCents / 100, amountAtomic, floorCents);
      const remainingAtomic = BigInt(availableCents) * 10_000n - amountAtomic;
      expect(covered).toBe(remainingAtomic >= BigInt(floorCents) * 10_000n);
    }),
  );
});

test("formatted USD amounts parse back to the exact atomic amount", () => {
  fc.assert(
    fc.property(fc.bigInt({ min: 0n, max: 10n ** 15n }), (amountAtomic) => {
      const [wholePart = "", fractionPart = ""] = formatAtomicUsd(amountAtomic).split(".");
      expect(BigInt(wholePart) * 1_000_000n + BigInt(fractionPart.padEnd(6, "0"))).toBe(amountAtomic);
    }),
  );
});

test("market records without a positive price, an address or a slug are refused", () => {
  const base = { address: "A", slug: "s", name: "n", type: "t", usd_reward_per_hour: 0.1 };
  expect(parseMarketRecord(base).ok).toBe(true);
  for (const broken of [{ usd_reward_per_hour: 0 }, { usd_reward_per_hour: Number.NaN }, { usd_reward_per_hour: Number.POSITIVE_INFINITY }, { address: "" }, { slug: "" }]) {
    expect(parseMarketRecord({ ...base, ...broken }).ok).toBe(false);
  }
});
