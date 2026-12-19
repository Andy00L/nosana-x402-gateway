import { type Result, ok, err } from "../lib/result.ts";

export interface GatewayMarket {
  readonly address: string;
  readonly slug: string;
  readonly name: string;
  readonly type: string;
  readonly usdPerHour: number;
  readonly networkFeePercent: number;
}

export interface RentQuote {
  readonly market: GatewayMarket;
  readonly durationMinutes: number;
  readonly amountAtomic: bigint;
}

export const USDC_DECIMALS = 6;
const ATOMIC_PER_USD = 1_000_000n;
const ATOMIC_PER_CENT = 10_000n;
const BASIS_POINTS_PER_WHOLE = 10_000n;
const MINUTES_PER_HOUR = 60n;

export const parseMarketRecord = (record: unknown): Result<GatewayMarket> => {
  if (typeof record !== "object" || record === null) {
    return err("market record is not an object");
  }
  const { address, slug, name, type, usd_reward_per_hour, network_fee_percentage } = record as Record<string, unknown>;
  if (typeof address !== "string" || address === "" || typeof slug !== "string" || slug === "") {
    return err("market record has no address or slug");
  }
  if (typeof usd_reward_per_hour !== "number" || !(usd_reward_per_hour > 0) || !Number.isFinite(usd_reward_per_hour)) {
    return err(`market ${address} has no positive usd_reward_per_hour`);
  }
  if (typeof network_fee_percentage !== "number" || !(network_fee_percentage >= 0 && network_fee_percentage <= 100)) {
    return err(`market ${address} has no network_fee_percentage between 0 and 100`);
  }
  return ok({
    address,
    slug,
    name: typeof name === "string" ? name : slug,
    type: typeof type === "string" ? type : "",
    usdPerHour: usd_reward_per_hour,
    networkFeePercent: network_fee_percentage,
  });
};

// Nosana lists usd_reward_per_hour before its network fee (sourceRef: nosana-kit
// commit "support the jobs program network fee release", 2026-11-19; reservations
// docs "prices before the network fee").
export const computeRentQuote = (market: GatewayMarket, durationMinutes: number): RentQuote => {
  const microUsdPerHour = BigInt(Math.round(market.usdPerHour * Number(ATOMIC_PER_USD)));
  const feeBasisPoints = BigInt(Math.round(market.networkFeePercent * 100));
  const numerator = microUsdPerHour * BigInt(durationMinutes) * (BASIS_POINTS_PER_WHOLE + feeBasisPoints);
  const denominator = MINUTES_PER_HOUR * BASIS_POINTS_PER_WHOLE;
  return { market, durationMinutes, amountAtomic: (numerator + denominator - 1n) / denominator };
};

export const formatAtomicUsd = (amountAtomic: bigint): string => {
  const wholeUsd = amountAtomic / ATOMIC_PER_USD;
  const fraction = (amountAtomic % ATOMIC_PER_USD).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return fraction ? `${wholeUsd}.${fraction}` : wholeUsd.toString();
};

// The credits balance is in USD dollars as a float (verified 2026-07-05: the
// schema comment says cents, the dashboard proves dollars). Floored to whole
// cents, the conservative direction, then integer math only.
export const creditsCoverQuote = (availableUsd: number, amountAtomic: bigint, floorCents: number): boolean => {
  const availableCents = availableUsd > 0 ? BigInt(Math.floor(availableUsd * 100)) : 0n;
  return availableCents * ATOMIC_PER_CENT - amountAtomic >= BigInt(floorCents) * ATOMIC_PER_CENT;
};
