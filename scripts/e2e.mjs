// End-to-end check of the PWA in a real browser, against a running server:
// `npm run dev` in one shell, `npm run e2e` in another.
// Usage: [HEADED=1] [CHROME=/path/to/chrome] node scripts/e2e.mjs [base-url]
// Uses your installed Google Chrome (playwright-core downloads no browser); CHROME overrides it.
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.argv[2] ?? "http://localhost:8787";
const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chrome" }),
  headless: !process.env.HEADED,
});
const ctx = await browser.newContext({ locale: "en-US" });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("dialog", (d) => (d.type() === "prompt" ? d.accept("Chloe B") : d.accept()));
const sent = [];
page.on("request", (r) => r.url().includes("/api/rpc/") && r.method() === "POST" && sent.push({ op: r.url().split("/").pop(), body: r.postDataJSON() }));

let n = 0;
const step = async (name, fn) => {
  try {
    await fn();
  } catch (e) {
    const shot = join(tmpdir(), "quadricount-e2e-failure.png");
    await page.screenshot({ path: shot }).catch(() => {});
    console.log(`  ✗ ${n + 1}. ${name}\n    screenshot: ${shot}`);
    await browser.close();
    throw e;
  }
  console.log(`  ✓ ${++n}. ${name}`);
};
const sheet = () => page.locator("dialog[open]");

await page.goto(BASE);

