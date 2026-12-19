import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { decodeQueueFields, deriveAvailability } from "../src/nosana/chain.ts";
import queueFixture from "../dev/fixtures/market-queues-slice.json";

test("the sliced mainnet read decodes every market: 22 empty, 17 with idle hosts, 14 with queued jobs", () => {
  const decoded = queueFixture.result.map((account) => decodeQueueFields(account.account.data[0] ?? ""));
  expect(decoded.every((availability) => availability !== null)).toBe(true);
  const countOf = (status: string) => decoded.filter((availability) => availability?.status === status).length;
  expect([countOf("no_nodes_available"), countOf("nodes_available"), countOf("queued")]).toEqual([22, 17, 14]);
});

test("decoding 5 queue bytes always agrees with the availability rule and never claims a host it cannot see", () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 255 }), fc.nat({ max: 2 ** 32 - 1 }), (queueType, queueLength) => {
      const bytes = Buffer.alloc(5);
      bytes[0] = queueType;
      bytes.writeUInt32LE(queueLength, 1);
      const availability = decodeQueueFields(bytes.toString("base64"));
      expect(availability).toEqual(deriveAvailability(queueType, queueLength));
      expect(availability?.status === "nodes_available").toBe(queueType === 1 && queueLength > 0);
    }),
  );
  expect(decodeQueueFields(Buffer.alloc(4).toString("base64"))).toBeNull();
});
