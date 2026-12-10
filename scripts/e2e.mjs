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
// Requests the tests make fail on purpose log errors too.
const tolerated = ["ERR_INTERNET_DISCONNECTED", "/api/ws-ticket"];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(`${m.text()} (${m.location().url})`));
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
  // While it syncs, it never disappears: it is waiting, or in the list, even when fetching
  // the group again is slow.
  await page.route("**/api/rpc/get_snapshot", async (r) => (await new Promise((t) => setTimeout(t, 1000)), r.continue()));
  await page.evaluate(() => {
    const shown = () => [...document.querySelectorAll(".row .title")].some((t) => t.textContent === "Croissants");
    window.gap = false;
    window.watch = new MutationObserver(() => shown() || (window.gap = true));
    window.watch.observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await ctx.setOffline(false);
  await page.locator(".row:not(.pending) .title", { hasText: "Croissants" }).waitFor({ timeout: 15000 });
  await page.locator(".row.pending").waitFor({ state: "detached" });
  await page.locator("#banner").waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => (window.watch.disconnect(), window.gap)), false, "the expense vanished while syncing");
  await page.unrouteAll({ behavior: "wait" }); // lets a refresh still held go through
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

await step("a payment that synced can't be marked paid again before suggestions refresh, with no live updates", async () => {
  await api("add_expense", { description: "Tickets", amount: "30", paid_by: "Alice" });
  // No live connection: only the versions on responses can tell the page what changed.
  await page.route("**/api/ws-ticket", (r) => r.fulfill({ status: 503, body: "{}" }));
  await page.reload();
  await page.click(".tabs a:has-text('Balances')");
  const first = page.locator(".settle").first();
  await first.waitFor();
  const pair = await first.locator("span").first().textContent();
  const amount = await first.locator(".num").textContent();
  const suggestion = page.locator(".settle", { hasText: pair }).filter({ hasText: amount });
  const before = (await api("list_expenses", { kind: "transfer" })).total;

  // Offline: the payment, then a rename behind it, both queued.
  await ctx.setOffline(true);
  await first.getByRole("button", { name: "Mark paid" }).click();
  await page.locator(".settle.pending", { hasText: pair }).waitFor();
  await page.click(".tabs a:has-text('Group')");
  const rename = page.locator("form.inline input[name=name][maxlength='100']");
  await rename.fill("Ski trip 2028");
  await rename.press("Enter");
  await page.click(".tabs a:has-text('Balances')");

  // Back online, the payment goes through and the rename is held while sending.
  let release;
  const held = new Promise((r) => (release = r));
  await page.route("**/api/rpc/update_group", async (r) => (await held, r.continue()));
  await ctx.setOffline(false);
  for (let i = 0; (await api("list_expenses", { kind: "transfer" })).total === before; i++) {
    assert.ok(i < 100, "the payment never synced");
    await page.waitForTimeout(100);
  }
  // From then on, the old suggestion is never actionable, and fresh ones replace it while
  // the rename is still sending.
  for (const b of await suggestion.getByRole("button", { name: "Mark paid" }).all()) {
    assert.ok(await b.isDisabled(), "a synced payment can be marked paid again");
  }
  await suggestion.waitFor({ state: "detached" });
  release();
  await page.locator("#banner").waitFor({ state: "detached" });
  assert.equal((await api("list_expenses", { kind: "transfer" })).total, before + 1);
  await page.unroute("**/api/rpc/update_group");
  await page.unroute("**/api/ws-ticket");
});

await step("a change made before the live connection opens shows up, even if the first load was in flight", async () => {
  await page.click(".tabs a:has-text('Expenses')");
  let releaseList, releaseTicket;
  const listHeld = new Promise((r) => (releaseList = r));
  const ticketHeld = new Promise((r) => (releaseTicket = r));
  let firstList = true;
  let listRead;
  const listWasRead = new Promise((r) => (listRead = r));
  // The first snapshot request reads the group now, and its answer is held back.
  await page.route("**/api/rpc/get_snapshot", async (r) => {
    if (!firstList) return r.continue();
    firstList = false;
    const response = await r.fetch();
    listRead();
    await listHeld;
    await r.fulfill({ response });
  });
  await page.route("**/api/ws-ticket", async (r) => (await ticketHeld, r.continue()));
  await page.reload();
  await listWasRead;
  // Someone adds an expense before the live connection opens...
  await api("add_expense", { description: "Late pizza", amount: "18", paid_by: "Bob" });
  const socket = page.waitForEvent("websocket");
  releaseTicket();
  await (await socket).waitForEvent("framereceived");
  // ...and only then does the first answer, from before the expense, arrive.
  releaseList();
  await page.locator(".row .title", { hasText: "Late pizza" }).waitFor({ timeout: 10000 });
  await page.unroute("**/api/rpc/get_snapshot");
  await page.unroute("**/api/ws-ticket");
});