await step("create a group from the home screen", async () => {
  await page.fill("input[name=name]", "Ski trip");
  await page.fill("textarea[name=members]", "Alice, Bob, Chloé");
  await page.click("button.primary");
  await page.waitForURL(/#\/g\//);
  await page.getByText("Who are you?").waitFor();
});
const token = decodeURIComponent(page.url().match(/#\/g\/([^/]+)/)[1]);
const api = (op, args) =>
  fetch(`${BASE}/api/rpc/${op}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Actor": "other" },
    body: JSON.stringify(args),
  }).then((r) => r.json());

await step("pick who I am", async () => {
  await page.locator(".me-pick button", { hasText: "Alice" }).click();
  await page.getByText("Who are you?").waitFor({ state: "detached" });
});

await step("add an expense with a live split preview; a double-click saves once", async () => {
  await page.click(".fab");
  await sheet().getByPlaceholder("Dinner").fill("Dinner");
  await sheet().getByPlaceholder("0.00").first().fill("10");
  await page.waitForFunction(() => document.querySelectorAll(".split .preview").length === 3);
  const previews = await sheet().locator(".split .preview").allTextContents();
  assert.deepEqual(previews, ["€3.34", "€3.33", "€3.33"]);
  await sheet().getByRole("button", { name: "Save" }).dblclick();
  await sheet().waitFor({ state: "detached" });
  await page.locator(".row .title", { hasText: "Dinner" }).waitFor();
  await page.getByText("you lent €6.66").waitFor();
  const r = await api("list_expenses", {});
  assert.equal(r.total, 1, "double-click recorded twice");
});

await step("changing currency clears the rate typed for the old one", async () => {
  await page.locator(".row", { hasText: "Dinner" }).click();
  const cur = sheet().locator("input.cur");
  await cur.fill("USD");
  const rate = sheet().getByPlaceholder("auto (ECB)");
  await rate.fill("0.9");
  assert.match(await sheet().locator(".fx small").textContent(), /EUR per 1 USD/);
  await cur.fill("JPY");
  assert.equal(await rate.inputValue(), "");
  await sheet().getByRole("button", { name: "Cancel" }).click();
  await sheet().waitFor({ state: "detached" });
});

await step("an edit sends only the changed field, and survives a live update while open", async () => {
  await page.locator(".row", { hasText: "Dinner" }).click();
  await sheet().getByPlaceholder("Dinner").fill("Dinner at Luigi's");
  // Someone else changes the group while the sheet is open.
  await api("add_expense", { description: "Fuel", amount: "40", paid_by: "Bob" });
  await page.locator(".row .title", { hasText: "Fuel" }).waitFor();
  assert.equal(await sheet().getByPlaceholder("Dinner").inputValue(), "Dinner at Luigi's", "typing was wiped");
  sent.length = 0;
  await sheet().getByRole("button", { name: "Save" }).click();
  await sheet().waitFor({ state: "detached" });
  const upd = sent.find((s) => s.op === "update_expense");
  assert.deepEqual(Object.keys(upd.body).sort(), ["description", "id"]);
  await page.locator(".row .title", { hasText: "Luigi" }).waitFor();
});

await step("search filters the list", async () => {
  await page.fill("input[name=q]", "fuel");
  await page.press("input[name=q]", "Enter");
  await page.waitForFunction(() => document.querySelectorAll(".list .row").length === 1);
  await page.fill("input[name=q]", "");
  await page.press("input[name=q]", "Enter");
  await page.waitForFunction(() => document.querySelectorAll(".list .row").length === 2);
});

await step("balances and settle-up; Mark paid records a transfer", async () => {
  await page.click(".tabs a:has-text('Balances')");
  await page.locator(".balances li").nth(2).waitFor();
  const before = await page.locator(".settle").count();
  assert.ok(before > 0);
  await page.locator(".settle button").first().click();
  await page.waitForFunction((b) => document.querySelectorAll(".settle").length < b, before);
});

await step("group tab: a typed name survives a live update; add member; rename; key; undo", async () => {
  await page.click(".tabs a:has-text('Group')");
  const rename = page.locator("form.inline input[name=name][maxlength='100']");
  await rename.fill("Ski trip 2027");
  await api("add_member", { name: "Dan" });
  await page.locator(".members li", { hasText: "Dan" }).waitFor();
  assert.equal(await rename.inputValue(), "Ski trip 2027", "typing was wiped");
  await page.fill("input[placeholder='Add a person']", "Eve");
  await page.click("button:has-text('Add')");
  await page.locator(".members li", { hasText: "Eve" }).waitFor();
  assert.equal(await page.inputValue("input[placeholder='Add a person']"), "");
  await page.locator(".members li", { hasText: "Chloé" }).getByRole("button", { name: "Rename" }).click();
  await page.locator(".members li", { hasText: "Chloe B" }).waitFor();
  await page.fill("input[placeholder='Label, e.g. claude']", "claude");
  await page.click("button:has-text('Create key')");
  await sheet().getByText("won't be shown again").waitFor();
  await sheet().getByRole("button", { name: "Done" }).click();
  await sheet().waitFor({ state: "detached" });
  await page.locator(".members li", { hasText: "never used" }).waitFor();
  await page.locator(".log li", { hasText: "Updated Chloe B" }).getByRole("button", { name: "Undo" }).click();
  await page.locator(".members li", { hasText: "Chloé" }).waitFor();
  await page.locator(".bar-title h1", { hasText: "Ski trip" }).waitFor();
});

await step("offline: a new expense waits in the outbox, then syncs when back online", async () => {
  await page.click(".tabs a:has-text('Expenses')");
  await page.locator(".row .title", { hasText: "Fuel" }).waitFor();
  await ctx.setOffline(true);
  await page.click(".fab");
  await sheet().getByPlaceholder("Dinner").fill("Croissants");
  await sheet().getByPlaceholder("0.00").first().fill("6");
  await sheet().getByRole("button", { name: "Save" }).click();
  await sheet().waitFor({ state: "detached" });
  await page.locator(".row.pending", { hasText: "Croissants" }).waitFor();
  await page.locator("#banner", { hasText: "1 change waiting to sync" }).waitFor();
  await ctx.setOffline(false);
  await page.locator(".row .title", { hasText: "Croissants" }).waitFor({ timeout: 15000 });
  await page.locator(".row.pending").waitFor({ state: "detached" });
  await page.locator("#banner").waitFor({ state: "detached" });
});

await step("offline: a queued Mark paid can't be tapped again, and syncs once", async () => {
  await page.click(".tabs a:has-text('Balances')");
  const first = page.locator(".settle").first();
  await first.waitFor();
  const pair = await first.locator("span").first().textContent();
  const before = (await api("list_expenses", { kind: "transfer" })).total;
  await ctx.setOffline(true);
  await first.getByRole("button", { name: "Mark paid" }).click();
  const waiting = page.locator(".settle.pending", { hasText: pair });
  await waiting.getByText("waiting to sync").waitFor();
  assert.ok(await waiting.getByRole("button", { name: "Mark paid" }).isDisabled(), "a queued payment can be marked paid again");
  await ctx.setOffline(false);
  await waiting.waitFor({ state: "detached", timeout: 15000 });
  await page.locator("#banner").waitFor({ state: "detached" });
  assert.equal((await api("list_expenses", { kind: "transfer" })).total, before + 1);
  await page.click(".tabs a:has-text('Expenses')");
});

await step("delete from the sheet", async () => {
  await page.locator(".row", { hasText: "Croissants" }).click();
  await sheet().getByRole("button", { name: "Delete" }).click();
  await page.locator(".row .title", { hasText: "Croissants" }).waitFor({ state: "detached" });
});

await step("home lists the group with my balance; reopening restores the view", async () => {
  await page.click("a.back");
  await page.locator(".group-card", { hasText: "Ski trip" }).waitFor();
  const bal = await page.locator(".group-card span").nth(1).textContent();
  assert.match(bal, /€/);
  await page.click(".group-card");
  await page.locator(".row .title", { hasText: "Fuel" }).waitFor();
});

// The offline step makes the browser log its failed requests; anything else is a bug.
assert.deepEqual(errors.filter((e) => !e.includes("ERR_INTERNET_DISCONNECTED")), [], "console errors");
console.log(`All ${n} UI checks passed.`);
await browser.close();
