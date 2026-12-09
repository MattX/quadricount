import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "./toast.tsx";
import { errorMessage } from "./util.ts";

/**
 * Run an async action at most once at a time. Every write gets its own idempotency key, so
 * a double-click would record it twice: `busy` stays true (disable the button with it) until
 * the action is sent, queued for retry, or rejected. Errors are shown as a toast.
 */
export function useAction() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (fn: () => Promise<unknown> | unknown) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);
  return [busy, run] as const;
}

const onHash = (l: () => void) => (addEventListener("hashchange", l), () => removeEventListener("hashchange", l));
export const useHash = () => useSyncExternalStore(onHash, () => location.hash);

const onNet = (l: () => void) => {
  addEventListener("online", l);
  addEventListener("offline", l);
  return () => {
    removeEventListener("online", l);
    removeEventListener("offline", l);
  };
};
export const useOnline = () => useSyncExternalStore(onNet, () => navigator.onLine);
