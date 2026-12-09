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
    throw new MoneyError(`Amount "${s}" has too many decimals for ${currency} (max ${exp})`);
  }
  const minor = Number(whole) * 10 ** exp + Number(fracTrim.padEnd(exp, "0") || "0");
  if (!Number.isSafeInteger(minor)) throw new MoneyError(`Amount "${input}" is too large`);
  return neg ? -minor : minor;
}

/**
 * A JSON number as the plain decimal it was written as: 1e-8 -> "0.00000001". Never rounds,
 * so an amount with too many decimals is still rejected. A double holds any decimal of up to
 * 15 significant digits exactly; past that, the number may no longer be what the caller wrote
 * (1234567890.1234567 reads back as ...4568), so it has to come as a string.
 */
function numberToPlain(n: number): string {
  const { int, scale } = decimal(n);
  const digits = (int < 0n ? -int : int).toString();
  if (digits.replace(/^0+/, "").replace(/0+$/, "").length > 15) {
    throw new MoneyError(`Amount ${n} has too many digits to send as a number; send it as a string`);
  }
  const padded = digits.padStart(scale + 1, "0");
  const plain = scale ? `${padded.slice(0, -scale)}.${padded.slice(-scale)}` : padded;
  return int < 0n ? `-${plain}` : plain;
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

/**
 * The exact decimal value a JS number prints as, as an integer and a power-of-ten scale:
 * 1.15 -> {int: 115n, scale: 2}. Uses the shortest round-tripping representation, which is
 * the decimal the number was written as (in JSON, in a form, in the ECB feed).
 */
export function decimal(x: number): { int: bigint; scale: number } {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(x));
  if (!m || !Number.isFinite(x)) throw new MoneyError(`Invalid number ${x}`);
  const [, neg, whole, frac = "", exp = "0"] = m;
  let int = BigInt(whole + frac);
  let scale = frac.length - Number(exp);
  if (scale < 0) {
    int *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { int: neg ? -int : int, scale };
}

/** num / den rounded half away from zero, in exact integer arithmetic. */
function divRound(num: bigint, den: bigint): bigint {
  const neg = num < 0n !== den < 0n;
  const n = num < 0n ? -num : num;
  const d = den < 0n ? -den : den;
  const q = (2n * n + d) / (2n * d);
  return neg ? -q : q;
}

function toSafeNumber(v: bigint): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new MoneyError("Amount is too large");
  return n;
}

/**
 * Convert minor units of one currency into minor units of another, exactly:
 * USD 3.50 at 1.15 is EUR 4.025, which rounds half-up to 4.03 (floats would give 4.02).
 */
export function convert(minor: number, from: string, to: string, rate: number): number {
  if (from === to) return minor;
  const r = decimal(rate);
  const num = BigInt(minor) * r.int * 10n ** BigInt(minorUnits(to));
  const den = 10n ** BigInt(r.scale + minorUnits(from));
  return toSafeNumber(divRound(num, den));
}

/**
 * Split `total` across `weights` so the parts sum exactly to `total`.
 * Largest-remainder method in exact integer arithmetic (weights like 1.5 are scaled to
 * integers first); ties go to the earliest index, so callers pass a stable order.
 */
export function allocate(total: number, weights: number[]): number[] {
  if (weights.length === 0) throw new MoneyError("Cannot split between zero members");
  if (weights.some((w) => !(w >= 0) || !Number.isFinite(w))) {
    throw new MoneyError("Split weights must be non-negative numbers");
  }
  const decs = weights.map(decimal);
  const scale = Math.max(...decs.map((d) => d.scale));
  const w = decs.map((d) => d.int * 10n ** BigInt(scale - d.scale));
  const sum = w.reduce((a, b) => a + b, 0n);
  if (sum === 0n) throw new MoneyError("Split weights must not all be zero");
  const sign = total < 0 ? -1 : 1;
  const abs = BigInt(Math.abs(total));
  const parts = w.map((wi) => (abs * wi) / sum);
  const rems = w.map((wi) => (abs * wi) % sum);
  let rest = Number(abs - parts.reduce((a, b) => a + b, 0n));
  const order = rems
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (let k = 0; rest > 0; k++, rest--) parts[order[k % order.length].i]++;
  return parts.map((p) => toSafeNumber(p) * sign);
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
