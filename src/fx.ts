// Exchange rates from the ECB feed (frankfurter.dev), cached for the Durable Object's lifetime.
import { ApiError } from "./errors.ts";
import { today } from "./time.ts";

/** Thrown inside a write when an exchange rate isn't cached: `transact` loads it and retries. */
export class NeedRate extends Error {
  from: string;
  to: string;
  date: string;
  constructor(from: string, to: string, date: string) {
    super(`Exchange rate ${from}->${to} on ${date} not loaded`);
    this.from = from;
    this.to = to;
    this.date = date;
  }
}

export class FxRates {
  private cache = new Map<string, number>();
  private api: string;

  constructor(api: string) {
    this.api = api;
  }

  /** A cached rate (units of `to` per 1 `from`), or NeedRate. Never awaits, so it is safe in a write. */
  get(from: string, to: string, date: string): number {
    const rate = this.cache.get(`${from}${to}${date}`);
    if (rate === undefined) throw new NeedRate(from, to, date);
    return rate;
  }

  /**
   * Fetch an ECB rate into the cache. Only the provider confirming it has no such rate (a 404,
   * or a well-formed answer without that currency) is the caller's to fix: 400, pass fx_rate.
   * Every other failure (no connection, 5xx, 403, a body cut off, garbled or holding a rate
   * that isn't a positive number) is about the provider, not the expense: 503, so clients keep
   * the write and retry.
   */
  async load(from: string, to: string, date: string): Promise<void> {
    const day = date >= today() ? "latest" : date;
    const hint = `pass fx_rate (units of ${to} per 1 ${from})`;
    const unavailable = (why: string) => new ApiError(503, `The exchange-rate service ${why}; retry later or ${hint}`);
    const noRate = () => new ApiError(400, `No published exchange rate for ${from}->${to} on ${date}; ${hint}`);
    let body: unknown;
    try {
      // The timeout covers reading the body too.
      const res = await fetch(`${this.api}/${day}?base=${from}&symbols=${to}`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 404) throw noRate();
      if (!res.ok) throw unavailable(`returned ${res.status}`);
      body = await res.json();
    } catch (e) {
      throw e instanceof ApiError ? e : unavailable("could not be reached or sent an unreadable response");
    }
    const rates = (body as { rates?: unknown } | null)?.rates;
    if (!rates || typeof rates !== "object") throw unavailable("sent an unexpected response");
    if (!Object.hasOwn(rates, to)) throw noRate();
    // A rate that is there but isn't a usable number ("0.9", 0, 1e999) is a broken response.
    const rate = (rates as Record<string, unknown>)[to];
    if (typeof rate !== "number" || !Number.isFinite(rate) || !(rate > 0)) {
      throw unavailable("sent an invalid rate");
    }
    this.cache.set(`${from}${to}${date}`, rate);
  }
}
