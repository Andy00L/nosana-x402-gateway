import { type Result, ok } from "./result.ts";

export interface FreshnessPolicy {
  readonly freshForMs: number;
  readonly servableForMs: number;
}

export const createRefreshingValue = <Value>(
  loadValue: () => Promise<Result<Value>>,
  policy: FreshnessPolicy,
  readNowMs: () => number = Date.now,
): (() => Promise<Result<Value>>) => {
  let cached: { readonly value: Value; readonly loadedAtMs: number } | null = null;
  let inFlightLoad: Promise<Result<Value>> | null = null;

  const startLoad = (): Promise<Result<Value>> => {
    inFlightLoad ??= loadValue()
      .then((loaded) => {
        if (loaded.ok) {
          cached = { value: loaded.value, loadedAtMs: readNowMs() };
        }
        return loaded;
      })
      .finally(() => {
        inFlightLoad = null;
      });
    return inFlightLoad;
  };

  return async () => {
    const ageMs = cached ? readNowMs() - cached.loadedAtMs : Number.POSITIVE_INFINITY;
    if (cached && ageMs < policy.servableForMs) {
      if (ageMs >= policy.freshForMs) {
        startLoad().catch(() => null);
      }
      return ok(cached.value);
    }
    return startLoad();
  };
};
