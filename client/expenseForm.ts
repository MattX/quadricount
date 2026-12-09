// The expense form as data: its state, the edits it allows, the arguments it sends and the
// split preview it shows. No React or DOM here, so all of it is unit-tested
// (test/expense-form.test.ts).
import type { Expense, Group, Member, SplitMode } from "../src/api-types.ts";
import { allocate } from "../src/money.ts";
import type { OpInput } from "../src/ops.ts";
import { fmt, fromMinor, knownCurrency, toMinor, todayISO } from "./util.ts";

export interface Draft {
  kind: "expense" | "transfer";
  description: string;
  amount: string;
  currency: string;
  fxRate: string;
  /** The currency the rate was entered for: a rate only means something for one pair. */
  fxRateCur: string;
  paidBy: string;
  to: string;
  date: string;
  mode: SplitMode;
  included: Record<string, boolean>;
  shares: Record<string, string>;
  amounts: Record<string, string>;
  notes: string;
}

/** Who the form lists: active members, plus anyone archived who is already on the expense. */
export function formMembers(g: Group, e?: Expense): Member[] {
  if (!e) return g.members.filter((m) => !m.archived);
  const onIt = new Set([e.paid_by.id, ...e.split.members.map((s) => s.id)]);
  return g.members.filter((m) => !m.archived || onIt.has(m.id));
}

export function initialDraft(g: Group, members: Member[], e?: Expense, meId?: string | null): Draft {
  const inSplit = new Map((e?.split.members ?? []).map((s) => [s.id, s]));
  const mode = e?.split.mode ?? "equal";
  const pick = (id: string | null | undefined) => (members.some((m) => m.id === id) ? id! : (members[0]?.id ?? ""));
  return {
    kind: e?.kind ?? "expense",
    description: e?.description ?? "",
    amount: e?.amount ?? "",
    currency: e?.currency ?? g.currency,
    fxRate: e?.fx_source === "manual" && e.fx_rate != null ? String(e.fx_rate) : "",
    fxRateCur: e?.currency ?? "",
    paidBy: pick(e ? e.paid_by.id : meId),
    to: pick(e?.split.members[0]?.id),
    date: e?.date ?? todayISO(),
    mode,
    included: Object.fromEntries(members.map((m) => [m.id, e ? inSplit.has(m.id) : !m.archived])),
    shares: Object.fromEntries(
      mode === "shares" ? [...inSplit].map(([id, s]) => [id, String(s.shares ?? "")]) : [],
    ),
    amounts: Object.fromEntries(mode === "exact" ? [...inSplit].map(([id, s]) => [id, s.amount ?? ""]) : []),
    notes: e?.notes ?? "",
  };
}

/** A new currency. A rate entered for another currency is cleared: USD 0.9 would make JPY 1,000 worth EUR 900. */
export function setCurrency(d: Draft, currency: string): Draft {
  const cur = currency.toUpperCase();
  const stale = d.fxRate !== "" && knownCurrency(cur) && cur !== d.fxRateCur;
  return { ...d, currency, fxRate: stale ? "" : d.fxRate };
}

export function setRate(d: Draft, fxRate: string): Draft {
  return { ...d, fxRate, fxRateCur: d.currency.toUpperCase() };
}

const decimalInput = (v: string) => v.trim().replace(",", ".");

/**
 * What the form sends: the fields of `update_expense`. A new expense (`add_expense`) gets the
 * same fields, with no nulls (those only mean "clear it" on an edit).
 */
export type Args = Omit<OpInput<"update_expense">, "id" | "idempotency_key">;

