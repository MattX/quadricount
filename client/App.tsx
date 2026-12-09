import { Group, type Tab } from "./Group.tsx";
import { Home } from "./Home.tsx";
import { useHash, useOnline } from "./hooks.ts";
import { usePending } from "./outbox.ts";
import { Toast } from "./toast.tsx";

const TABS: readonly string[] = ["expenses", "balances", "settings"];

function parseRoute(hash: string): { token: string; tab: Tab } | null {
  const m = hash.match(/^#\/g\/([^/]+)(?:\/(\w+))?/);
  if (!m) return null;
  try {
    const tab = (TABS.includes(m[2]) ? m[2] : "expenses") as Tab;
    return { token: decodeURIComponent(m[1]), tab };
  } catch {
    return null;
  }
}

export function App() {
  const route = parseRoute(useHash());
  return (
    <>
      <Banner />
      <main id="app">
        {/* Keyed by token: opening another group starts from a clean slate. */}
        {route ? <Group key={route.token} token={route.token} tab={route.tab} /> : <Home />}
      </main>
      <Toast />
    </>
  );
}

function Banner() {
  const n = usePending().length;
  const online = useOnline();
  if (!n && online) return null;
  return (
    <div id="banner" role="status">
      {n ? `${n} change${n > 1 ? "s" : ""} waiting to sync` : "Offline: showing saved data"}
    </div>
  );
}
