// Pure money helpers. All amounts are integers in minor units (cents).

export class MoneyError extends Error {}

/** Number of decimals a currency uses (EUR 2, JPY 0, KWD 3). */
export function minorUnits(currency: string): number {
  try {
    return (
      new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
        .maximumFractionDigits ?? 2
    );
  } catch {
    throw new MoneyError(`Unknown currency "${currency}"`);
  }
}

/**
 * Parse a decimal amount in major units ("12.5", 12.5, "1 234,50" is NOT accepted)
 * into minor units. Exact: never goes through float multiplication.
 */
export function parseAmount(input: string | number, currency: string): number {
  const exp = minorUnits(currency);
  let s = typeof input === "number" ? numberToPlain(input) : input.trim();
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new MoneyError(`Invalid amount "${input}": use a decimal like 12.50`);
  const [, neg, whole, frac = ""] = m;
  const fracTrim = frac.replace(/0+$/, "");
  if (fracTrim.length > exp) {
    throw new MoneyError(`Amount "${input}" has too many decimals for ${currency} (max ${exp})`);
  }
  const minor = Number(whole) * 10 ** exp + Number(fracTrim.padEnd(exp, "0") || "0");
  if (!Number.isSafeInteger(minor)) throw new MoneyError(`Amount "${input}" is too large`);
  return neg ? -minor : minor;
}

function numberToPlain(n: number): string {
  if (!Number.isFinite(n)) throw new MoneyError(`Invalid amount ${n}`);
  // Avoid exponent notation; 12 significant digits strips float noise like 0.1+0.2.
  const s = n.toPrecision(12);
  return s.includes("e") ? n.toFixed(0) : s.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

/** Format minor units as a plain decimal string in major units: 1250 -> "12.50". */
export function formatAmount(minor: number, currency: string): string {
  const exp = minorUnits(currency);
  const neg = minor < 0;
  const abs = Math.abs(minor);
  if (exp === 0) return `${neg ? "-" : ""}${abs}`;
  const div = 10 ** exp;
  const whole = Math.floor(abs / div);
  const frac = String(abs % div).padStart(exp, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/** Convert minor units of one currency into minor units of another. */
export function convert(minor: number, from: string, to: string, rate: number): number {
  if (from === to) return minor;
  const scale = 10 ** (minorUnits(to) - minorUnits(from));
  return Math.round(minor * rate * scale);
}

/**
 * Split `total` across `weights` so the parts sum exactly to `total`.
 * Largest-remainder method; ties go to the earliest index (callers pass a stable order).
 */
export function allocate(total: number, weights: number[]): number[] {
  if (weights.length === 0) throw new MoneyError("Cannot split between zero members");
  if (weights.some((w) => !(w >= 0) || !Number.isFinite(w))) {
    throw new MoneyError("Split weights must be non-negative numbers");
  }
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) throw new MoneyError("Split weights must not all be zero");
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  const raw = weights.map((w) => (abs * w) / sum);
  const parts = raw.map(Math.floor);
  let rest = abs - parts.reduce((a, b) => a + b, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; rest > 0; k++, rest--) parts[order[k % order.length].i]++;
  return parts.map((p) => p * sign);
}

export interface Transfer {
  from: string;
  to: string;
  amount: number;
}

/**
 * Suggest a short list of transfers that zeroes all balances.
 * balance > 0: the group owes this member; balance < 0: this member owes the group.
 * Greedy largest-debtor-to-largest-creditor: at most n-1 transfers, deterministic.
 */
export function settle(balances: Record<string, number>): Transfer[] {
  const byAmount = (a: [string, number], b: [string, number]) =>
    Math.abs(b[1]) - Math.abs(a[1]) || (a[0] < b[0] ? -1 : 1);
  const creditors = Object.entries(balances).filter(([, v]) => v > 0);
  const debtors = Object.entries(balances).filter(([, v]) => v < 0);
  const out: Transfer[] = [];
  while (creditors.length && debtors.length) {
    creditors.sort(byAmount);
    debtors.sort(byAmount);
    const c = creditors[0];
    const d = debtors[0];
    const amount = Math.min(c[1], -d[1]);
    out.push({ from: d[0], to: c[0], amount });
    c[1] -= amount;
    d[1] += amount;
    if (c[1] === 0) creditors.shift();
    if (d[1] === 0) debtors.shift();
  }
  return out;
}
