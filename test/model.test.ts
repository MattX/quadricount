import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertValid,
  buildExpense,
  describeExpense,
  expenseOut,
  resolveMember,
  type ExpenseInput,
  type ExpenseSnap,
  type MemberRow,
  type WriteContext,
} from "../src/model.ts";

const member = (id: string, name: string, position: number, archived = 0): MemberRow => ({
  id,
  name,
  archived,
  position,
  created_at: "2026-12-01T00:00:00Z",
});
const members = [member("a", "Alice", 0), member("b", "Bob", 1), member("c", "Chloé", 2), member("z", "Zoe", 3, 1)];
const names = new Map(members.map((m) => [m.id, m.name]));

/** ECB rates by date; any other lookup fails like a rate that isn't loaded yet. */
const ecb: Record<string, number> = { "2026-12-01": 0.9, "2026-12-02": 0.95 };
const w = (over: Partial<WriteContext> = {}): WriteContext => ({
  base: "EUR",
  members,
  rate: (from, to, date) => {
    if (from !== "USD" || to !== "EUR" || !(date in ecb)) throw new Error(`no rate ${from}->${to} ${date}`);
    return ecb[date];
  },
  actor: "Alice",
  at: "2026-12-05T10:00:00.000Z",
  ...over,
});
const build = (input: ExpenseInput, existing?: ExpenseSnap, over?: Partial<WriteContext>) =>
  buildExpense(input, w(over), existing);
const owed = (s: ExpenseSnap) => s.splits.map((x) => [x.member_id, x.owed]);

test("a new expense splits equally between active members, remainder to the first", () => {
  const s = build({ description: " Dinner ", amount: "10", paid_by: "alice" });
  assert.deepEqual(owed(s), [["a", 334], ["b", 333], ["c", 333]]);
  assert.equal(s.row.description, "Dinner");
  assert.equal(s.row.date, "2026-12-05");
  assert.equal(s.row.created_by, "Alice");
  assert.equal(s.row.fx_source, "same");
});

test("splits come out in group order whatever order they were given in", () => {
  const s = build({
    description: "Taxi",
    amount: "40",
    paid_by: "a",
    split: { mode: "exact", amounts: { Chloé: "15", Bob: "25" } },
  });
  assert.deepEqual(owed(s), [["b", 2500], ["c", 1500]]);
  assert.equal(s.row.split_mode, "exact");
});

test("split errors: duplicates, negative, exact amounts that don't add up", () => {
  const base = { description: "x", amount: "10", paid_by: "a" };
  assert.throws(() => build({ ...base, split: { mode: "shares", shares: { a: 1, Alice: 2 } } }), /appears twice/);
  assert.throws(() => build({ ...base, split: { mode: "exact", amounts: { a: "-1", b: "11" } } }), /Negative/);
  assert.throws(() => build({ ...base, split: { mode: "exact", amounts: { a: "4", b: "5" } } }), /adds up to 9.00/);
});

test("foreign currency: the ECB rate for the date, or a manual one", () => {
  const ecbRate = build({ description: "x", amount: "10", currency: "USD", paid_by: "a", date: "2026-12-01" });
  assert.deepEqual([ecbRate.row.fx_rate, ecbRate.row.fx_source, ecbRate.row.amount_base], [0.9, "ecb", 900]);
  const manual = build({ description: "x", amount: "10", currency: "USD", fx_rate: 0.8, paid_by: "a" });
  assert.deepEqual([manual.row.fx_rate, manual.row.fx_source, manual.row.amount_base], [0.8, "manual", 800]);
  // A missing rate surfaces as whatever the lookup throws (NeedRate in the Durable Object).
  assert.throws(() => build({ description: "x", amount: "10", currency: "USD", paid_by: "a", date: "2026-11-01" }), /no rate/);
});

test("on an edit, a manual rate stays with the expense and an ECB rate follows the date", () => {
  const manual = build({ description: "x", amount: "10", currency: "USD", fx_rate: 0.8, paid_by: "a", date: "2026-12-01" });
  assert.equal(build({ date: "2026-12-02" }, manual).row.fx_rate, 0.8);
  assert.equal(build({ fx_rate: null }, manual).row.fx_source, "ecb");
  const ecbRate = build({ description: "x", amount: "10", currency: "USD", paid_by: "a", date: "2026-12-01" });
  assert.equal(build({ date: "2026-12-02" }, ecbRate).row.fx_rate, 0.95);
  assert.equal(build({ notes: "n" }, ecbRate, { rate: () => assert.fail("no lookup needed") }).row.fx_rate, 0.9);
});

test("changing the currency needs the amount, and drops a manual rate", () => {
  const manual = build({ description: "x", amount: "10", currency: "USD", fx_rate: 0.8, paid_by: "a" });
  assert.throws(() => build({ currency: "EUR" }, manual), /Give `amount` too/);
  const eur = build({ currency: "EUR", amount: "10" }, manual);
  assert.deepEqual([eur.row.fx_rate, eur.row.fx_source, eur.row.amount_base], [1, "same", 1000]);
});

test("an edit that leaves the money alone keeps the stored figures", () => {
  const s = build({ description: "Dinner", amount: "10", paid_by: "a" });
  // As if saved under older rounding rules: the edit must not recompute it.
  const stored: ExpenseSnap = { ...s, splits: [{ ...s.splits[0], owed: 333 }, s.splits[1], { ...s.splits[2], owed: 334 }] };
  assert.deepEqual(owed(build({ notes: "with dessert" }, stored)), [["a", 333], ["b", 333], ["c", 334]]);
  assert.deepEqual(owed(build({ amount: "10.01" }, stored)), [["a", 334], ["b", 334], ["c", 333]]);
});

test("transfers: one recipient, no split, and `to` only for transfers", () => {
  const t = build({ kind: "transfer", description: "Bob → Alice", amount: "11", paid_by: "b", to: "Alice" });
  assert.deepEqual(owed(t), [["a", 1100]]);
  assert.equal(describeExpense(t, names), "Bob paid back 11.00 EUR");
  assert.throws(() => build({ kind: "transfer", description: "x", amount: "1", paid_by: "b" }), /`to` is required/);
  assert.throws(() => build({ split: { mode: "equal" } }, t), /A transfer has no split/);
  assert.throws(() => build({ description: "x", amount: "1", paid_by: "a", to: "b" }), /only applies to transfers/);
  assert.throws(() => assertValid(build({ to: "b" }, t), members), /two different members/);
});

test("resolveMember: by id, or by a name only one member has", () => {
  assert.equal(resolveMember("CHLOÉ", members).id, "c");
  assert.throws(() => resolveMember("Dan", members), /No member "Dan". Members: Alice, Bob, Chloé$/);
  const twins = [...members, member("a2", "alice", 4)];
  assert.throws(() => resolveMember("Alice", twins), /matches several members/);
});

test("expenseOut shows conversion details only for a foreign currency", () => {
  const eur = expenseOut(build({ description: "x", amount: "10", paid_by: "a" }), "EUR", names);
  assert.equal(eur.fx_rate, undefined);
  assert.deepEqual(eur.split.members[0], { id: "a", name: "Alice", owes: "3.34" });
  const usd = expenseOut(
    build({ description: "x", amount: "10", currency: "USD", paid_by: "a", date: "2026-12-01" }),
    "EUR",
    names,
  );
  assert.deepEqual([usd.amount, usd.amount_in_group_currency, usd.fx_source], ["10.00", "9.00", "ecb"]);
});
