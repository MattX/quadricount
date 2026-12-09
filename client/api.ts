// All API calls go through POST /api/rpc/<op>, the same operations agents use. Calls are
// typed by the server's own definitions: arguments by src/ops.ts, results by src/api-types.ts.
import type { OpResult } from "../src/api-types.ts";
import type { OpInput, OpName } from "../src/ops.ts";
import { groupEntry } from "./groups.ts";
import { store } from "./util.ts";
import { sawVersion } from "./versions.ts";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const groupOf = (token: string) => token.replace(/^qck_/, "").split(".")[0];

/** A result with the group version it reflects (see versions.ts). */
export interface Versioned<T> {
  data: T;
  version: number;
  /** Read from this device's saved copy, while offline. */
  cached?: true;
}

/** Run an operation. Every response's version is noted, which refreshes views older than it. */
export async function send<N extends OpName>(
  token: string,
  op: N,
  args: OpInput<N>,
  idem?: string,
): Promise<Versioned<OpResult<N>>> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  const me = groupEntry(token)?.meName;
  if (me) headers["X-Actor"] = encodeURIComponent(me);
  if (idem) headers["Idempotency-Key"] = idem;
  const res = await fetch(`/api/rpc/${op}`, {
    method: "POST",
    headers,
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(20_000), // a hung request would hold up the outbox
  });
  const data = await res.json().catch(() => ({}));
  // Refusals carry a version too: a write refused because the group moved on (409) shows it.
  const version = Number(res.headers.get("X-Group-Version"));
  sawVersion(groupOf(token), version);
  if (!res.ok) throw new ApiError(res.status, data.error || res.statusText);
  return { data, version };
}

export const rpc = async <N extends OpName>(token: string, op: N, args: OpInput<N>) =>
  (await send(token, op, args)).data;

/** Read: fresh from the network, falling back to the last copy when offline. */
export async function read<N extends OpName>(token: string, op: N, args: OpInput<N>): Promise<Versioned<OpResult<N>>> {
  const key = `qc.read.${groupOf(token)}.${op}.${JSON.stringify(args)}`;
  try {
    const r = await send(token, op, args);
    store.set(key, r);
    return r;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    const cached = store.get<Versioned<OpResult<N>> | null>(key, null);
    if (cached) return { ...cached, cached: true };
    throw new Error("You're offline and this hasn't been loaded before");
  }
}

/**
 * Failures worth retrying later with the same idempotency key: no network, timeouts,
 * rate limits, server errors. Anything else (bad input, revoked link) won't fix itself.
 */
export const retryable = (e: unknown) =>
  !(e instanceof ApiError) || e.status === 408 || e.status === 429 || e.status >= 500;

export const readError = (e: unknown) =>
  e instanceof ApiError && e.status === 401
    ? "This link is invalid or no longer works."
    : e instanceof Error
      ? e.message
      : String(e);
