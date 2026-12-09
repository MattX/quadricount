import { useSyncExternalStore } from "react";

let message: string | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function set(next: string | null) {
  message = next;
  listeners.forEach((l) => l());
}

export function toast(msg: string) {
  set(msg);
  clearTimeout(timer);
  timer = setTimeout(() => set(null), 3500);
}

const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));

export function Toast() {
  const msg = useSyncExternalStore(subscribe, () => message);
  return (
    <div id="toast" role="status" hidden={!msg}>
      {msg}
    </div>
  );
}
