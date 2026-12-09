import { test } from "node:test";
import assert from "node:assert/strict";
import { allocate, convert, formatAmount, parseAmount, settle } from "../src/money.ts";

test("parseAmount is exact and currency-aware", () => {
  assert.equal(parseAmount("12.5", "EUR"), 1250);
  assert.equal(parseAmount(12.34, "EUR"), 1234);
  assert.equal(parseAmount("1000", "JPY"), 1000);
  assert.equal(parseAmount("1.230", "EUR"), 123);
  assert.equal(parseAmount("1.234", "KWD"), 1234);
  assert.throws(() => parseAmount("1.234", "EUR"), /too many decimals/);
  assert.throws(() => parseAmount("12,50", "EUR"), /Invalid amount/);
  assert.throws(() => parseAmount("1.5", "JPY"), /too many decimals/);
});

test("parseAmount takes a number at the decimal it was written as, never rounding it", () => {
  assert.equal(parseAmount(1234567890.123, "KWD"), 1234567890123);
  assert.equal(parseAmount(1e3, "JPY"), 1000);
  assert.equal(parseAmount(1.5e-2, "KWD"), 15);
  assert.equal(parseAmount(-0, "EUR"), 0);
  assert.throws(() => parseAmount(0.00000001, "EUR"), /too many decimals/);
  assert.throws(() => parseAmount(0.1 + 0.2, "EUR"), /send it as a string/); // 0.30000000000000004
  assert.throws(() => parseAmount(1234567890.1234567, "KWD"), /send it as a string/);
  assert.throws(() => parseAmount(Infinity, "EUR"), /Invalid/);
  assert.throws(() => parseAmount(NaN, "EUR"), /Invalid/);
});

test("formatAmount round-trips", () => {
  assert.equal(formatAmount(1250, "EUR"), "12.50");
  assert.equal(formatAmount(-5, "EUR"), "-0.05");
  assert.equal(formatAmount(1000, "JPY"), "1000");
});

test("convert scales between currencies with different decimals", () => {
  assert.equal(convert(1000, "USD", "EUR", 0.9), 900);
  assert.equal(convert(1000, "JPY", "EUR", 0.0062), 620);
  assert.equal(convert(1234, "EUR", "EUR", 2), 1234);
});

test("convert uses exact decimal arithmetic and rounds half up", () => {
  // 3.50 * 1.15 = 4.025 exactly; in binary floating point it lands just below the half.
  assert.ok(3.5 * 1.15 * 100 < 402.5);
  assert.equal(convert(350, "USD", "EUR", 1.15), 403);
  assert.equal(convert(1, "USD", "EUR", 0.5), 1); // 0.005 -> 0.01
  assert.equal(convert(5000, "JPY", "EUR", 0.0057356), 2868);
  assert.equal(convert(100, "EUR", "USD", 1e-7), 0);
});

test("allocate is exact with fractional weights", () => {
  assert.deepEqual(allocate(100, [0.1, 0.2]), [33, 67]);
  assert.deepEqual(allocate(1000, [1.5, 1.5, 1]), [375, 375, 250]);
  // Weights count at their printed decimal value: 0.1 + 0.2 prints as 0.30000000000000004.
  assert.deepEqual(allocate(2, [0.1 + 0.2, 0.3, 0.3]), [1, 1, 0]);
});

test("allocate sums exactly and is deterministic", () => {
  assert.deepEqual(allocate(1000, [1, 1, 1]), [334, 333, 333]);
  assert.deepEqual(allocate(100, [2, 1]), [67, 33]);
  assert.deepEqual(allocate(1250, [500, 750]), [500, 750]);
  assert.deepEqual(allocate(-1000, [1, 1, 1]), [-334, -333, -333]);
  for (let i = 0; i < 200; i++) {
    const total = Math.floor(Math.random() * 100000);
    const w = Array.from({ length: 1 + (i % 7) }, () => Math.random() * 5 + 0.01);
    assert.equal(allocate(total, w).reduce((a, b) => a + b, 0), total);
  }
  assert.throws(() => allocate(100, [0, 0]));
  assert.throws(() => allocate(100, []));
});

test("settle zeroes balances with at most n-1 transfers", () => {
  const b = { a: 3000, b: -1000, c: -1500, d: -500 };
  const t = settle({ ...b });
  assert.ok(t.length <= 3);
  const after: Record<string, number> = { ...b };
  for (const { from, to, amount } of t) {
    after[from] += amount;
    after[to] -= amount;
  }
  assert.ok(Object.values(after).every((v) => v === 0));
  assert.deepEqual(settle({ a: 0, b: 0 }), []);
});
