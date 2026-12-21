import { afterEach, expect, test } from "bun:test";
import * as fc from "fast-check";
import { getJobExposedServices } from "@nosana/endpoints";
import { validateJobDefinition } from "@nosana/types";
import { X402PaymentHandler } from "x402-solana/server";
import { getDefaultTokenAsset } from "x402-solana/utils";
import supportedFixture from "../dev/fixtures/facilitator-supported.json";
import { type TestGateway, TEST_TREASURY, createPaymentHeader, startTestGateway } from "./harness.ts";

let running: TestGateway | null = null;
const realFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = realFetch;
  await running?.stop();
  running = null;
});

test("on mainnet the Rust gateway 402 requirements and body are byte-identical to x402-solana 2.0.4", async () => {
  running = await startTestGateway({ operatorMarkupPercent: "10" });
  const response = await running.postRent();
  expect(response.status).toBe(402);
  const headerJson = Buffer.from(response.headers.get("PAYMENT-REQUIRED") ?? "", "base64").toString("utf8");
  const parsed = JSON.parse(headerJson) as { accepts: [{ amount: string; extra: { resource: string; description: string } }] };
  const resourceUrl = parsed.accepts[0].extra.resource;

  globalThis.fetch = Object.assign(async () => Response.json(supportedFixture), { preconnect: realFetch.preconnect });
  const handler = new X402PaymentHandler({
    network: "solana",
    treasuryAddress: TEST_TREASURY,
    facilitatorUrl: "https://facilitator.example",
    defaultTimeoutSeconds: 300,
  });
  const libraryRequirements = await handler.createPaymentRequirements(
    {
      amount: parsed.accepts[0].amount,
      asset: getDefaultTokenAsset("solana"),
      description: parsed.accepts[0].extra.description,
      mimeType: "application/json",
      maxTimeoutSeconds: 300,
    },
    resourceUrl,
  );
  const libraryBody = handler.create402Response(libraryRequirements, resourceUrl).body;
  expect(headerJson).toBe(JSON.stringify(libraryBody));
});

test("derived expose URLs from the Rust gateway match @nosana/endpoints 3.2.4 across randomized job definitions", async () => {
  running = await startTestGateway();
  const exposeEntry = fc.oneof(
    fc.integer({ min: 80, max: 65000 }),
    fc.constantFrom("8080-8085", "9000-9010"),
    fc.record({ port: fc.integer({ min: 1000, max: 60000 }) }),
  );
  const jobArb = fc.array(
    fc.record({
      id: fc.stringMatching(/^[a-z][a-z0-9]{1,6}$/),
      port: exposeEntry,
      isPrivate: fc.boolean(),
    }),
    { minLength: 1, maxLength: 3 },
  );

  await fc.assert(
    fc.asyncProperty(jobArb, async (opSpecs) => {
      const seenIds = new Set<string>();
      const ops = opSpecs
        .filter((spec) => {
          if (seenIds.has(spec.id)) return false;
          seenIds.add(spec.id);
          return true;
        })
        .map((spec) => ({
          type: "container/run" as const,
          id: spec.id,
          args: { image: "nginx", expose: spec.port, private: spec.isPrivate },
        }));
      const jobDefinition = { version: "0.1", type: "container", ops };
      const res = await running!.postRent(createPaymentHeader(), {
        market: "nvidia-3060",
        duration_minutes: 60,
        job_definition: jobDefinition,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { deployment_id: string; endpoints: { url: string }[] };
      const expected = getJobExposedServices(jobDefinition as Parameters<typeof getJobExposedServices>[0], body.deployment_id)
        .filter((service) => service.hash !== "private")
        .map((service) => `https://${service.hash}.node.k8s.prd.nos.ci`);
      expect(body.endpoints.map((ep) => ep.url)).toEqual(expected);
    }),
    { numRuns: 20 },
  );
});

test("Rust job_definition validation agrees with @nosana/types 3.2.4 on valid and broken definitions", async () => {
  running = await startTestGateway();
  const cases: Array<{ label: string; jobDef: unknown }> = [
    { label: "minimal valid", jobDef: { version: "0.1", type: "container", ops: [{ type: "container/run", id: "web", args: { image: "nginx", expose: 80 } }] } },
    { label: "valid range", jobDef: { version: "0.1", ops: [{ type: "container/run", id: "web", args: { image: "nginx", expose: [80, "8000-8010"] } }] } },
    { label: "duplicate op id", jobDef: { version: "0.1", ops: [{ type: "container/run", id: "dup", args: { image: "nginx" } }, { type: "container/run", id: "dup", args: { image: "alpine" } }] } },
    { label: "space in op id", jobDef: { version: "0.1", ops: [{ type: "container/run", id: "bad id", args: { image: "nginx" } }] } },
    { label: "gpu and tee conflict", jobDef: { version: "0.1", ops: [{ type: "container/run", id: "tee", args: { image: "nginx", gpu: true, trusted_execution_env: {} } }] } },
    { label: "missing version", jobDef: { ops: [{ type: "container/run", id: "web", args: { image: "nginx" } }] } },
    { label: "overlapping expose ports", jobDef: { version: "0.1", ops: [{ type: "container/run", id: "web", args: { image: "nginx", expose: [8080, "8070-8090"] } }] } },
    { label: "relative volume dest", jobDef: { version: "0.1", ops: [{ type: "container/run", id: "web", args: { image: "nginx", volumes: [{ name: "v", dest: "relative/path" }] } }] } },
    { label: "unknown top-level field", jobDef: { version: "0.1", unknown_extra: 1, ops: [] } },
  ];
  for (const testCase of cases) {
    const referenceOk = validateJobDefinition(testCase.jobDef).success;
    const response = await running.postRent(undefined, {
      market: "nvidia-3060",
      duration_minutes: 60,
      job_definition: testCase.jobDef,
    });
    const rustAccepted = response.status === 402;
    expect(rustAccepted, `mismatch on ${testCase.label}: @nosana/types=${referenceOk}, rust=${response.status}`).toBe(referenceOk);
  }
});
