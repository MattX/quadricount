// ---------- outbox: every write, in the order it was made ----------
//
// Every write goes through one outbox shared by all tabs. Writes to a group are sent in the
// order they were made, so a change can never overtake an earlier one to the same group that
// is still waiting. Groups don't wait on each other. Each write is its own IndexedDB record
// under an auto-increment key, indexed by group: adding and acknowledging are single atomic
// operations (no read-modify-write of a shared list), and key order is the order made.
//
// This is plain code, not React state: components subscribe with usePending(). A write that
// goes through comes back with the group's snapshot that includes it, which is shown before
// the write leaves the queue, so it is always visible as one or the other (see store.ts).
import { useSyncExternalStore } from "react";
import type { OpResult, Snapshot } from "../src/api-types.ts";
import type { OpInput, OpName } from "../src/ops.ts";
import { ApiError, groupOf, retryable } from "./api.ts";
import { applySnapshot, call } from "./store.ts";
import { toast } from "./toast.tsx";
import { uuid } from "./util.ts";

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

// ---------- what is queued, kept current across tabs ----------

let queued: OutboxItem[] = [];
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));

export async function syncOutbox() {
  queued = await outbox.all();
  listeners.forEach((l) => l());
}

// Other tabs hear about queue changes, and get the snapshot a write came back with before
// they hear it left the queue (one channel, so in that order).
type Message = { group: string; version: number; snapshot: Snapshot } | null;
const channel = new BroadcastChannel("qc-outbox");
channel.onmessage = (e: MessageEvent<Message>) => {
  if (e.data) applySnapshot(e.data.group, e.data.snapshot, e.data.version, false);
  else syncOutbox();
};
const outboxChanged = () => (channel.postMessage(null), syncOutbox());

/** Every write waiting to be sent, all groups. */
export const usePending = () => useSyncExternalStore(subscribe, () => queued);

/** The writes to the token's group still waiting to be sent; `op` narrows them to one operation. */
export function useQueued(token: string, op?: OpName): OutboxItem[] {
  const group = groupOf(token);
  return usePending().filter((p) => p.group === group && (!op || p.op === op));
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
function drain(group: string, own: number | null, wait: boolean): Promise<DrainResult> {
  return navigator.locks.request(`qc-outbox:${group}`, { ifAvailable: !wait }, (lock) =>
    lock ? replay(group, own) : { done: new Map() },
  );
}

async function replay(group: string, own: number | null): Promise<DrainResult> {
  const done: Done = new Map();
  for (let item; (item = await outbox.first(group)); ) {
    try {
      // call() shows the snapshot that comes back before the write leaves the queue.
      const r = await call(item.token, item.op, item.args, { idem: item.idem, snapshot: true });
      done.set(item.seq, { result: r.data });
      if (r.snapshot) channel.postMessage({ group, version: r.version, snapshot: r.snapshot });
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
