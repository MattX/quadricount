// Quadricount PWA. No framework: state -> HTML string -> #app.
// All API calls go through POST /api/rpc/<op>, the same operations agents use.
// money.js is built from src/money.ts, so previews use exactly the server's arithmetic.
import { allocate, formatAmount, minorUnits, parseAmount } from "/money.js";

const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const store = {
  get(k, d) {
    try {
      return JSON.parse(localStorage.getItem(k)) ?? d;
    } catch {
      return d;
    }
  },
  set(k, v) {
    localStorage.setItem(k, JSON.stringify(v));
  },
};
const uuid = () => crypto.randomUUID();
const todayISO = () => new Date().toISOString().slice(0, 10);

// ---------- money ----------

const fmt = (amount, cur) => {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: cur }).format(Number(amount));
  } catch {
    return `${amount} ${cur}`;
  }
};
/** Minor units for a typed amount, or null while the input isn't a valid amount yet. */
const toMinor = (v, cur) => {
  try {
    return parseAmount(String(v).trim().replace(",", "."), cur);
  } catch {
    return null;
  }
};
const fromMinor = (m, cur) => formatAmount(m, cur);
const knownCurrency = (cur) => {
  try {
    return /^[A-Z]{3}$/.test(cur) && minorUnits(cur) >= 0;
  } catch {
    return false;
  }
};

// ---------- local data ----------

const groups = () => store.get("qc.groups", []);
const groupEntry = (token) => groups().find((g) => g.token === token);
function saveGroup(token, patch) {
  const list = groups();
  const i = list.findIndex((g) => g.token === token);
  if (i < 0) list.unshift({ token, ...patch });
  else list[i] = { ...list[i], ...patch };
  store.set("qc.groups", list);
}
function forgetGroup(token) {
  store.set("qc.groups", groups().filter((g) => g.token !== token));
}

