import { afterEach, expect, test } from "bun:test";
import * as fc from "fast-check";
import { X402PaymentHandler } from "x402-solana/server";
import { getDefaultTokenAsset } from "x402-solana/utils";
import { NETWORKS } from "../src/config.ts";
import { buildPaymentRequiredBody, classifySettleAnswer, createFacilitator, selectFeePayer } from "../src/payment/facilitator.ts";
import { computeRentQuote } from "../src/nosana/pricing.ts";
import { startFakeUpstreams, UPSTREAM_HOSTS } from "../dev/fakeUpstreams.ts";
import supportedFixture from "../dev/fixtures/facilitator-supported.json";

const PLAUSIBLE_SIGNATURE = "4nVCqPSq28qcVcbBCYEK84DfKThMdy5JGeofW9r3dMrDprLjS8j6NQBtabR3GewiXtRMpttKUtrHeYJwubTPJ3TE";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("only a success answer with a real signature counts as settled, and an answer that names a transaction is never a rejection", () => {
  const settleAnswer = fc.record(
    {
      success: fc.oneof(fc.boolean(), fc.constant("true"), fc.constant(null)),
      transaction: fc.oneof(fc.constant(""), fc.constant(PLAUSIBLE_SIGNATURE), fc.string({ maxLength: 10 })),
      errorReason: fc.oneof(fc.constant("settlement_pending"), fc.constant("insufficient_funds"), fc.string({ maxLength: 8 })),
    },
    { requiredKeys: [] },
  );
  fc.assert(
    fc.property(settleAnswer, (answer) => {
      const outcome = classifySettleAnswer(answer);
      expect(outcome.kind === "settled").toBe(answer.success === true && answer.transaction === PLAUSIBLE_SIGNATURE);
      if (typeof answer.transaction === "string" && answer.transaction !== "") {
        expect(outcome.kind).not.toBe("rejected");
      }
      if (answer.errorReason === "settlement_pending") {
        expect(outcome.kind).not.toBe("rejected");
      }
    }),
  );
});

test("x402-solana 2.0.4 reports a facilitator 502 on /settle as a plain rejection, the bug this gateway no longer inherits", async () => {
  globalThis.fetch = Object.assign(async () => new Response("bad gateway", { status: 502 }), { preconnect: realFetch.preconnect });
  const handler = new X402PaymentHandler({ network: "solana", treasuryAddress: "7BF8eaGq9hgJGQcauqZyDwkfF9ZViHomwvnLnjw7ABLw", facilitatorUrl: "https://facilitator.example" });
  const libraryAnswer = await handler.settlePayment(Buffer.from("{}").toString("base64"), {} as never);
  expect(libraryAnswer).toMatchObject({ success: false, errorReason: "unexpected_settle_error" });
  globalThis.fetch = realFetch;
  const fakeUpstreams = startFakeUpstreams();
  fakeUpstreams.controls.latencyScale = 0;
  fakeUpstreams.controls.settleBehavior = "http-502-after-broadcast";
  const facilitator = createFacilitator(`${fakeUpstreams.url}/${UPSTREAM_HOSTS.facilitator}`, NETWORKS.mainnet, "7BF8eaGq9hgJGQcauqZyDwkfF9ZViHomwvnLnjw7ABLw");
  const requirements = await facilitator.buildRequirements(computeRentQuote({ address: "a", slug: "s", name: "n", type: "t", usdPerHour: 1, networkFeePercent: 10 }, 5), "http://gateway/rent");
  expect(requirements.ok).toBe(true);
  if (requirements.ok) {
    expect((await facilitator.settle({}, requirements.value)).kind).toBe("unknown");
  }
  fakeUpstreams.stop();
});

test("the fee payer comes from the matching network, where x402-solana 2.0.4 picks the mainnet signer on devnet", async () => {
  expect(selectFeePayer(supportedFixture, NETWORKS.mainnet)).toEqual({ ok: true, value: "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww" });
  expect(selectFeePayer(supportedFixture, NETWORKS.devnet)).toEqual({ ok: true, value: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4" });
  globalThis.fetch = Object.assign(async () => Response.json(supportedFixture), { preconnect: realFetch.preconnect });
  const devnetHandler = new X402PaymentHandler({ network: "solana-devnet", treasuryAddress: "7BF8eaGq9hgJGQcauqZyDwkfF9ZViHomwvnLnjw7ABLw", facilitatorUrl: "https://facilitator.example" });
  const libraryRequirements = await devnetHandler.createPaymentRequirements({ amount: "1", asset: getDefaultTokenAsset("solana-devnet") }, "http://gateway/rent");
  expect(libraryRequirements.extra?.feePayer).toBe("CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww");
});

test("on mainnet the requirements and the 402 body are byte-identical to x402-solana's", async () => {
  globalThis.fetch = Object.assign(async () => Response.json(supportedFixture), { preconnect: realFetch.preconnect });
  const treasury = "7BF8eaGq9hgJGQcauqZyDwkfF9ZViHomwvnLnjw7ABLw";
  const quote = computeRentQuote({ address: "a", slug: "nvidia-3060", name: "NVIDIA 3060", type: "PREMIUM", usdPerHour: 0.0436, networkFeePercent: 10 }, 5);
  const resourceUrl = "http://gateway.example/rent";
  const handler = new X402PaymentHandler({ network: "solana", treasuryAddress: treasury, facilitatorUrl: "https://facilitator.example", defaultTimeoutSeconds: 300 });
  const libraryRequirements = await handler.createPaymentRequirements(
    {
      amount: quote.amountAtomic.toString(),
      asset: getDefaultTokenAsset("solana"),
      description: `Nosana GPU rental: ${quote.market.name} for ${quote.durationMinutes} minutes`,
      mimeType: "application/json",
      maxTimeoutSeconds: 300,
    },
    resourceUrl,
  );
  const ourRequirements = await createFacilitator("https://facilitator.example", NETWORKS.mainnet, treasury).buildRequirements(quote, resourceUrl);
  expect(ourRequirements.ok).toBe(true);
  if (ourRequirements.ok) {
    expect(JSON.stringify(ourRequirements.value)).toBe(JSON.stringify(libraryRequirements));
    expect(JSON.stringify(buildPaymentRequiredBody(ourRequirements.value))).toBe(
      JSON.stringify(handler.create402Response(libraryRequirements, resourceUrl).body),
    );
  }
});
