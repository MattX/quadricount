// A group's rows and the rules over them, with no storage or I/O: the Durable Object
// (src/group.ts) reads and writes the rows, and everything here is unit-tested
// (test/model.test.ts).
import type { Expense } from "./api-types.ts";
import { ApiError } from "./errors.ts";
import { allocate, convert, formatAmount, minorUnits, parseAmount } from "./money.ts";
import type { SplitInput } from "./ops.ts";
import { newId } from "./tokens.ts";

// ---------- rows (see SCHEMA in src/group.ts) ----------

export type MemberRow = {
  id: string;
  name: string;
  archived: number;
  position: number;
  created_at: string;
};

export type ExpenseRow = {
  id: string;
  kind: "expense" | "transfer";
  description: string;
  /** Minor units of `currency`. */
  amount: number;
  currency: string;
  fx_rate: number;
  fx_source: string;
  /** Minor units of the group currency. */
  amount_base: number;
  paid_by: string;
  split_mode: "equal" | "shares" | "exact";
  date: string;
  category: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  created_by: string;
  deleted_at: string | null;
};

export type SplitRow = {
  member_id: string;
  /** The weight given: 1 (equal), a share, or minor units of the expense currency (exact). */
  input: number;
  /** Minor units of the group currency. */
  owed: number;
};

export interface ExpenseSnap {
  row: ExpenseRow;
  splits: SplitRow[];
}

// ---------- members ----------

/** A member by id, or by name (case-insensitive) when exactly one has it. */
export function resolveMember(ref: string, members: MemberRow[]): MemberRow {
  const byId = members.find((m) => m.id === ref);
  if (byId) return byId;
  const matches = members.filter((m) => m.name.toLowerCase() === ref.trim().toLowerCase());
  if (matches.length === 1) return matches[0];
  const names = members.filter((m) => !m.archived).map((m) => m.name);
  throw new ApiError(
    400,
    matches.length
      ? `"${ref}" matches several members; use the member id`
      : `No member "${ref}". Members: ${names.join(", ")}`,
  );
}

const active = (members: MemberRow[]) => members.filter((m) => !m.archived);

// ---------- building an expense ----------

/** An expense or transfer as an operation describes it; on an edit, omitted fields stay as they are. */
export interface ExpenseInput {
  kind?: "expense" | "transfer";
  description?: string;
  amount?: string | number;
  currency?: string;
  /** null: use the ECB rate, dropping a manual one. */
  fx_rate?: number | null;
  paid_by?: string;
  /** Transfers only: who received the money. */
  to?: string;
  split?: SplitInput;
  date?: string;
  category?: string | null;
  notes?: string | null;
}

/** What building an expense needs from the group. */
export interface WriteContext {
  /** The group currency. */
  base: string;
  /** Every member, archived ones included, in group order. */
  members: MemberRow[];
  /** Units of `to` per 1 `from` on `date`. May throw (FxRates throws NeedRate). */
  rate: (from: string, to: string, date: string) => number;
  actor: string;
  /** When the write happens (ISO 8601); its date is the default expense date. */
  at: string;
}

type SplitEntry = { member_id: string; input: number };

/** Validate input and compute the stored form of an expense, new or edited. */
export function buildExpense(input: ExpenseInput, w: WriteContext, existing?: ExpenseSnap): ExpenseSnap {
  const prev = existing?.row;
  const kind = input.kind ?? prev?.kind ?? "expense";
  const cur = input.currency ?? prev?.currency ?? w.base;
  minorUnits(cur);
  const date = input.date ?? prev?.date ?? w.at.slice(0, 10);
  if (Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new ApiError(400, `Invalid date "${date}"`);
  }

  if (prev && input.currency && input.currency !== prev.currency && input.amount === undefined) {
    throw new ApiError(400, "Give `amount` too when changing the currency");
  }
  const amount = input.amount !== undefined ? parseAmount(input.amount, cur) : prev?.amount;
  if (amount === undefined) throw new ApiError(400, "`amount` is required");
  if (!(amount > 0)) throw new ApiError(400, "Amount must be greater than zero");

  const { fx_rate, fx_source } = chooseRate(input.fx_rate, prev, cur, date, w);
  const paid_by = input.paid_by ? resolveMember(input.paid_by, w.members).id : prev?.paid_by;
  if (!paid_by) throw new ApiError(400, "`paid_by` is required");
  const { mode, entries } = normalizeSplit(input, kind, amount, cur, w.members, existing);
  const { amount_base, owed } = derivedFigures(existing, amount, cur, fx_rate, mode, entries, w.base);

  const description = (input.description ?? prev?.description ?? "").trim();
  if (!description) throw new ApiError(400, "`description` is required");
  return {
    row: {
      id: prev?.id ?? newId("x"),
      kind,
      description,
      amount,
      currency: cur,
      fx_rate,
      fx_source,
      amount_base,
      paid_by,
      split_mode: mode,
      date,
      category: input.category !== undefined ? input.category : (prev?.category ?? null),
      notes: input.notes !== undefined ? input.notes : (prev?.notes ?? null),
      created_at: prev?.created_at ?? w.at,
      updated_at: w.at,
      created_by: prev?.created_by ?? w.actor,
      deleted_at: prev?.deleted_at ?? null,
    },
    splits: entries.map((e, i) => ({ ...e, owed: owed[i] })),
  };
}

