import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { type GatewayMarket, computeRentQuote, creditsCoverQuote, formatAtomicUsd, parseMarketRecord } from "../src/nosana/pricing.ts";

const marketAt = (usdPerHour: number, networkFeePercent: number): GatewayMarket => ({
  address: "Market1111111111111111111111111111111111111",
  slug: "test-market",
  name: "Test",
  type: "PREMIUM",
  usdPerHour,
  networkFeePercent,
});

test("a quote is never below Nosana's price plus fee and at most one atomic unit above it", () => {
  fc.assert(
    fc.property(
      fc.double({ min: 0.000001, max: 100, noNaN: true }),
      fc.integer({ min: 0, max: 10_000 }),
      fc.integer({ min: 1, max: 1440 }),
      (usdPerHour, feeBasisPoints, durationMinutes) => {
        const { amountAtomic } = computeRentQuote(marketAt(usdPerHour, feeBasisPoints / 100), durationMinutes);
        const microUsdPerHour = BigInt(Math.round(usdPerHour * 1_000_000));
        const exactCostScaled = microUsdPerHour * BigInt(durationMinutes) * BigInt(10_000 + feeBasisPoints);
        const quoteScaled = amountAtomic * 600_000n;
        expect(quoteScaled >= exactCostScaled).toBe(true);
        expect(quoteScaled - exactCostScaled < 600_000n).toBe(true);
      },
    ),
  );
});

test("the mainnet sign-off price still matches before the fee and gains exactly 10% with it", () => {
  expect(computeRentQuote(marketAt(0.0436, 0), 5).amountAtomic).toBe(3634n);
  expect(computeRentQuote(marketAt(0.0436, 10), 5).amountAtomic).toBe(3997n);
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

test("market records without a positive price or a sane fee are refused", () => {
  const base = { address: "A", slug: "s", name: "n", type: "t", usd_reward_per_hour: 0.1, network_fee_percentage: 10 };
  expect(parseMarketRecord(base).ok).toBe(true);
  for (const broken of [{ usd_reward_per_hour: 0 }, { usd_reward_per_hour: Number.NaN }, { network_fee_percentage: -1 }, { network_fee_percentage: 101 }, { slug: "" }]) {
    expect(parseMarketRecord({ ...base, ...broken }).ok).toBe(false);
  }
});