/** The form's contents as operation arguments, or an error message. */
export function draftArgs(d: Draft, g: Group, members: Member[], isEdit: boolean): { args: Args } | { error: string } {
  const cur = d.currency.toUpperCase();
  const args: Args = {
    amount: decimalInput(d.amount),
    currency: cur,
    paid_by: d.paidBy,
    date: d.date,
    notes: d.notes.trim() || (isEdit ? null : undefined),
  };
  if (d.kind === "expense") args.description = d.description.trim();
  if (cur !== g.currency) {
    const rate = decimalInput(d.fxRate);
    // Checked here: NaN would be sent as null, which on an edit means "use the ECB rate".
    if (rate && !(Number(rate) > 0 && Number.isFinite(Number(rate)))) {
      return { error: "The rate must be a positive number" };
    }
    // On an edit, an empty rate field means "use the ECB rate" (null), dropping a manual rate.
    args.fx_rate = rate ? Number(rate) : isEdit ? null : undefined;
  }
  if (d.kind === "transfer") {
    args.to = d.to;
    return { args };
  }
  const ids = members.filter((m) => d.included[m.id]).map((m) => m.id);
  if (!ids.length) return { error: "Pick at least one person to split with" };
  args.split =
    d.mode === "equal"
      ? { mode: "equal", members: ids }
      : d.mode === "shares"
        ? { mode: "shares", shares: Object.fromEntries(ids.map((m) => [m, Number(decimalInput(d.shares[m] ?? "") || 1)])) }
        : { mode: "exact", amounts: Object.fromEntries(ids.map((m) => [m, decimalInput(d.amounts[m] ?? "") || "0"])) };
  return { args };
}

/**
 * An edit sends only the fields the user changed, compared with the form as it was opened.
 * The form shows the server's copy, which may be behind writes still in the outbox; sending
 * every field would quietly revert those when this edit syncs after them.
 *
 * Amount, currency, rate and exact split amounts only mean something together (12.00 of
 * which currency, at which rate), so if any of them changed, all of them are sent.
 */
export function edited(args: Args, opened: Args): Args {
  type K = keyof Args;
  const differs = (k: K) => JSON.stringify(args[k]) !== JSON.stringify(opened[k]);
  const money: K[] = ["amount", "currency", "fx_rate", ...(args.split?.mode === "exact" ? (["split"] as const) : [])];
  const moneyChanged = money.some(differs);
  return Object.fromEntries(
    // A null rate (use ECB) is sent only when the user cleared a manual rate.
    (Object.keys(args) as K[])
      .filter((k) => differs(k) || (moneyChanged && money.includes(k) && args[k] != null))
      .map((k) => [k, args[k]]),
  );
}

export interface Preview {
  /** Each included member's share, formatted, by member id. */
  parts: Record<string, string>;
  /** For exact splits: whether the amounts add up. */
  note: string;
}

/** What each person's share would be, as the server will compute it. */
export function preview(d: Draft, g: Group, members: Member[]): Preview {
  const out: Preview = { parts: {}, note: "" };
  if (d.kind !== "expense") return out;
  const cur = d.currency.toUpperCase();
  const total = knownCurrency(cur) ? toMinor(d.amount, cur) : null;
  if (!total || total <= 0) return out;
  const on = members.filter((m) => d.included[m.id]);
  if (d.mode === "exact") {
    const parts = on.map((m) => toMinor(d.amounts[m.id] || "0", cur));
    if (parts.includes(null)) return out;
    const left = total - (parts as number[]).reduce((a, b) => a + b, 0);
    out.note = left === 0 ? "Adds up ✓" : `${fromMinor(Math.abs(left), cur)} ${cur} ${left > 0 ? "left to assign" : "too much"}`;
    return out;
  }
  const weights = on.map((m) => (d.mode === "shares" ? Number(decimalInput(d.shares[m.id] ?? "") || 1) : 1));
  let parts: number[];
  try {
    parts = allocate(total, weights);
  } catch {
    return out; // e.g. every weight is zero: the server will say so on save
  }
  // The server splits the amount after converting it, so a foreign-currency preview is approximate.
  const approx = cur === g.currency ? "" : "≈ ";
  parts.forEach((p, i) => (out.parts[on[i].id] = approx + fmt(fromMinor(p, cur), cur)));
  return out;
}