/**
 * The rate from the expense currency into the group currency. A manual rate is part of the
 * expense: it stays until the currency changes or the caller replaces or clears it (null).
 * An ECB rate is the rate for the date, so it follows the date.
 */
function chooseRate(
  given: number | null | undefined,
  prev: ExpenseRow | undefined,
  cur: string,
  date: string,
  w: WriteContext,
): { fx_rate: number; fx_source: string } {
  if (cur === w.base) return { fx_rate: 1, fx_source: "same" };
  if (given) return { fx_rate: given, fx_source: "manual" };
  if (given !== null && prev?.currency === cur && (prev.fx_source === "manual" || prev.date === date)) {
    return { fx_rate: prev.fx_rate, fx_source: prev.fx_source };
  }
  return { fx_rate: w.rate(cur, w.base, date), fx_source: "ecb" };
}

/**
 * Who shares the cost, as [{member_id, input}] in group order, where exact inputs are minor
 * units of the expense currency. A transfer is an exact split with its one recipient.
 */
function normalizeSplit(
  input: ExpenseInput,
  kind: ExpenseRow["kind"],
  amount: number,
  cur: string,
  members: MemberRow[],
  existing: ExpenseSnap | undefined,
): { mode: ExpenseRow["split_mode"]; entries: SplitEntry[] } {
  let mode: ExpenseRow["split_mode"];
  let entries: SplitEntry[];
  const split = input.split;
  if (kind === "transfer") {
    if (split) throw new ApiError(400, "A transfer has no split; set `to` to change who received the money");
    const to = input.to ? resolveMember(input.to, members).id : existing?.splits[0]?.member_id;
    if (!to) throw new ApiError(400, "`to` is required for a transfer");
    mode = "exact";
    entries = [{ member_id: to, input: amount }];
  } else if (input.to) {
    throw new ApiError(400, "`to` only applies to transfers");
  } else if (split) {
    mode = split.mode;
    const pairs: [string, number][] =
      split.mode === "equal"
        ? (split.members ?? active(members).map((m) => m.id)).map((r) => [r, 1])
        : split.mode === "shares"
          ? Object.entries(split.shares)
          : Object.entries(split.amounts).map(([r, a]) => [r, parseAmount(a, cur)]);
    const seen = new Set<string>();
    entries = pairs.map(([ref, value]) => {
      const m = resolveMember(ref, members);
      if (seen.has(m.id)) throw new ApiError(400, `${m.name} appears twice in the split`);
      seen.add(m.id);
      if (value < 0) throw new ApiError(400, `Negative split for ${m.name}`);
      return { member_id: m.id, input: value };
    });
  } else if (existing) {
    mode = existing.row.split_mode;
    entries = existing.splits.map(({ member_id, input }) => ({ member_id, input }));
  } else {
    mode = "equal";
    entries = active(members).map((m) => ({ member_id: m.id, input: 1 }));
  }
  if (entries.length === 0) throw new ApiError(400, "The split has no members");
  if (mode === "exact") {
    const sum = entries.reduce((a, e) => a + e.input, 0);
    if (sum !== amount) {
      throw new ApiError(
        400,
        `Exact split adds up to ${formatAmount(sum, cur)} but the amount is ${formatAmount(amount, cur)} ${cur}`,
      );
    }
  }
  const position = new Map(members.map((m) => [m.id, m.position]));
  entries.sort((a, b) => position.get(a.member_id)! - position.get(b.member_id)!);
  return { mode, entries };
}

