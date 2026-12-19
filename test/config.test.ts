import { expect, test } from "bun:test";
import { CONNECTION_IDLE_TIMEOUT_SECONDS, UPSTREAM_TIMEOUTS_MS, loadGatewayConfig } from "../src/config.ts";
import { RESUME_AFTER_SECONDS } from "../src/payment/checkout.ts";
import { STALE_RESERVATION_SECONDS } from "../src/payment/ledger.ts";

const VALID_ENVIRONMENT = {
  TREASURY_WALLET_ADDRESS: "7BF8eaGq9hgJGQcauqZyDwkfF9ZViHomwvnLnjw7ABLw",
  JWT_SECRET: "a".repeat(64),
};

test("an operator markup of 0 to 100 percent with two decimals loads as basis points", () => {
  const markupsInBasisPoints = ["0", "7.5", "12.25", "100"].map((markupText) => {
    const config = loadGatewayConfig({ ...VALID_ENVIRONMENT, OPERATOR_MARKUP_PERCENT: markupText });
    return config.ok ? config.value.operatorMarkupBasisPoints : null;
  });
  expect(markupsInBasisPoints).toEqual([0, 750, 1225, 10_000]);
});

test("a minimal environment loads with devnet defaults and empty values count as unset", () => {
  const config = loadGatewayConfig({ ...VALID_ENVIRONMENT, PORT: "", MIN_CREDITS_FLOOR_CENTS: "", OPERATOR_MARKUP_PERCENT: "", TRUST_PROXY: "", NOSANA_API_KEY: "" });
  expect(
    config.ok && [config.value.network.name, config.value.port, config.value.minCreditsFloorCents, config.value.operatorMarkupBasisPoints, config.value.trustProxy, config.value.nosanaApiKey],
  ).toEqual(["devnet", 3000, 0, 1000, false, null]);
});

test("each malformed setting is refused at startup with its own message", () => {
  const brokenSettings: Record<string, string>[] = [
    { NOSANA_X402_NETWORK: "testnet" },
    { TREASURY_WALLET_ADDRESS: "not-a-key" },
    { JWT_SECRET: "short" },
    { MIN_CREDITS_FLOOR_CENTS: "1.5" },
    { MIN_CREDITS_FLOOR_CENTS: "-1" },
    { OPERATOR_MARKUP_PERCENT: "-1" },
    { OPERATOR_MARKUP_PERCENT: "100.01" },
    { OPERATOR_MARKUP_PERCENT: "1.234" },
    { OPERATOR_MARKUP_PERCENT: "ten" },
    { TRUST_PROXY: "ture" },
    { PORT: "3000abc" },
    { PORT: "70000" },
  ];
  const messages = brokenSettings.map((brokenSetting) => {
    const config = loadGatewayConfig({ ...VALID_ENVIRONMENT, ...brokenSetting });
    expect(config.ok).toBe(false);
    return config.ok ? "" : config.reason.split(" ")[0];
  });
  expect(new Set(messages).size).toBe(7);
});

test("the slowest possible paid request still answers before Bun closes the idle connection (audit A5)", () => {
  const slowestPaidChainMs =
    UPSTREAM_TIMEOUTS_MS.marketsRead +
    Math.max(UPSTREAM_TIMEOUTS_MS.queueRead, UPSTREAM_TIMEOUTS_MS.jobRead) +
    UPSTREAM_TIMEOUTS_MS.feePayerRead +
    Math.max(UPSTREAM_TIMEOUTS_MS.verify, UPSTREAM_TIMEOUTS_MS.creditsRead, UPSTREAM_TIMEOUTS_MS.pin) +
    UPSTREAM_TIMEOUTS_MS.settle +
    UPSTREAM_TIMEOUTS_MS.fulfillTotal;
  expect(slowestPaidChainMs).toBeLessThan(CONNECTION_IDLE_TIMEOUT_SECONDS * 1000);
  expect(CONNECTION_IDLE_TIMEOUT_SECONDS).toBeLessThanOrEqual(255);
});

test("the sweep resumes a settled row, and calls a reservation stale, only after the request holding it has given up", () => {
  expect(RESUME_AFTER_SECONDS * 1000).toBeGreaterThan(UPSTREAM_TIMEOUTS_MS.fulfillTotal);
  expect(STALE_RESERVATION_SECONDS * 1000).toBeGreaterThan(UPSTREAM_TIMEOUTS_MS.settle);
});
