// ---------- outbox: every write, in the order it was made ----------
//
// Every write goes through one outbox shared by all tabs. Writes to a group are sent in the
// order they were made, so a change can never overtake an earlier one to the same group that
// is still waiting. Groups don't wait on each other. Each write is its own IndexedDB record
// under an auto-increment key, indexed by group: adding and acknowledging are single atomic
// operations (no read-modify-write of a shared list), and key order is the order made.
//
// This is plain code, not React state: components subscribe with usePending() (what is
// queued) and useUnseen() (what a view's data doesn't include yet). A write that goes through
// is given a group version, which refreshes the group's views (see versions.ts).
import { useSyncExternalStore } from "react";
import type { OpResult } from "../src/api-types.ts";
import type { OpInput, OpName } from "../src/ops.ts";
import { ApiError, groupOf, retryable, send } from "./api.ts";
import { toast } from "./toast.tsx";
import { uuid } from "./util.ts";
import { sawVersion } from "./versions.ts";

export interface OutboxItem {
  seq: number;
  group: string;
  token: string;
  op: OpName;
  args: OpInput<OpName>;
  label: string;
  idem: string;
  at: number;
}

type Done = Map<number, { result: unknown } | { error: unknown }>;
interface DrainResult {
  done: Done;
  stalled?: unknown;
}

const outboxDB = new Promise<IDBDatabase>((resolve, reject) => {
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

async function outboxTx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await outboxDB;
  return new Promise((resolve, reject) => {
    const tx = db.transaction("outbox", mode);
    const req = fn(tx.objectStore("outbox"));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

const outbox = {
  add: (item: Omit<OutboxItem, "seq">) => outboxTx("readwrite", (s) => s.add(item)) as Promise<number>,
  /** The group's oldest waiting write (index entries with equal keys come in seq order). */
  first: (group: string) =>
    outboxTx("readonly", (s) => s.index("group").getAll(group, 1)).then((r) => r[0] as OutboxItem | undefined),
  all: () => outboxTx("readonly", (s) => s.getAll()) as Promise<OutboxItem[]>,
  remove: (seq: number) => outboxTx("readwrite", (s) => s.delete(seq)),
};

// ---------- what views don't show yet; kept current across tabs ----------
//
// A view's data doesn't include a write while it is queued, nor after it goes through until
// the data reaches the version the server gave it. Dropping a write from this list as soon as
// the server acknowledged it would leave a moment where neither the list nor the data shows
// it, and an action built on that data (Mark paid) could repeat it.

/** A write that went through, with the group version that includes it. */
interface Sent extends OutboxItem {
  version: number;
}

let state: { queued: OutboxItem[]; sent: Sent[] } = { queued: [], sent: [] };
const listeners = new Set<() => void>();
const set = (next: Partial<typeof state>) => {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
};

export async function syncOutbox() {
  set({ queued: await outbox.all() });
}

function noteSent(item: Sent) {
  // Views catch up within moments; the cap only bounds memory.
  set({ sent: [...state.sent.filter((s) => s.seq !== item.seq), item].slice(-100) });
}

// Other tabs hear about sent writes (with their version) and queue changes.
const channel = new BroadcastChannel("qc-outbox");
channel.onmessage = (e: MessageEvent<Sent | null>) => {
  if (e.data) {
    noteSent(e.data);
    sawVersion(e.data.group, e.data.version);
  }
  syncOutbox();
};
const outboxChanged = () => (channel.postMessage(null), syncOutbox());

const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));

/** Every write waiting to be sent, all groups. */
export const usePending = () => useSyncExternalStore(subscribe, () => state.queued);

/**
 * The writes to the token's group that data at `version` doesn't include: still queued, or
 * sent and given a later version. `op` narrows them to one operation.
 */
export function useUnseen(token: string, version: number | undefined, op?: OpName): OutboxItem[] {
  const { queued, sent } = useSyncExternalStore(subscribe, () => state);
  const group = groupOf(token);
  const stillQueued = new Set(queued.map((q) => q.seq));
  const unseen = sent.filter((s) => !stillQueued.has(s.seq) && !(version !== undefined && version >= s.version));
  return [...unseen, ...queued].filter((p) => p.group === group && (!op || p.op === op));
}

// ---------- sending ----------

/**
 * Write: added to the outbox, then sent along with anything queued before it for the same
 * group. Returns the result if it went through now, null if it is waiting (offline, server
 * down) or another tab sent it; throws if the server rejected it.
 */
export async function write<N extends OpName>(
  token: string,
  op: N,
  args: OpInput<N>,
  label: string,
): Promise<OpResult<N> | null> {
  const group = groupOf(token);
  const seq = await outbox.add({ group, token, op, args, label, idem: uuid(), at: Date.now() });
  outboxChanged();
  const { done, stalled } = await drain(group, seq, true);
  const own = done.get(seq);
  if (own && "error" in own) throw own.error;
  if (own) return own.result as OpResult<N>;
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
const drainChains = new Map<string, Promise<DrainResult>>(); // stand-in for Web Locks where missing
function drain(group: string, own: number | null, wait: boolean): Promise<DrainResult> {
  const run = () => replay(group, own);
  if (navigator.locks) {
    return navigator.locks.request(`qc-outbox:${group}`, { ifAvailable: !wait }, (lock) =>
      lock ? run() : { done: new Map() },
    );
  }
  const next = (drainChains.get(group) ?? Promise.resolve()).then(run, run);
  drainChains.set(group, next);
  return next;
}

async function replay(group: string, own: number | null): Promise<DrainResult> {
  const done: Done = new Map();
  for (let item; (item = await outbox.first(group)); ) {
    try {
      const r = await send(item.token, item.op, item.args, item.idem);
      done.set(item.seq, { result: r.data });
      // Noted before it leaves the queue, so views never lose sight of it.
      if (Number.isFinite(r.version)) {
        const sent = { ...item, version: r.version };
        noteSent(sent);
        channel.postMessage(sent);
      }
    } catch (e) {
      if (retryable(e)) return { done, stalled: e }; // kept, with its idempotency key
      done.set(item.seq, { error: e });
      if (item.seq !== own) toast(`Couldn't sync "${item.label}": ${e instanceof Error ? e.message : e}`);
    }
    await outbox.remove(item.seq);
    outboxChanged();
  }
  return { done };
}

/** Retry every group with waiting writes, each independently. */
export async function flush() {
  const groups = new Set((await outbox.all()).map((q) => q.group));
  await Promise.all([...groups].map((g) => drain(g, null, false)));
}

addEventListener("online", flush);
setInterval(flush, 30_000);