/** Wait until a page shows the server's current settle-up suggestions. */
async function suggestionsMatch(p) {
  const want = (await api("settle_up", {})).transfers.map((t) => `${t.from.name} pays ${t.to.name} ${t.amount}`);
  const shown = () =>
    p.locator(".settle").evaluateAll((rows) =>
      rows.map((r) => `${r.children[0].textContent.replace(" · waiting to sync", "")} ${r.children[1].textContent.replace(/[^\d.]/g, "")}`),
    );
  for (let i = 0; JSON.stringify(await shown()) !== JSON.stringify(want); i++) {
    assert.ok(i < 100, `suggestions shown ${JSON.stringify(await shown())}, server has ${JSON.stringify(want)}`);
    await p.waitForTimeout(100);
  }
}

await step("two devices paying the same suggestion record it once", async () => {
  await api("add_expense", { description: "Boat", amount: "24", paid_by: "Bob" });
  // Another device, with no live updates, so it keeps showing the suggestion.
  const ctx2 = await browser.newContext({ locale: "en-US" });
  const page2 = await ctx2.newPage();
  page2.on("dialog", (d) => d.accept());
  await page2.route("**/api/ws-ticket", (r) => r.fulfill({ status: 503, body: "{}" }));
  await page2.goto(`${BASE}/#/g/${encodeURIComponent(token)}/balances`);
  const first = page2.locator(".settle").first();
  await first.waitFor();
  const amount = await first.locator(".num").textContent();
  const [t] = (await api("settle_up", {})).transfers;
  assert.ok(amount.includes(t.amount), "the device shows the same first suggestion");
  const before = (await api("list_expenses", { kind: "transfer" })).total;
  // Someone records it first (here an agent, with the suggestion's expect_balances)...
  const args = { from: t.from.id, to: t.to.id, amount: t.amount, expect_balances: t.expect_balances };
  assert.ok((await api("add_transfer", args)).id);
  // ...then the other device taps the same suggestion: refused, and its view refreshes.
  await first.getByRole("button", { name: "Mark paid" }).click();
  await page2.locator("#toast", { hasText: "the group changed since this was suggested" }).waitFor();
  await suggestionsMatch(page2);
  assert.equal((await api("list_expenses", { kind: "transfer" })).total, before + 1);
  assert.match((await api("add_transfer", args)).error, /balance is now/);
  await ctx2.close();
});

await step("settle-up recovers from a failed refresh when the live connection comes back", async () => {
  let socket;
  await page.routeWebSocket(/\/api\/ws\?/, (ws) => {
    ws.connectToServer();
    socket = ws;
  });
  await page.reload();
  await page.click(".tabs a:has-text('Balances')");
  await page.locator(".settle").first().waitFor();
  // A change is announced, and the refresh it causes is lost.
  tolerated.push("/api/rpc/get_snapshot");
  await page.route("**/api/rpc/get_snapshot", (r) => r.abort(), { times: 1 });
  const dropped = page.waitForEvent("requestfailed", (r) => r.url().includes("get_snapshot"));
  await api("add_expense", { description: "Ferry", amount: "17", paid_by: "Alice" });
  await dropped;
  // The live connection drops and comes back, announcing the version again.
  const reconnected = page.waitForEvent("websocket");
  await socket.close();
  await reconnected;
  await suggestionsMatch(page);
  assert.equal(await page.locator(".settle button:disabled").count(), 0, "fresh suggestions are actionable");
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

assert.deepEqual(
  errors.filter((e) => !tolerated.some((t) => e.includes(t))),
  [],
  "console errors",
);
console.log(`All ${n} UI checks passed.`);
await browser.close();