// ---------- API, with offline cache ----------

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function rpc(token, op, args = {}, idem) {
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  const me = groupEntry(token)?.meName;
  if (me) headers["X-Actor"] = encodeURIComponent(me);
  if (idem) headers["Idempotency-Key"] = idem;
  const res = await fetch(`/api/rpc/${op}`, {
    method: "POST",
    headers,
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(20_000), // a hung request would hold up the outbox
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || res.statusText);
  return data;
}

/** Read: fresh from the network, falling back to the last copy when offline. */
async function read(token, op, args = {}) {
  const key = `qc.cache.${token.split(".")[0]}.${op}.${JSON.stringify(args)}`;
  try {
    const data = await rpc(token, op, args);
    store.set(key, data);
    return data;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    const cached = store.get(key, null);
    if (cached) return cached;
    throw new Error("You're offline and this hasn't been loaded before");
  }
}

/**
 * Failures worth retrying later with the same idempotency key: no network, timeouts,
 * rate limits, server errors. Anything else (bad input, revoked link) won't fix itself.
 */
const retryable = (e) => !(e instanceof ApiError) || e.status === 408 || e.status === 429 || e.status >= 500;

// ---------- outbox: every write, in the order it was made ----------
//
// Every write goes through one outbox shared by all tabs. Writes to a group are sent in the
// order they were made, so a change can never overtake an earlier one to the same group that
// is still waiting. Groups don't wait on each other. Each write is its own IndexedDB record
// under an auto-increment key, indexed by group: adding and acknowledging are single atomic
// operations (no read-modify-write of a shared list), and key order is the order made.

const groupOf = (token) => token.replace(/^qck_/, "").split(".")[0];

const outboxDB = new Promise((resolve, reject) => {
  const req = indexedDB.open("qc", 2);
  req.onupgradeneeded = () => {
    const db = req.result;
    // Version 1 (unreleased builds only) had no group index; start over rather than migrate.
    if (db.objectStoreNames.contains("outbox")) db.deleteObjectStore("outbox");
    db.createObjectStore("outbox", { keyPath: "seq", autoIncrement: true }).createIndex("group", "group");
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
async function outboxTx(mode, fn) {
  const db = await outboxDB;
  return new Promise((resolve, reject) => {
    const tx = db.transaction("outbox", mode);
    const req = fn(tx.objectStore("outbox"));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
const outbox = {
  add: (item) => outboxTx("readwrite", (s) => s.add(item)), // resolves to the new seq
  /** The group's oldest waiting write (index entries with equal keys come in seq order). */
  first: (group) => outboxTx("readonly", (s) => s.index("group").getAll(group, 1)).then((r) => r[0]),
  all: () => outboxTx("readonly", (s) => s.getAll()),
  remove: (seq) => outboxTx("readwrite", (s) => s.delete(seq)),
};

/** Synchronous copy of the outbox, for rendering; kept current across tabs. */
let pending = [];
const outboxChannel = new BroadcastChannel("qc-outbox");
async function syncOutbox() {
  const shown = (list) => list.filter((q) => q.token === view.token && q.op === "add_expense").map((q) => q.seq).join();
  const before = shown(pending);
  pending = await outbox.all();
  updateBanner();
  // Re-render only when the "waiting to sync" rows changed, so typing isn't interrupted.
  if (view.token && view.tab === "expenses" && shown(pending) !== before) renderGroup();
}
outboxChannel.onmessage = syncOutbox;
const outboxChanged = () => (outboxChannel.postMessage(0), syncOutbox());

/**
 * Write: added to the outbox, then sent along with anything queued before it for the same
 * group. Returns the result if it went through now, null if it is waiting (offline, server
 * down) or another tab sent it; throws if the server rejected it.
 */
async function write(token, op, args, label) {
  const group = groupOf(token);
  const seq = await outbox.add({ group, token, op, args, label, idem: uuid(), at: Date.now() });
  outboxChanged();
  const { done, stalled } = await drain(group, seq, true);
  const own = done.get(seq);
  if (own && "error" in own) throw own.error;
  if (own) return own.result;
  if (stalled) {
    toast(stalled instanceof ApiError ? "Server unavailable: saved, will retry" : "Offline: saved, will sync when you're back online");
  }
  return null;
}

/**
 * Send a group's queued writes in order until none are left or one fails in a way worth
 * retrying, which stops the drain so nothing behind it goes first. One tab drains a group
 * at a time; write() waits its turn, the periodic flush skips if another tab is at it.
 */
const drainChains = new Map(); // stand in for the locks in browsers without Web Locks
function drain(group, own, wait) {
  const run = () => replay(group, own);
  if (navigator.locks) {
    return navigator.locks.request(`qc-outbox:${group}`, { ifAvailable: !wait }, (lock) => (lock ? run() : { done: new Map() }));
  }
  const next = (drainChains.get(group) ?? Promise.resolve()).then(run, run);
  drainChains.set(group, next);
  return next;
}

async function replay(group, own) {
  const done = new Map();
  for (let item; (item = await outbox.first(group)); ) {
    try {
      done.set(item.seq, { result: await rpc(item.token, item.op, item.args, item.idem) });
    } catch (e) {
      if (retryable(e)) return { done, stalled: e }; // kept, with its idempotency key
      done.set(item.seq, { error: e });
      if (item.seq !== own) toast(`Couldn't sync "${item.label}": ${e.message}`);
    }
    await outbox.remove(item.seq);
    outboxChanged();
  }
  return { done };
}

/** Retry every group with waiting writes, each independently. */
async function flush() {
  const groups = new Set((await outbox.all()).map((q) => q.group));
  const results = await Promise.all([...groups].map((g) => drain(g, null, false)));
  if (results.some((r) => r.done.size) && view.token) refresh();
}

function updateBanner() {
  const n = pending.length;
  const el = $("#banner");
  el.hidden = n === 0 && navigator.onLine;
  el.textContent = n
    ? `${n} change${n > 1 ? "s" : ""} waiting to sync`
    : navigator.onLine
      ? ""
      : "Offline: showing saved data";
}
addEventListener("online", () => (updateBanner(), flush()));
addEventListener("offline", updateBanner);
setInterval(flush, 30000);

let toastTimer;
function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3500);
}

// ---------- live updates ----------

let socket;
let socketFor = null; // token we're connected or connecting to
let connectSeq = 0; // bumping this cancels any connection attempt in progress

async function connect(token) {
  if (socketFor === token) return;
  disconnect();
  socketFor = token;
  const seq = ++connectSeq;
  const retry = () => {
    if (seq !== connectSeq) return;
    socketFor = null;
    setTimeout(() => view.token === token && connect(token), 3000);
  };
  // Trade the token (sent in a header) for a single-use ticket, so it never appears in a URL.
  let ticket;
  try {
    const res = await fetch("/api/ws-ticket", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(res.statusText);
    ({ ticket } = await res.json());
  } catch {
    return retry();
  }
  if (seq !== connectSeq) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/api/ws?ticket=${encodeURIComponent(ticket)}`);
  socket = ws;
  let ping;
  ws.onopen = () => (ping = setInterval(() => ws.send("ping"), 30000));
  ws.onmessage = (e) => {
    if (e.data !== "pong" && view.token === token) refresh();
  };
  ws.onclose = () => {
    clearInterval(ping);
    retry();
  };
}

function disconnect() {
  connectSeq++;
  socketFor = null;
  const s = socket;
  socket = null;
  s?.close();
}

// ---------- routing ----------

const view = { token: null, tab: "expenses", q: "", data: {} };

function route() {
  const m = location.hash.match(/^#\/g\/([^/]+)(?:\/(\w+))?/);
  if (m) {
    const token = decodeURIComponent(m[1]);
    const tab = m[2] || "expenses";
    if (view.token !== token) view.data = {};
    Object.assign(view, { token, tab });
    connect(token);
    renderGroup();
    refresh();
  } else {
    view.token = null;
    disconnect();
    renderHome();
  }
}
addEventListener("hashchange", route);

let refreshSeq = 0;

/**
 * Load what the current tab needs. Results are collected separately and applied in one
 * step, and only if this is still the newest refresh and the user is still on the same
 * group and tab, so a slow response can never land in another group's view.
 */
async function refresh() {
  const { token, tab, q } = view;
  if (!token) return;
  const seq = ++refreshSeq;
  const next = {};
  let error = null;
  try {
    next.group = await read(token, "get_group");
    if (tab === "expenses") next.expenses = await read(token, "list_expenses", { limit: 200, ...(q && { q }) });
    if (tab === "balances") {
      [next.balances, next.settle] = await Promise.all([read(token, "get_balances"), read(token, "settle_up")]);
    }
    if (tab === "settings") {
      [next.log, next.keys] = await Promise.all([
        read(token, "get_log", { limit: 40 }),
        read(token, "list_keys").catch(() => ({ items: [] })),
      ]);
    }
  } catch (e) {
    error = e.status === 401 ? "This link is invalid or no longer works." : e.message;
  }
  if (seq !== refreshSeq || view.token !== token || view.tab !== tab) return;
  view.data = { ...view.data, ...next };
  view.error = error;
  if (next.group) saveGroup(token, { name: next.group.name, currency: next.group.currency, ...myBalance(token, next.group) });
  renderGroup();
}

function myBalance(token, group) {
  const meId = groupEntry(token)?.meId;
  const me = group.members.find((m) => m.id === meId);
  return me ? { myBalance: me.balance } : {};
}

// ---------- home ----------

function renderHome() {
  const list = groups();
  $("#app").innerHTML = `
    <header class="bar"><h1 class="brand">${logo()} Quadricount</h1></header>
    <section class="page">
      ${
        list.length
          ? `<ul class="cards">${list
              .map(
                (g) => `<li><a class="card group-card" href="#/g/${encodeURIComponent(g.token)}">
                  <span class="title">${esc(g.name || "Group")}</span>
                  ${g.myBalance != null ? `<span class="${Number(g.myBalance) < 0 ? "neg" : "pos"}">${fmt(g.myBalance, g.currency)}</span>` : ""}
                </a></li>`,
              )
              .join("")}</ul>`
          : `<p class="empty">Split costs with friends. Every group gets a link to share, and API keys your agents can use.</p>`
      }
      <form class="card form" id="create">
        <h2>New group</h2>
        <label>Name <input name="name" required maxlength="100" placeholder="Ski trip" /></label>
        <label>Currency <input name="currency" required value="EUR" list="currencies" maxlength="3" class="cur" /></label>
        <label>People <textarea name="members" rows="2" placeholder="Alice, Bob, Chloé"></textarea></label>
        <button class="primary">Create</button>
      </form>
      <form class="card form" id="join">
        <h2>Open a shared group</h2>
        <input name="link" placeholder="Paste the group link" required />
        <button>Open</button>
      </form>
    </section>`;
}

// ---------- group ----------

function renderGroup() {
  const { token, tab, data } = view;
  const g = data.group;
  const entry = groupEntry(token) || {};
  const tabs = [
    ["expenses", "Expenses"],
    ["balances", "Balances"],
    ["settings", "Group"],
  ];
  $("#app").innerHTML = `
    <header class="bar">
      <a href="#/" class="back" aria-label="All groups">‹</a>
      <div class="bar-title">
        <h1>${esc(g?.name ?? entry.name ?? "…")}</h1>
        ${g ? `<small>${g.expense_count} expenses · ${fmt(g.total_spent, g.currency)} total</small>` : ""}
      </div>
    </header>
    <nav class="tabs">${tabs
      .map(([id, label]) => `<a href="#/g/${encodeURIComponent(token)}/${id}" class="${tab === id ? "on" : ""}">${label}</a>`)
      .join("")}</nav>
    <section class="page">
      ${view.error ? `<p class="error">${esc(view.error)}</p>` : ""}
      ${!g ? `<p class="empty">Loading…</p>` : tab === "balances" ? balancesTab(g) : tab === "settings" ? settingsTab(g) : expensesTab(g, entry)}
    </section>
    ${g && tab === "expenses" ? `<button class="fab" data-action="new-expense" aria-label="Add expense">+</button>` : ""}`;
}

function whoAreYou(g) {
  return `<div class="card me-pick"><strong>Who are you?</strong>
    <div class="chips">${g.members
      .filter((m) => !m.archived)
      .map((m) => `<button data-action="set-me" data-id="${m.id}" data-name="${esc(m.name)}">${esc(m.name)}</button>`)
      .join("")}</div></div>`;
}

function expensesTab(g, entry) {
  const meId = entry.meId;
  const items = view.data.expenses?.items ?? [];
  const queued = pending.filter((q) => q.token === view.token && q.op === "add_expense");
  let lastDate = "";
  const rows = items
    .map((e) => {
      const header = e.date !== lastDate ? `<li class="date">${new Date(e.date + "T00:00").toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}</li>` : "";
      lastDate = e.date;
      const base = e.amount_in_group_currency ?? e.amount;
      const mine = e.split.members.find((s) => s.id === meId);
      let note = "";
      if (meId && e.kind === "expense") {
        const lent = (e.paid_by.id === meId ? Number(base) : 0) - Number(mine?.owes ?? 0);
        if (Math.abs(lent) >= 0.005) note = `<span class="${lent > 0 ? "pos" : "neg"}">${lent > 0 ? "you lent" : "you borrowed"} ${fmt(Math.abs(lent), g.currency)}</span>`;
        else note = `<span class="muted">not involved</span>`;
      }
      const who =
        e.kind === "transfer"
          ? `${esc(e.paid_by.name)} → ${esc(e.split.members[0]?.name)}`
          : `${esc(e.paid_by.name)} paid${e.created_by.endsWith("(agent)") ? ` · <span class="agent" title="${esc(e.created_by)}">agent</span>` : ""}`;
      return `${header}<li><button class="row ${e.kind}" data-action="edit-expense" data-id="${e.id}">
        <span class="icon">${e.kind === "transfer" ? "⇄" : (esc(e.category?.[0]) || "•")}</span>
        <span class="main"><span class="title">${esc(e.description)}</span><small>${who}</small></span>
        <span class="amt"><span>${fmt(e.amount, e.currency)}</span><small>${note}</small></span>
      </button></li>`;
    })
    .join("");
  return `
    ${!meId ? whoAreYou(g) : ""}
    <form id="search" class="search"><input type="search" name="q" value="${esc(view.q)}" placeholder="Search expenses" /></form>
    ${queued.map((p) => `<div class="row pending"><span class="main"><span class="title">${esc(p.label)}</span><small>waiting to sync</small></span></div>`).join("")}
    ${rows ? `<ul class="list">${rows}</ul>` : `<p class="empty">${view.q ? "Nothing matches." : "No expenses yet. Tap + to add one."}</p>`}`;
}

function balancesTab(g) {
  const b = view.data.balances;
  const s = view.data.settle;
  if (!b || !s) return `<p class="empty">Loading…</p>`;
  const max = Math.max(...b.members.map((m) => Math.abs(Number(m.balance))), 0.01);
  const meId = groupEntry(view.token)?.meId;
  return `
    <ul class="balances card">${b.members
      .map((m) => {
        const v = Number(m.balance);
        const w = (Math.abs(v) / max) * 50;
        return `<li class="${m.id === meId ? "me" : ""}">
          <span class="name">${esc(m.name)}</span>
          <span class="track"><span class="fill ${v < 0 ? "neg" : "pos"}" style="${v < 0 ? `right:50%;width:${w}%` : `left:50%;width:${w}%`}"></span></span>
          <span class="${v < 0 ? "neg" : v > 0 ? "pos" : "muted"} num">${fmt(m.balance, b.currency)}</span>
        </li>`;
      })
      .join("")}</ul>
    <h2>Settle up</h2>
    ${
      s.transfers.length
        ? `<ul class="list card">${s.transfers
            .map(
              (t, i) => `<li class="settle"><span><strong>${esc(t.from.name)}</strong> pays <strong>${esc(t.to.name)}</strong></span>
                <span class="num">${fmt(t.amount, s.currency)}</span>
                <button data-action="record-transfer" data-from="${t.from.id}" data-to="${t.to.id}" data-amount="${esc(t.amount)}"
                  data-label="${esc(`${t.from.name} paid ${t.to.name} ${fmt(t.amount, s.currency)}`)}">Mark paid</button></li>`,
            )
            .join("")}</ul>`
        : `<p class="empty">Everyone is settled up 🎉</p>`
    }`;
}

function settingsTab(g) {
  const entry = groupEntry(view.token) || {};
  const shareUrl = `${location.origin}/#/g/${view.token}`;
  const keys = view.data.keys?.items ?? [];
  const log = view.data.log?.items ?? [];
  const undoable = new Set(["add_expense", "update_expense", "delete_expense", "add_transfer", "add_member", "update_member", "update_group", "undo"]);
  return `
    <div class="card">
      <h2>Share</h2>
      <p class="muted">Anyone with this link can view and edit the group.</p>
      <div class="copy"><input readonly value="${esc(shareUrl)}" /><button data-action="share" data-text="${esc(shareUrl)}">Share</button></div>
    </div>
    <div class="card">
      <h2>People</h2>
      <ul class="members">${g.members
        .map(
          (m) => `<li class="${m.archived ? "archived" : ""}"><span>${esc(m.name)}${m.id === entry.meId ? ` <span class="tag">you</span>` : ""}${m.archived ? ` <span class="tag">archived</span>` : ""}</span>
          <span><button class="link" data-action="rename-member" data-id="${m.id}" data-name="${esc(m.name)}">Rename</button>
          <button class="link" data-action="archive-member" data-id="${m.id}" data-archived="${m.archived ? 1 : 0}">${m.archived ? "Restore" : "Archive"}</button></span></li>`,
        )
        .join("")}</ul>
      <form id="add-member" class="inline"><input name="name" placeholder="Add a person" required maxlength="60" /><button>Add</button></form>
      <p class="muted small">You are <strong>${esc(entry.meName ?? "not set")}</strong>. <button class="link" data-action="forget-me">Change</button></p>
    </div>
    <div class="card">
      <h2>Agent keys</h2>
      <p class="muted">Give an AI agent its own key. Its changes are labelled in the history, and you can revoke it any time.</p>
      <ul class="members">${keys
        .map(
          (k) => `<li class="${k.revoked_at ? "archived" : ""}"><span>${esc(k.label)} <small class="muted">${k.revoked_at ? "revoked" : k.last_used_at ? "used " + ago(k.last_used_at) : "never used"}</small></span>
          ${k.revoked_at ? "" : `<button class="link danger" data-action="revoke-key" data-id="${k.id}" data-label="${esc(k.label)}">Revoke</button>`}</li>`,
        )
        .join("")}</ul>
      <form id="create-key" class="inline"><input name="label" placeholder="Label, e.g. claude" required maxlength="60" /><button>Create key</button></form>
    </div>
    <div class="card">
      <h2>History</h2>
      <ul class="log">${log
        .map(
          (l) => `<li><span><span class="summary">${esc(l.summary)}</span><small class="muted">${esc(l.actor)} · ${ago(l.at)}</small></span>
          ${undoable.has(l.op) ? `<button class="link" data-action="undo" data-seq="${l.seq}">Undo</button>` : ""}</li>`,
        )
        .join("")}</ul>
    </div>
    <div class="card">
      <h2>Settings</h2>
      <form id="rename-group" class="inline"><input name="name" value="${esc(g.name)}" required maxlength="100" /><button>Rename</button></form>
      <button class="link danger" data-action="forget-group">Remove from this device</button>
    </div>`;
}

function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

// ---------- expense sheet ----------

/** The edit form's arguments when it was opened, to send only what changed (see edited). */
let openedArgs = null;

async function openExpense(id) {
  const g = view.data.group;
  const active = g.members.filter((m) => !m.archived);
  let e = null;
  if (id) {
    try {
      e = await read(view.token, "get_expense", { id });
    } catch (err) {
      return toast(err.message);
    }
  }
  const entry = groupEntry(view.token) || {};
  const mode = e?.split.mode ?? "equal";
  const inSplit = new Map((e?.split.members ?? []).map((s) => [s.id, s]));
  const members = e ? g.members.filter((m) => !m.archived || inSplit.has(m.id) || m.id === e.paid_by.id) : active;
  const isTransfer = e?.kind === "transfer";
  const sheet = $("#sheet");
  sheet.innerHTML = `
    <form method="dialog" id="expense-form" class="sheet">
      <header><button value="cancel" formnovalidate class="link">Cancel</button><strong>${e ? (isTransfer ? "Transfer" : "Edit expense") : "New expense"}</strong><button class="link strong" value="save">Save</button></header>
      ${isTransfer ? "" : `<label>What <input name="description" required maxlength="200" value="${esc(e?.description)}" placeholder="Dinner" /></label>`}
      <div class="two">
        <label>Amount <input name="amount" required inputmode="decimal" value="${esc(e?.amount)}" placeholder="0.00" /></label>
        <label>Currency <input name="currency" required list="currencies" maxlength="3" class="cur" value="${esc(e?.currency ?? g.currency)}" /></label>
      </div>
      <label class="fx" ${e && e.currency !== g.currency ? "" : "hidden"}>Rate <small class="fx-pair"></small> <input name="fx_rate" inputmode="decimal" value="${esc(e?.fx_source === "manual" ? e.fx_rate : "")}" data-cur="${esc(e?.currency ?? "")}" placeholder="auto (ECB)" /></label>
      <div class="two">
        <label>${isTransfer ? "From" : "Paid by"} <select name="paid_by">${members
          .map((m) => `<option value="${m.id}" ${(e ? e.paid_by.id : entry.meId) === m.id ? "selected" : ""}>${esc(m.name)}</option>`)
          .join("")}</select></label>
        <label>Date <input type="date" name="date" value="${esc(e?.date ?? todayISO())}" /></label>
      </div>
      ${
        isTransfer
          ? `<label>To <select name="to">${members
              .map((m) => `<option value="${m.id}" ${e.split.members[0]?.id === m.id ? "selected" : ""}>${esc(m.name)}</option>`)
              .join("")}</select></label>`
          : `<div class="seg" role="radiogroup">${["equal", "shares", "exact"]
              .map((m) => `<label><input type="radio" name="mode" value="${m}" ${mode === m ? "checked" : ""} />${{ equal: "Equally", shares: "By shares", exact: "Exact amounts" }[m]}</label>`)
              .join("")}</div>
            <ul class="split">${members
              .map((m) => {
                const s = inSplit.get(m.id);
                const on = e ? !!s : !m.archived;
                return `<li data-id="${m.id}"><label><input type="checkbox" name="in" value="${m.id}" ${on ? "checked" : ""} /> ${esc(m.name)}</label>
                  <input class="w" name="w_${m.id}" inputmode="decimal" value="${esc(mode === "shares" ? (s?.shares ?? "") : mode === "exact" ? (s?.amount ?? "") : "")}" placeholder="${mode === "shares" ? "1" : "0.00"}" />
                  <span class="preview num"></span></li>`;
              })
              .join("")}</ul>
            <p class="muted small split-note"></p>`
      }
      <label>Notes <input name="notes" maxlength="1000" value="${esc(e?.notes)}" /></label>
      ${e ? `<button type="button" class="danger wide" data-action="delete-expense" data-id="${e.id}">Delete</button>` : ""}
      ${e ? `<p class="muted small">Added by ${esc(e.created_by)} · ${ago(e.created_at)}</p>` : ""}
    </form>`;
  sheet.dataset.id = id ?? "";
  sheet.dataset.kind = e?.kind ?? "expense";
  openedArgs = e ? (expenseArgs($("#expense-form"), true, e.kind).args ?? {}) : null;
  updatePreview();
  sheet.showModal();
}

function updatePreview() {
  const form = $("#expense-form");
  if (!form) return;
  const cur = (form.currency.value || "").toUpperCase();
  const g = view.data.group;
  form.querySelector(".fx").hidden = !cur || cur === g.currency;
  form.querySelector(".fx-pair").textContent = `(${g.currency} per 1 ${cur})`;
  if (!form.mode) return; // a transfer has no split to preview
  const mode = form.mode.value;
  const rows = [...form.querySelectorAll(".split li")];
  const on = rows.filter((r) => r.querySelector("[name=in]").checked);
  rows.forEach((r) => {
    r.querySelector(".w").hidden = mode === "equal" || !r.querySelector("[name=in]").checked;
    r.querySelector(".w").placeholder = mode === "shares" ? "1" : "0.00";
    r.querySelector(".preview").textContent = "";
  });
  const note = form.querySelector(".split-note");
  note.textContent = "";
  const total = knownCurrency(cur) ? toMinor(form.amount.value, cur) : null;
  if (!total || total <= 0) return;
  if (mode === "exact") {
    const parts = on.map((r) => toMinor(r.querySelector(".w").value || "0", cur));
    if (parts.includes(null)) return;
    const left = total - parts.reduce((a, b) => a + b, 0);
    note.textContent = left === 0 ? "Adds up ✓" : `${fromMinor(Math.abs(left), cur)} ${cur} ${left > 0 ? "left to assign" : "too much"}`;
    return;
  }
  const weights = on.map((r) => (mode === "shares" ? Number(r.querySelector(".w").value || 1) : 1));
  let parts;
  try {
    parts = allocate(total, weights);
  } catch {
    return; // e.g. every weight is zero: the server will say so on save
  }
  // The server splits the amount after converting it, so a foreign-currency preview is approximate.
  const approx = cur === g.currency ? "" : "≈ ";
  parts.forEach((p, i) => (on[i].querySelector(".preview").textContent = approx + fmt(fromMinor(p, cur), cur)));
}

/** The expense form's contents as operation arguments, or an error message. */
function expenseArgs(form, isEdit, kind) {
  const g = view.data.group;
  const cur = form.currency.value.toUpperCase();
  const args = {
    amount: form.amount.value.trim().replace(",", "."),
    currency: cur,
    paid_by: form.paid_by.value,
    date: form.date.value,
    notes: form.notes.value.trim() || (isEdit ? null : undefined),
  };
  if (form.description) args.description = form.description.value.trim();
  if (cur !== g.currency) {
    // On an edit, an empty rate field means "use the ECB rate" (null), dropping a manual rate.
    const rate = form.fx_rate.value.trim().replace(",", ".");
    // Checked here: NaN would be sent as null, which on an edit means "use the ECB rate".
    if (rate && !(Number(rate) > 0 && Number.isFinite(Number(rate)))) {
      return { error: "The rate must be a positive number" };
    }
    args.fx_rate = rate ? Number(rate) : isEdit ? null : undefined;
  }
  if (form.mode) {
    const mode = form.mode.value;
    const ids = [...form.querySelectorAll("[name=in]:checked")].map((c) => c.value);
    if (!ids.length) return { error: "Pick at least one person to split with" };
    const val = (mid) => form[`w_${mid}`].value.trim().replace(",", ".");
    args.split =
      mode === "equal"
        ? { mode, members: ids }
        : mode === "shares"
          ? { mode, shares: Object.fromEntries(ids.map((m) => [m, Number(val(m) || 1)])) }
          : { mode, amounts: Object.fromEntries(ids.map((m) => [m, val(m) || "0"])) };
  } else if (kind === "transfer") {
    args.to = form.to.value;
  }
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
function edited(args, opened) {
  const differs = (k) => JSON.stringify(args[k]) !== JSON.stringify(opened[k]);
  const money = ["amount", "currency", "fx_rate", ...(args.split?.mode === "exact" ? ["split"] : [])];
  const moneyChanged = money.some(differs);
  return Object.fromEntries(
    // A null rate (use ECB) is sent only when the user cleared a manual rate.
    Object.entries(args).filter(([k]) => differs(k) || (moneyChanged && money.includes(k) && args[k] != null)),
  );
}

async function saveExpense(button) {
  const form = $("#expense-form");
  const sheet = $("#sheet");
  const id = sheet.dataset.id;
  const { args, error } = expenseArgs(form, !!id, sheet.dataset.kind);
  if (error) return toast(error);
  // Every write gets its own idempotency key, so a second click would record it twice.
  // Save stays disabled until this one is sent, queued for retry, or rejected.
  button.disabled = true;
  try {
    if (id) {
      const changes = edited(args, openedArgs);
      const label = openedArgs.description ?? "Transfer";
      if (Object.keys(changes).length) await write(view.token, "update_expense", { id, ...changes }, label);
    } else await write(view.token, "add_expense", args, args.description);
    sheet.close();
    refresh();
  } catch (e) {
    toast(e.message);
  } finally {
    button.disabled = false;
  }
}

// ---------- events ----------

document.addEventListener("input", (ev) => {
  const form = ev.target.closest("#expense-form");
  if (!form) return;
  // A rate belongs to one currency pair: 0.9 for USD would make JPY 1,000 worth EUR 900.
  // Once the currency is a different valid code, the old rate is cleared (empty = ECB).
  const rate = form.fx_rate;
  const cur = form.currency.value.toUpperCase();
  if (ev.target === rate) rate.dataset.cur = cur;
  else if (ev.target === form.currency && rate.value && knownCurrency(cur) && cur !== rate.dataset.cur) {
    rate.value = "";
  }
  updatePreview();
});
document.addEventListener("change", (ev) => {
  if (ev.target.closest("#expense-form")) updatePreview();
});

// Save keeps the dialog open until the write succeeds; Cancel/Done close it natively.
$("#sheet").addEventListener("submit", (ev) => {
  if (ev.submitter?.value === "save") {
    ev.preventDefault();
    saveExpense(ev.submitter);
  }
});

document.addEventListener("submit", async (ev) => {
  const form = ev.target;
  if (form.method === "dialog") return;
  ev.preventDefault();
  const f = Object.fromEntries(new FormData(form));
  // As with Save: no second group, key or member from a double-click.
  const button = ev.submitter ?? form.querySelector("button");
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try {
    if (form.id === "create") {
      const res = await fetch("/api/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: f.name.trim(),
          currency: f.currency.trim().toUpperCase(),
          members: f.members.split(/[,\n]/).map((s) => s.trim()).filter(Boolean),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      saveGroup(data.token, { name: f.name.trim() });
      location.hash = `#/g/${data.token}`;
    } else if (form.id === "join") {
      const m = f.link.match(/(?:#\/g\/)?((?:qck_)?[a-z2-9]{12}\.[a-z2-9]{26})/);
      if (!m) throw new Error("That doesn't look like a group link");
      location.hash = `#/g/${m[1]}`;
    } else if (form.id === "search") {
      view.q = f.q.trim();
      refresh();
    } else if (form.id === "add-member") {
      await write(view.token, "add_member", { name: f.name.trim() }, `Add ${f.name}`);
      refresh();
    } else if (form.id === "rename-group") {
      await write(view.token, "update_group", { name: f.name.trim() }, "Rename group");
      refresh();
    } else if (form.id === "create-key") {
      const k = await rpc(view.token, "create_key", { label: f.label.trim() });
      showKey(k);
      refresh();
    }
  } catch (e) {
    toast(e.message);
  } finally {
    if (button) button.disabled = false;
  }
});

function showKey(k) {
  const cmd = `claude mcp add --transport http quadricount ${k.mcp_url} --header "Authorization: Bearer ${k.key}"`;
  const sheet = $("#sheet");
  sheet.innerHTML = `<form method="dialog" class="sheet">
    <header><span></span><strong>Key for “${esc(k.label)}”</strong><button class="link strong">Done</button></header>
    <p>Copy it now. It won't be shown again.</p>
    <div class="copy"><input readonly value="${esc(k.key)}" /><button type="button" data-action="copy" data-text="${esc(k.key)}">Copy</button></div>
    <h3>Claude Code</h3>
    <div class="copy"><textarea readonly rows="3">${esc(cmd)}</textarea><button type="button" data-action="copy" data-text="${esc(cmd)}">Copy</button></div>
    <h3>Other MCP clients</h3>
    <p class="muted small">Server URL <code>${esc(k.mcp_url)}</code> with header <code>Authorization: Bearer &lt;key&gt;</code>.</p>
    <h3>REST</h3>
    <p class="muted small"><code>GET ${esc(location.origin)}/api</code> describes every operation.</p>
  </form>`;
  sheet.dataset.id = "";
  sheet.showModal();
}

document.addEventListener("click", async (ev) => {
  const btn = ev.target.closest("[data-action]");
  if (!btn) return;
  const { action } = btn.dataset;
  const token = view.token;
  try {
    switch (action) {
      case "new-expense":
        return openExpense();
      case "edit-expense":
        return openExpense(btn.dataset.id);
      case "delete-expense":
        if (!confirm("Delete this expense?")) return;
        $("#sheet").close();
        await write(token, "delete_expense", { id: btn.dataset.id }, "Delete expense");
        toast("Deleted. You can undo it from the Group tab.");
        return refresh();
      case "set-me":
        saveGroup(token, { meId: btn.dataset.id, meName: btn.dataset.name });
        return refresh();
      case "forget-me":
        saveGroup(token, { meId: null, meName: null });
        location.hash = `#/g/${token}`;
        return;
      case "record-transfer": {
        const { from, to, amount, label } = btn.dataset;
        if (!confirm(`Record that ${label}?`)) return;
        await write(token, "add_transfer", { from, to, amount }, label);
        return refresh();
      }
      case "rename-member": {
        const name = prompt("New name", btn.dataset.name);
        if (!name?.trim()) return;
        await write(token, "update_member", { member: btn.dataset.id, name: name.trim() }, "Rename");
        if (groupEntry(token)?.meId === btn.dataset.id) saveGroup(token, { meName: name.trim() });
        return refresh();
      }
      case "archive-member":
        await write(token, "update_member", { member: btn.dataset.id, archived: btn.dataset.archived !== "1" }, "Archive");
        return refresh();
      case "revoke-key":
        if (!confirm(`Revoke "${btn.dataset.label}"? Agents using it will stop working.`)) return;
        await rpc(token, "revoke_key", { id: btn.dataset.id });
        return refresh();
      case "undo": {
        const r = await write(token, "undo", { seq: Number(btn.dataset.seq) }, "Undo");
        if (r) toast(r.warning ?? "Undone");
        return refresh();
      }
      case "share":
        if (navigator.share) return navigator.share({ title: view.data.group?.name, url: btn.dataset.text }).catch(() => {});
      // falls through to copy
      case "copy":
        await navigator.clipboard.writeText(btn.dataset.text);
        return toast("Copied");
      case "forget-group":
        if (!confirm("Remove this group from this device? Anyone with the link can still open it.")) return;
        forgetGroup(token);
        location.hash = "#/";
        return;
    }
  } catch (e) {
    toast(e.message);
  }
});

function logo() {
  return `<img src="/icon.svg" alt="" width="28" height="28" />`;
}

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");
route();
syncOutbox();
flush();
