// Small helpers with no React or app state. The money functions are the server's own
// (src/money.ts), so split previews use exactly the arithmetic the server saves with.
import { formatAmount, minorUnits, parseAmount } from "../src/money.ts";

export const store = {
  get<T>(k: string, d: T): T {
    try {
      return JSON.parse(localStorage.getItem(k) ?? "null") ?? d;
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown) {
    localStorage.setItem(k, JSON.stringify(v));
  },
};

export const uuid = () => crypto.randomUUID();
export const todayISO = () => new Date().toISOString().slice(0, 10);
export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function fmt(amount: string | number, cur: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: cur }).format(Number(amount));
  } catch {
    return `${amount} ${cur}`;
  }
}

/** Minor units for a typed amount, or null while the input isn't a valid amount yet. */
export function toMinor(v: string, cur: string): number | null {
  try {
    return parseAmount(String(v).trim().replace(",", "."), cur);
  } catch {
    return null;
  }
}

export const fromMinor = (m: number, cur: string) => formatAmount(m, cur);

export function knownCurrency(cur: string): boolean {
  try {
    return /^[A-Z]{3}$/.test(cur) && minorUnits(cur) >= 0;
  } catch {
    return false;
  }
}

export function ago(iso: string): string {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}
