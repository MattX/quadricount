// The newest version of each group this tab has heard of. A group's version is the seq of
// its latest change-log entry: the server sends it with every response (X-Group-Version)
// and over the WebSocket, on connecting and after each change.
//
// Everything the app shows is versioned against it: data is current if its version is the
// newest known, and it includes a write if its version is at least the one the write got.
// Any view behind the newest version refetches whenever a version is heard (queries.ts).
import { useSyncExternalStore } from "react";

const known = new Map<string, number>();
const listeners = new Set<(group: string, version: number) => void>();

export const knownVersion = (group: string) => known.get(group) ?? 0;

/**
 * Note a version heard from the server. It can only raise the newest known version, but
 * listeners hear about every one, even a version already known: it is a chance for views
 * still behind it (say, after a refetch that failed) to catch up.
 */
export function sawVersion(group: string, version: number) {
  if (!Number.isFinite(version)) return;
  if (version > knownVersion(group)) known.set(group, version);
  const newest = knownVersion(group);
  listeners.forEach((l) => l(group, newest));
}

export function onVersion(l: (group: string, version: number) => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export const useKnownVersion = (group: string) =>
  useSyncExternalStore(
    (l) => onVersion(l),
    () => knownVersion(group),
  );
