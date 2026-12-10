// What the app shows of each group: one snapshot of the whole group (get_snapshot), at one
// version, saved on this device for offline use.
//
// A group's version is the seq of its latest change-log entry. Every response carries it
// (X-Group-Version) and the live connection announces it (live.ts). Hearing a version newer
// than the snapshot fetches a new one. A write asks for the snapshot that includes it in its
// own response (outbox.ts), so the app never shows a write as neither waiting nor done.
import { useEffect, useState, useSyncExternalStore } from "react";
import type { OpResult, Snapshot } from "../src/api-types.ts";
import type { OpInput, OpName } from "../src/ops.ts";
import { ApiError, groupOf, send, type Reply, type SendOptions } from "./api.ts";
import { store } from "./util.ts";

interface GroupState {
  snap?: { data: Snapshot; version: number };
  /** The newest version heard of. */
  known: number;
  /** Why the snapshot couldn't be refreshed, if that's worth showing. */
  error?: unknown;
}

const groups = new Map<string, GroupState>();
/** The token to fetch each open group's snapshot with. */
const tokens = new Map<string, string>();
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));
const saveKey = (group: string) => `qc.snap.${group}`;

function get(group: string): GroupState {
  let s = groups.get(group);
  if (!s) {
    const snap = store.get<GroupState["snap"]>(saveKey(group), undefined);
    s = { snap, known: snap?.version ?? 0 };
    groups.set(group, s);
  }
  return s;
}

function update(group: string, patch: Partial<GroupState>) {
  groups.set(group, { ...get(group), ...patch });
  listeners.forEach((l) => l());
}

/** Show a snapshot, unless one at least as new is already shown. */
export function applySnapshot(group: string, data: Snapshot, version: number, save = true) {
  const s = get(group);
  if (s.snap && s.snap.version > version) return;
  update(group, { snap: { data, version }, known: Math.max(s.known, version), error: undefined });
  if (save) {
    try {
      store.set(saveKey(group), { data, version });
    } catch {
      // storage full: it just won't be there offline
    }
  }
}

/** Note a version heard from the server: if the snapshot is older, fetch a new one. */
export function sawVersion(group: string, version: number) {
  if (!Number.isFinite(version)) return;
  const s = get(group);
  if (version > s.known) update(group, { known: version });
  if (version > (s.snap?.version ?? -1)) refresh(group);
}

/** Run an operation, noting the version (and snapshot) it comes back with, refused or not. */
export async function call<N extends OpName>(
  token: string,
  op: N,
  args: OpInput<N>,
  opts?: SendOptions,
): Promise<Reply<OpResult<N>>> {
  const group = groupOf(token);
  try {
    const r = await send(token, op, args, opts);
    if (r.snapshot) applySnapshot(group, r.snapshot, r.version);
    sawVersion(group, r.version);
    return r;
  } catch (e) {
    // A refusal carries a version too: a write refused because the group moved on (409) shows it.
    if (e instanceof ApiError) sawVersion(group, e.version);
    throw e;
  }
}

export const rpc = async <N extends OpName>(token: string, op: N, args: OpInput<N>) =>
  (await call(token, op, args)).data;

const refreshing = new Set<string>();

/**
 * Fetch the group's snapshot, again if a newer version was heard while it was on its way.
 * One at a time per group: a version heard meanwhile is picked up when it returns.
 */
async function refresh(group: string) {
  const token = tokens.get(group);
  if (!token || refreshing.has(group)) return;
  refreshing.add(group);
  try {
    for (let i = 0; i < 3; i++) {
      const r = await send(token, "get_snapshot", {});
      applySnapshot(group, r.data, r.version);
      // Sent before a change heard of since, it may answer with the state from before it.
      if (r.version >= get(group).known) break;
    }
  } catch (e) {
    // Offline with a saved copy: keep showing it (the banner says so).
    const offline = !(e instanceof ApiError);
    if (!offline || !get(group).snap) {
      update(group, { error: offline ? new Error("You're offline and this group hasn't been loaded before") : e });
    }
  } finally {
    refreshing.delete(group);
  }
}

/** While a group is open, fetch its snapshot now and whenever it falls behind. */
export function useOpenGroup(token: string) {
  useEffect(() => {
    const group = groupOf(token);
    tokens.set(group, token);
    refresh(group);
    return () => void tokens.delete(group);
  }, [token]);
}

/** A group's snapshot: the saved one until the first fetch, then the newest fetched. */
export function useSnapshot(token: string) {
  const group = groupOf(token);
  const s = useSyncExternalStore(subscribe, () => get(group));
  return {
    data: s.snap?.data,
    error: s.error,
    /** A newer version is known: the data is out of date and being refetched. */
    behind: s.snap !== undefined && s.snap.version < s.known,
  };
}

/**
 * Another read (the log, the keys), fetched again whenever the group's version moves.
 * Only refusals are errors here: offline, the banner already says so.
 */
export function useGroupRead<N extends OpName>(token: string, op: N, args: OpInput<N>) {
  const known = useSyncExternalStore(subscribe, () => get(groupOf(token)).known);
  const [state, setState] = useState<{ data?: OpResult<N>; error?: unknown }>({});
  const key = JSON.stringify(args);
  useEffect(() => {
    let current = true; // a request overtaken by a newer version is ignored
    call(token, op, args).then(
      (r) => current && setState({ data: r.data }),
      (error) => current && error instanceof ApiError && setState((s) => ({ ...s, error })),
    );
    return () => {
      current = false;
    };
  }, [token, op, key, known]); // `key` stands for `args`
  return state;
}