/**
 * The converted amount and each person's share. They are derived once, when the expense's
 * financial inputs are set, and then kept as stored. If the inputs are unchanged (an edit to
 * the notes, say), the stored figures are reused: recomputing would let a change in rounding
 * or allocation rules silently rewrite history and everyone's balances.
 */
function derivedFigures(
  existing: ExpenseSnap | undefined,
  amount: number,
  cur: string,
  fx_rate: number,
  mode: ExpenseRow["split_mode"],
  entries: SplitEntry[],
  base: string,
): { amount_base: number; owed: number[] } {
  const prev = existing?.row;
  const prevSplits = new Map(existing?.splits.map((x) => [x.member_id, x]) ?? []);
  if (
    prev &&
    prev.amount === amount &&
    prev.currency === cur &&
    prev.fx_rate === fx_rate &&
    prev.split_mode === mode &&
    entries.length === prevSplits.size &&
    entries.every((e) => prevSplits.get(e.member_id)?.input === e.input)
  ) {
    return { amount_base: prev.amount_base, owed: entries.map((e) => prevSplits.get(e.member_id)!.owed) };
  }
  const amount_base = convert(amount, cur, base, fx_rate);
  if (amount_base <= 0) throw new ApiError(400, "Amount is too small after currency conversion");
  return { amount_base, owed: allocate(amount_base, entries.map((e) => e.input)) };
}

/**
 * Invariants every live expense satisfies, whichever path wrote it (undo included). Deleted
 * rows don't count towards balances, so they aren't checked: anything can always be deleted.
 */
export function assertValid({ row, splits }: ExpenseSnap, members: MemberRow[]) {
  if (row.deleted_at) return;
  const fail = (msg: string): never => {
    throw new ApiError(400, msg);
  };
  if (!(row.amount > 0) || !(row.amount_base > 0)) fail("Amount must be greater than zero");
  if (splits.length === 0) fail("The split has no members");
  if (splits.reduce((a, x) => a + x.owed, 0) !== row.amount_base) fail("Split does not add up to the amount");
  const ids = new Set(members.map((m) => m.id));
  if (!ids.has(row.paid_by) || splits.some((x) => !ids.has(x.member_id))) fail("Unknown member");
  if (row.kind === "transfer") {
    if (splits.length !== 1) fail("A transfer has exactly one recipient");
    if (splits[0].member_id === row.paid_by) fail("A transfer needs two different members");
  }
}

// ---------- presenting ----------

/** An expense as the API returns it. `names` maps member ids to names. */
export function expenseOut({ row, splits }: ExpenseSnap, base: string, names: Map<string, string>): Expense {
  const member = (id: string) => ({ id, name: names.get(id) ?? "?" });
  return {
    id: row.id,
    kind: row.kind,
    description: row.description,
    amount: formatAmount(row.amount, row.currency),
    currency: row.currency,
    ...(row.currency !== base && {
      fx_rate: row.fx_rate,
      fx_source: row.fx_source,
      amount_in_group_currency: formatAmount(row.amount_base, base),
    }),
    paid_by: member(row.paid_by),
    split: {
      mode: row.split_mode,
      members: splits.map((s) => ({
        ...member(s.member_id),
        ...(row.split_mode === "shares" && { shares: s.input }),
        ...(row.split_mode === "exact" && { amount: formatAmount(s.input, row.currency) }),
        owes: formatAmount(s.owed, base),
      })),
    },
    date: row.date,
    category: row.category,
    notes: row.notes,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(row.deleted_at && { deleted_at: row.deleted_at }),
  };
}

/** A one-line description for the change log. */
export function describeExpense({ row }: ExpenseSnap, names: Map<string, string>): string {
  const amt = `${formatAmount(row.amount, row.currency)} ${row.currency}`;
  return row.kind === "transfer"
    ? `${names.get(row.paid_by)} paid back ${amt}`
    : `"${row.description}" ${amt} paid by ${names.get(row.paid_by)}`;
}
