// HTTP calls to POST /api/rpc/<op>, the same operations agents use. Calls are typed by the
// server's own definitions: arguments by src/ops.ts, results by src/api-types.ts. Nothing
// here keeps state: store.ts notes the versions and snapshots these return.
import type { OpResult, Snapshot } from "../src/api-types.ts";
import type { OpInput, OpName } from "../src/ops.ts";
import { groupEntry } from "./groups.ts";

export class ApiError extends Error {
  status: number;
  /** The group version the refusal was made against, if the caller authenticated. */
  version: number;
  constructor(status: number, message: string, version = NaN) {
    super(message);
    this.status = status;
    this.version = version;
  }
}

export const groupOf = (token: string) => token.replace(/^qck_/, "").split(".")[0];

export interface Reply<T> {
  data: T;
  /** The group version the result reflects. */
  version: number;
  /** The group as of `version`, when asked for. */
  snapshot?: Snapshot;
}

export interface SendOptions {
  idem?: string;
  snapshot?: boolean;
}

export async function send<N extends OpName>(
  token: string,
  op: N,
  args: OpInput<N>,
  opts: SendOptions = {},
): Promise<Reply<OpResult<N>>> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  const me = groupEntry(token)?.meName;
  if (me) headers["X-Actor"] = encodeURIComponent(me);
  if (opts.idem) headers["Idempotency-Key"] = opts.idem;
  if (opts.snapshot) headers["X-Snapshot"] = "1";
  const res = await fetch(`/api/rpc/${op}`, {
    method: "POST",
    headers,
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(20_000), // a hung request would hold up the outbox
  });
  const body = await res.json().catch(() => ({}));
  const version = Number(res.headers.get("X-Group-Version"));
  if (!res.ok) throw new ApiError(res.status, body.error || res.statusText, version);
  return opts.snapshot ? { data: body.result, snapshot: body.snapshot, version } : { data: body, version };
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
