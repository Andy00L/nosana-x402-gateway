import { expect, test } from "bun:test";
import * as fc from "fast-check";
import bs58 from "bs58";
import { getJobExposedServices } from "@nosana/endpoints";
import { deriveServiceEndpoints } from "../src/nosana/endpoints.ts";
import { encodeBase58 } from "../src/lib/base58.ts";
import { SIGN_OFF_JOB_DEFINITION } from "./harness.ts";

const EXPOSE_DOMAIN = "node.k8s.prd.nos.ci";

test("the derived URL matches the live mainnet sign-off endpoint", () => {
  const endpoints = deriveServiceEndpoints(SIGN_OFF_JOB_DEFINITION, "2QBkNYeFY7wrfai5M7Wassy3mymTokFZTuAPiFCkU175", EXPOSE_DOMAIN);
  expect(endpoints).toEqual([
    { opId: "nginx", port: 80, url: "https://42YDVK63cc1kb2PBQ2NFPzEdFGiyqtaG4z29J1Kybsru.node.k8s.prd.nos.ci" },
  ]);
});

const exposeEntry = fc.oneof(
  fc.integer({ min: 1, max: 65535 }),
  fc.constantFrom("8080", "9000-9010", "%%ops.build.port%%", "%%globals.port%%"),
  fc.record({ port: fc.oneof(fc.integer({ min: 1, max: 65535 }), fc.constant("7000")) }),
  fc.constant({ __spread__: "%%globals.ports%%" }),
);
const operation = fc.record({
  id: fc.string({ minLength: 1, maxLength: 8 }),
  type: fc.constantFrom("container/run", "container/create-volume"),
  args: fc.record(
    { image: fc.constant("nginx"), expose: fc.oneof(exposeEntry, fc.array(exposeEntry, { maxLength: 4 })), private: fc.boolean() },
    { requiredKeys: ["image"] },
  ),
});

test("expose URLs match @nosana/endpoints for any job definition", () => {
  fc.assert(
    fc.property(fc.array(operation, { maxLength: 5 }), fc.uint8Array({ minLength: 32, maxLength: 32 }), (operations, addressBytes) => {
      const jobAddress = bs58.encode(addressBytes);
      const jobDefinition = { version: "0.1", type: "container", ops: operations };
      const expected = getJobExposedServices(jobDefinition as Parameters<typeof getJobExposedServices>[0], jobAddress)
        .filter((service) => service.hash !== "private")
        .map((service) => `https://${service.hash}.${EXPOSE_DOMAIN}`);
      expect(deriveServiceEndpoints(jobDefinition, jobAddress, EXPOSE_DOMAIN).map((endpoint) => endpoint.url)).toEqual(expected);
    }),
    { numRuns: 500 },
  );
});

test("the local base58 encoder matches bs58 on any bytes", () => {
  fc.assert(
    fc.property(fc.uint8Array({ maxLength: 96 }), fc.nat({ max: 4 }), (bytes, leadingZeros) => {
      const input = new Uint8Array([...new Array(leadingZeros).fill(0), ...bytes]);
      expect(encodeBase58(input)).toBe(bs58.encode(input));
    }),
    { numRuns: 2000 },
  );
});
