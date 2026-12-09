import { test } from "node:test";
import assert from "node:assert/strict";
import {
  draftArgs,
  edited,
  formMembers,
  initialDraft,
  preview,
  setCurrency,
  setRate,
  type Args,
  type Draft,
} from "../client/expenseForm.ts";
import type { Expense, Group } from "../src/api-types.ts";
import { fmt } from "../client/util.ts";

const g: Group = {
  id: "g1",
  name: "Trip",
  currency: "EUR",
  created_at: "2026-12-01T00:00:00Z",
  expense_count: 0,
  total_spent: "0.00",
  members: [
    { id: "a", name: "Alice", archived: false, balance: "0.00" },
    { id: "b", name: "Bob", archived: false, balance: "0.00" },
    { id: "c", name: "Chloé", archived: false, balance: "0.00" },
    { id: "z", name: "Zoe", archived: true, balance: "0.00" },
  ],
};

const expense = (over: Partial<Expense> = {}): Expense => ({
  id: "e1",
  kind: "expense",
  description: "Dinner",
  amount: "30.00",
  currency: "EUR",
  paid_by: { id: "a", name: "Alice" },
  split: { mode: "equal", members: ["a", "b", "c"].map((id) => ({ id, name: id, owes: "10.00" })) },
  date: "2026-12-05",
  category: null,
  notes: null,
  created_by: "Alice",
  created_at: "2026-12-05T10:00:00Z",
  updated_at: "2026-12-05T10:00:00Z",
  ...over,
});

const args = (d: Draft, isEdit: boolean, members = formMembers(g)) => {
  const r = draftArgs(d, g, members, isEdit);
  if ("error" in r) throw new Error(r.error);
  return r.args;
};

/** Open an expense for editing, apply `change` to the draft, and return what Save would send. */
function editAndSend(e: Expense, change: (d: Draft) => Draft): Args {
  const members = formMembers(g, e);
  const d = initialDraft(g, members, e, "a");
  return edited(args(change(d), true, members), args(d, true, members));
}

test("a new expense starts with everyone active, paid by me, in the group currency", () => {
  const d = initialDraft(g, formMembers(g), undefined, "b");
  assert.equal(d.paidBy, "b");
  assert.equal(d.currency, "EUR");
  assert.deepEqual(d.included, { a: true, b: true, c: true });
  assert.equal(initialDraft(g, formMembers(g), undefined, "z").paidBy, "a", "an archived 'me' falls back to the first member");
});

test("editing lists archived members only if they are on the expense", () => {
  const e = expense({ paid_by: { id: "z", name: "Zoe" } });
  assert.deepEqual(formMembers(g, e).map((m) => m.id), ["a", "b", "c", "z"]);
  assert.deepEqual(formMembers(g, expense()).map((m) => m.id), ["a", "b", "c"]);
});

test("changing the currency clears a rate typed for another one", () => {
  let d = initialDraft(g, formMembers(g), undefined, "a");
  d = setCurrency(d, "USD");
  d = setRate(d, "0.9");
  assert.equal(d.fxRateCur, "USD");
  d = setCurrency(d, "J");
  assert.equal(d.fxRate, "0.9", "not while the code is still being typed");
  d = setCurrency(d, "JPY");
  assert.equal(d.fxRate, "");
});

test("a manual rate on an opened expense belongs to its currency", () => {
  const e = expense({ currency: "USD", fx_rate: 0.9, fx_source: "manual", amount_in_group_currency: "27.00" });
  const d = initialDraft(g, formMembers(g, e), e, "a");
  assert.equal(d.fxRate, "0.9");
  assert.equal(setCurrency(d, "usd").fxRate, "0.9");
  assert.equal(setCurrency(d, "GBP").fxRate, "");
});

test("the rate must be a positive number; empty means ECB (null on an edit)", () => {
  const d = setCurrency(initialDraft(g, formMembers(g), undefined, "a"), "USD");
  assert.deepEqual(draftArgs(setRate(d, "abc"), g, formMembers(g), false), { error: "The rate must be a positive number" });
  assert.deepEqual(draftArgs(setRate(d, "0"), g, formMembers(g), false), { error: "The rate must be a positive number" });
  assert.equal(args(setRate(d, "1,1"), false).fx_rate, 1.1);
  assert.equal(args(d, false).fx_rate, undefined);
  assert.equal(args(d, true).fx_rate, null);
});

