// All API calls go through POST /api/rpc/<op>, the same operations agents use.
import { groupEntry } from "./groups.ts";
import { store } from "./util.ts";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const groupOf = (token: string) => token.replace(/^qck_/, "").split(".")[0];

export async function rpc<T = unknown>(token: string, op: string, args: object = {}, idem?: string): Promise<T> {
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
  if (!res.ok) throw new ApiError(res.status, data.error || res.statusText);
  return data;
}

/** Read: fresh from the network, falling back to the last copy when offline. */
export async function read<T>(token: string, op: string, args: object = {}): Promise<T> {
  const key = `qc.cache.${groupOf(token)}.${op}.${JSON.stringify(args)}`;
  try {
    const data = await rpc<T>(token, op, args);
    store.set(key, data);
    return data;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    const cached = store.get<T | null>(key, null);
    if (cached) return cached;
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
