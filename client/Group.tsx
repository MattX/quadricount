import { useEffect, useState } from "react";
import { readError } from "./api.ts";
import { BalancesTab } from "./BalancesTab.tsx";
import { ExpensesTab } from "./ExpensesTab.tsx";
import { saveGroup, useGroupEntry } from "./groups.ts";
import { useLiveUpdates } from "./live.ts";
import { SettingsTab } from "./SettingsTab.tsx";
import { useOpenGroup, useSnapshot } from "./store.ts";
import { fmt } from "./util.ts";

export type Tab = "expenses" | "balances" | "settings";

const TABS: [Tab, string][] = [
  ["expenses", "Expenses"],
  ["balances", "Balances"],
  ["settings", "Group"],
];

export function Group({ token, tab }: { token: string; tab: Tab }) {
  useOpenGroup(token);
  useLiveUpdates(token);
  const entry = useGroupEntry(token);
  const meId = entry?.meId;
  const { data: snap, error, behind } = useSnapshot(token);
  const g = snap?.group;
  // Search stays put while switching tabs within this group.
  const [q, setQ] = useState("");

  // Remember the group on this device, with my balance for the home screen.
  useEffect(() => {
    if (!g) return;
    const me = g.members.find((m) => m.id === meId);
    saveGroup(token, { name: g.name, currency: g.currency, ...(me && { myBalance: me.balance }) });
  }, [g, meId, token]);

  return (
    <>
      <header className="bar">
        <a href="#/" className="back" aria-label="All groups">
          ‹
        </a>
        <div className="bar-title">
          <h1>{g?.name ?? entry?.name ?? "…"}</h1>
          {g && (
            <small>
              {g.expense_count} expenses · {fmt(g.total_spent, g.currency)} total
            </small>
          )}
        </div>
      </header>
      <nav className="tabs">
        {TABS.map(([id, label]) => (
          <a key={id} href={`#/g/${encodeURIComponent(token)}/${id}`} className={tab === id ? "on" : ""}>
            {label}
          </a>
        ))}
      </nav>
      <section className="page">
        {!!error && <p className="error">{readError(error)}</p>}
        {!snap ? (
          !error && <p className="empty">Loading…</p>
        ) : tab === "balances" ? (
          <BalancesTab token={token} snap={snap} behind={behind} meId={meId} />
        ) : tab === "settings" ? (
          <SettingsTab token={token} g={snap.group} />
        ) : (
          <ExpensesTab token={token} snap={snap} q={q} setQ={setQ} />
        )}
      </section>
    </>
  );
}

/** A tab's own load error, unless the group itself failed to load (already shown). */
export function TabError({ error, token }: { error: unknown; token: string }) {
  const { error: groupError } = useSnapshot(token);
  if (!error || groupError) return null;
  return <p className="error">{readError(error)}</p>;
}
