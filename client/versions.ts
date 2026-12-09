// The newest version of each group this tab has heard of. A group's version is the seq of
// its latest change-log entry: the server sends it with every response (X-Group-Version)
// and over the WebSocket, on connecting and after each change.
//
// Everything the app shows is versioned against it: data is current if its version is the
// newest known, and it includes a write if its version is at least the one the write got.
import { useSyncExternalStore } from "react";

const known = new Map<string, number>();
const listeners = new Set<(group: string, version: number) => void>();

export const knownVersion = (group: string) => known.get(group) ?? 0;

/** Note a version heard from the server. Listeners hear only about newer ones. */
export function sawVersion(group: string, version: number) {
  if (!(version > knownVersion(group))) return;
  known.set(group, version);
  listeners.forEach((l) => l(group, version));
}

export function onNewVersion(l: (group: string, version: number) => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export const useKnownVersion = (group: string) =>
  useSyncExternalStore(
    (l) => onNewVersion(l),
    () => knownVersion(group),
  );