test("split arguments for each mode", () => {
  let d = { ...initialDraft(g, formMembers(g), undefined, "a"), amount: "30", description: "Taxi" };
  assert.deepEqual(args(d, false).split, { mode: "equal", members: ["a", "b", "c"] });
  d = { ...d, mode: "shares", shares: { a: "2" }, included: { a: true, b: true, c: false } };
  assert.deepEqual(args(d, false).split, { mode: "shares", shares: { a: 2, b: 1 } });
  d = { ...d, mode: "exact", amounts: { a: "12,5" } };
  assert.deepEqual(args(d, false).split, { mode: "exact", amounts: { a: "12.5", b: "0" } });
  d = { ...d, included: {} };
  assert.deepEqual(draftArgs(d, g, formMembers(g), false), { error: "Pick at least one person to split with" });
});

test("a transfer sends its recipient and no description or split", () => {
  const e = expense({ kind: "transfer", split: { mode: "exact", members: [{ id: "b", name: "Bob", amount: "30.00", owes: "30.00" }] } });
  const d = initialDraft(g, formMembers(g, e), e, "a");
  assert.equal(d.to, "b");
  const a = args(d, true, formMembers(g, e));
  assert.equal(a.to, "b");
  assert.ok(!("split" in a) && !("description" in a));
});

test("an edit sends only what changed", () => {
  assert.deepEqual(editAndSend(expense(), (d) => d), {});
  assert.deepEqual(editAndSend(expense(), (d) => ({ ...d, description: "Lunch" })), { description: "Lunch" });
  assert.deepEqual(editAndSend(expense(), (d) => ({ ...d, notes: "tip incl." })), { notes: "tip incl." });
  assert.deepEqual(editAndSend(expense({ notes: "x" }), (d) => ({ ...d, notes: "" })), { notes: null });
  // An equal split isn't tied to the amount, so it isn't resent with it.
  assert.deepEqual(editAndSend(expense(), (d) => ({ ...d, amount: "45" })), { amount: "45", currency: "EUR" });
});

test("amount, currency, rate and exact amounts are sent together", () => {
  const e = expense({
    currency: "USD",
    fx_rate: 0.9,
    fx_source: "manual",
    split: {
      mode: "exact",
      members: [
        { id: "a", name: "Alice", amount: "20.00", owes: "18.00" },
        { id: "b", name: "Bob", amount: "10.00", owes: "9.00" },
      ],
    },
  });
  const split = { mode: "exact", amounts: { a: "20.00", b: "10.00" } };
  assert.deepEqual(editAndSend(e, (d) => setRate(d, "0.95")), { amount: "30.00", currency: "USD", fx_rate: 0.95, split });
  assert.deepEqual(editAndSend(e, (d) => ({ ...d, date: "2026-12-06" })), { date: "2026-12-06" }, "a date edit keeps the manual rate");
  // Clearing the manual rate goes back to ECB.
  assert.deepEqual(editAndSend(e, (d) => setRate(d, "")), { amount: "30.00", currency: "USD", fx_rate: null, split });
});

test("an ECB rate isn't pinned when the amount changes", () => {
  const e = expense({ currency: "USD", fx_rate: 0.9, fx_source: "ecb" });
  assert.deepEqual(editAndSend(e, (d) => ({ ...d, amount: "40" })), { amount: "40", currency: "USD" });
});

test("preview matches the server's split, and checks exact amounts add up", () => {
  let d: Draft = { ...initialDraft(g, formMembers(g), undefined, "a"), amount: "10" };
  const eur = (v: string) => fmt(v, "EUR");
  assert.deepEqual(preview(d, g, formMembers(g)).parts, { a: eur("3.34"), b: eur("3.33"), c: eur("3.33") });
  d = { ...d, mode: "exact", amounts: { a: "4", b: "4" } };
  assert.equal(preview(d, g, formMembers(g)).note, "2.00 EUR left to assign");
  d = { ...d, amounts: { a: "4", b: "4", c: "2" } };
  assert.equal(preview(d, g, formMembers(g)).note, "Adds up ✓");
  d = { ...d, mode: "equal", currency: "USD" };
  assert.match(preview(d, g, formMembers(g)).parts.a, /^≈ /);
});
