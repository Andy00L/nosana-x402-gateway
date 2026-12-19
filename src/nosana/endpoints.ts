import { createHash } from "node:crypto";
import { encodeBase58 } from "../lib/base58.ts";

export interface ServiceEndpoint {
  readonly opId: string;
  readonly port: number | string;
  readonly url: string;
}

interface OperationShape {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly args?: { readonly expose?: unknown; readonly private?: unknown };
}

const isOperatorReference = (value: unknown): boolean =>
  typeof value === "string" && /^%%(ops|globals)\.[^%]+%%$/.test(value);

const listExposedPorts = (expose: unknown): (number | string)[] => {
  if (!expose) {
    return [];
  }
  if (typeof expose === "number" || typeof expose === "string") {
    return isOperatorReference(expose) ? [] : [expose];
  }
  if (!Array.isArray(expose)) {
    return [];
  }
  return expose.flatMap((entry: unknown) => {
    if (typeof entry === "number" || typeof entry === "string") {
      return isOperatorReference(entry) ? [] : [entry];
    }
    const isPortObject = typeof entry === "object" && entry !== null && !("__spread__" in entry) && "port" in entry;
    return isPortObject && (typeof entry.port === "number" || typeof entry.port === "string") ? [entry.port] : [];
  });
};

const hasExposeValue = (expose: unknown): boolean =>
  (Array.isArray(expose) && expose.length > 0) || typeof expose === "number" || typeof expose === "string";

// Same derivation as @nosana/endpoints 3.2.4 getJobExposedServices: subdomain =
// base58(SHA-512("<opIndex>:<port>:<jobAddress>")) cut to 44 characters, and a
// job with a private exposed container/run op has no public URL. Checked against
// the live mainnet sign-off URL in docs/evidence/2026-07-08-mainnet-signoff.txt.
export const deriveServiceEndpoints = (
  jobDefinition: { readonly ops?: unknown },
  jobAddress: string,
  exposeDomain: string,
): ServiceEndpoint[] => {
  const operations: OperationShape[] = Array.isArray(jobDefinition.ops) ? jobDefinition.ops : [];
  const isPrivateJob = operations.some(
    (operation) => operation.type === "container/run" && hasExposeValue(operation.args?.expose) && operation.args?.private === true,
  );
  if (isPrivateJob || jobAddress === "") {
    return [];
  }
  return operations.flatMap((operation, opIndex) =>
    listExposedPorts(operation.args?.expose).map((port) => ({
      opId: typeof operation.id === "string" ? operation.id : "",
      port,
      url: `https://${encodeBase58(createHash("sha512").update(`${opIndex}:${port}:${jobAddress}`).digest()).slice(0, 44)}.${exposeDomain}`,
    })),
  );
};
