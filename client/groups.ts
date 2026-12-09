// The groups this device knows about, in localStorage, kept current across tabs.
import { useSyncExternalStore } from "react";
import { store } from "./util.ts";

export interface GroupEntry {
  token: string;
  name?: string;
  currency?: string;
  myBalance?: string;
  meId?: string | null;
  meName?: string | null;
}

const KEY = "qc.groups";
let list: GroupEntry[] = store.get(KEY, []);
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

addEventListener("storage", (e) => {
  if (e.key === KEY) {
    list = store.get(KEY, []);
    emit();
  }
});

function commit(next: GroupEntry[]) {
  list = next;
  store.set(KEY, next);
  emit();
}

export const groupEntry = (token: string) => list.find((g) => g.token === token);

/** Add or update a group; a no-op when nothing changes, so it is safe to call on every load. */
export function saveGroup(token: string, patch: Omit<GroupEntry, "token">) {
  const i = list.findIndex((g) => g.token === token);
  if (i < 0) return commit([{ token, ...patch }, ...list]);
  const cur = list[i];
  if (Object.entries(patch).every(([k, v]) => cur[k as keyof GroupEntry] === v)) return;
  commit(list.with(i, { ...cur, ...patch }));
}

export function forgetGroup(token: string) {
  commit(list.filter((g) => g.token !== token));
}

export const useGroups = () => useSyncExternalStore(subscribe, () => list);
export const useGroupEntry = (token: string) => useGroups().find((g) => g.token === token);
