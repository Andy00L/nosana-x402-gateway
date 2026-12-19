import { expect, test } from "bun:test";
import { createRefreshingValue } from "../src/lib/refreshingValue.ts";
import { type Result, ok, err } from "../src/lib/result.ts";

const createControlledLoader = () => {
  const pendingLoads: ((result: Result<number>) => void)[] = [];
  return {
    loadCount: () => pendingLoads.length,
    load: () => new Promise<Result<number>>((resolve) => pendingLoads.push(resolve)),
    finish: (loadIndex: number, result: Result<number>) => pendingLoads[loadIndex]?.(result),
  };
};

test("concurrent callers with nothing cached share one upstream load", async () => {
  const loader = createControlledLoader();
  let nowMs = 0;
  const readValue = createRefreshingValue(loader.load, { freshForMs: 100, servableForMs: 1000 }, () => nowMs);
  const callers = Array.from({ length: 50 }, () => readValue());
  expect(loader.loadCount()).toBe(1);
  loader.finish(0, ok(7));
  expect((await Promise.all(callers)).every((result) => result.ok && result.value === 7)).toBe(true);
  nowMs = 50;
  expect(await readValue()).toEqual(ok(7));
  expect(loader.loadCount()).toBe(1);
});

test("a stale value is served at once while exactly one refresh runs", async () => {
  const loader = createControlledLoader();
  let nowMs = 0;
  const readValue = createRefreshingValue(loader.load, { freshForMs: 100, servableForMs: 1000 }, () => nowMs);
  const first = readValue();
  loader.finish(0, ok(1));
  await first;
  nowMs = 500;
  expect(await readValue()).toEqual(ok(1));
  expect(await readValue()).toEqual(ok(1));
  expect(loader.loadCount()).toBe(2);
  loader.finish(1, ok(2));
  await Bun.sleep(0);
  expect(await readValue()).toEqual(ok(2));
});

test("failures are never cached and a value past its servable age is not served", async () => {
  const loader = createControlledLoader();
  let nowMs = 0;
  const readValue = createRefreshingValue(loader.load, { freshForMs: 100, servableForMs: 1000 }, () => nowMs);
  const failed = readValue();
  loader.finish(0, err("upstream down"));
  expect(await failed).toEqual(err("upstream down"));
  const retried = readValue();
  expect(loader.loadCount()).toBe(2);
  loader.finish(1, ok(3));
  await retried;
  nowMs = 1000;
  const expired = readValue();
  expect(loader.loadCount()).toBe(3);
  loader.finish(2, err("still down"));
  expect(await expired).toEqual(err("still down"));
});
