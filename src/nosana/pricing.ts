import { type Result, ok, err } from "../lib/result.ts";

export interface GatewayMarket {
  readonly address: string;
  readonly slug: string;
  readonly name: string;
  readonly type: string;
  readonly usdPerHour: number;
}

export interface RentQuote {
  readonly market: GatewayMarket;
  readonly durationMinutes: number;
  readonly nosanaCostAtomic: bigint;
  readonly amountAtomic: bigint;
}

export const USDC_DECIMALS = 6;
const ATOMIC_PER_USD = 1_000_000n;
const ATOMIC_PER_CENT = 10_000n;
const ATOMIC_PER_NOSANA_DEBIT_STEP = 1_000n;
const BASIS_POINTS_PER_WHOLE = 10_000n;
const MINUTES_PER_HOUR = 60n;

export const parseMarketRecord = (record: unknown): Result<GatewayMarket> => {
  if (typeof record !== "object" || record === null) {
    return err("market record is not an object");
  }
  const { address, slug, name, type, usd_reward_per_hour } = record as Record<string, unknown>;
  if (typeof address !== "string" || address === "" || typeof slug !== "string" || slug === "") {
    return err("market record has no address or slug");
  }
  if (typeof usd_reward_per_hour !== "number" || !(usd_reward_per_hour > 0) || !Number.isFinite(usd_reward_per_hour)) {
    return err(`market ${address} has no positive usd_reward_per_hour`);
  }
  return ok({
    address,
    slug,
    name: typeof name === "string" ? name : slug,
    type: typeof type === "string" ? type : "",
    usdPerHour: usd_reward_per_hour,
  });
};

const divideRoundingUp = (numerator: bigint, denominator: bigint): bigint => (numerator + denominator - 1n) / denominator;

// A credit job debits usd_reward_per_hour times its timeout, rounded up to
// $0.001, and refunds the unused time when it ends. The market's
// network_fee_percentage is not billed on credit jobs (sourceRef: GET
// /credits/transactions on client-manager, read 2026-12-19, four jobs).
export const computeRentQuote = (market: GatewayMarket, durationMinutes: number, markupBasisPoints: number): RentQuote => {
  const microUsdPerHour = BigInt(Math.round(market.usdPerHour * Number(ATOMIC_PER_USD)));
  const baseCostScaled = microUsdPerHour * BigInt(durationMinutes);
  const nosanaCostAtomic = divideRoundingUp(baseCostScaled, MINUTES_PER_HOUR * ATOMIC_PER_NOSANA_DEBIT_STEP) * ATOMIC_PER_NOSANA_DEBIT_STEP;
  const amountAtomic = divideRoundingUp(
    baseCostScaled * (BASIS_POINTS_PER_WHOLE + BigInt(markupBasisPoints)),
    MINUTES_PER_HOUR * BASIS_POINTS_PER_WHOLE,
  );
  return { market, durationMinutes, nosanaCostAtomic, amountAtomic };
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
