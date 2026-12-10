import { useState, type FormEvent } from "react";
import { ExpenseSheet } from "./ExpenseSheet.tsx";
import { saveGroup, useGroupEntry } from "./groups.ts";
import { useQueued } from "./outbox.ts";
import type { Expense, Group, Snapshot } from "../src/api-types.ts";
import { fmt } from "./util.ts";

interface Props {
  token: string;
  snap: Snapshot;
  q: string;
  setQ: (q: string) => void;
}

/** Whether an expense matches a search, as list_expenses would: description, category or notes. */
const matches = (e: Expense, q: string) =>
  [e.description, e.category, e.notes].some((t) => t?.toLowerCase().includes(q.toLowerCase()));

export function ExpensesTab({ token, snap, q, setQ }: Props) {
  const g = snap.group;
  const meId = useGroupEntry(token)?.meId;
  // New expenses still waiting to be sent: the snapshot can't include them yet.
  const queued = useQueued(token, "add_expense");
  // null: closed; "new": a new expense; otherwise the expense being edited.
  const [sheet, setSheet] = useState<Expense | "new" | null>(null);

  const search = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    setQ(String(new FormData(ev.currentTarget).get("q")).trim());
  };

  const items = q ? snap.expenses.filter((e) => matches(e, q)) : snap.expenses;
  return (
    <>
      {!meId && <WhoAreYou token={token} g={g} />}
      <form className="search" onSubmit={search}>
        <input type="search" name="q" defaultValue={q} placeholder="Search expenses" />
      </form>
      {queued.map((p) => (
        <div key={p.seq} className="row pending">
          <span className="main">
            <span className="title">{p.label}</span>
            <small>waiting to sync</small>
          </span>
        </div>
      ))}
      {items.length ? (
        <ul className="list">
          {items.map((e, i) => (
            <Row key={e.id} e={e} g={g} meId={meId} newDate={i === 0 || items[i - 1].date !== e.date} onOpen={setSheet} />
          ))}
        </ul>
      ) : (
        <p className="empty">{q ? "Nothing matches." : "No expenses yet. Tap + to add one."}</p>
      )}
      <button className="fab" aria-label="Add expense" onClick={() => setSheet("new")}>
        +
      </button>
      {sheet && (
        <ExpenseSheet
          key={sheet === "new" ? "new" : sheet.id}
          token={token}
          g={g}
          expense={sheet === "new" ? undefined : sheet}
          onClose={() => setSheet(null)}
        />
      )}
    </>
  );
}

function WhoAreYou({ token, g }: { token: string; g: Group }) {
  return (
    <div className="card me-pick">
      <strong>Who are you?</strong>
      <div className="chips">
        {g.members
          .filter((m) => !m.archived)
          .map((m) => (
            <button key={m.id} onClick={() => saveGroup(token, { meId: m.id, meName: m.name })}>
              {m.name}
            </button>
          ))}
      </div>
    </div>
  );
}

interface RowProps {
  e: Expense;
  g: Group;
  meId: string | null | undefined;
  newDate: boolean;
  onOpen: (e: Expense) => void;
}

function Row({ e, g, meId, newDate, onOpen }: RowProps) {
  const base = e.amount_in_group_currency ?? e.amount;
  let note = null;
  if (meId && e.kind === "expense") {
    const mine = e.split.members.find((s) => s.id === meId);
    const lent = (e.paid_by.id === meId ? Number(base) : 0) - Number(mine?.owes ?? 0);
    note =
      Math.abs(lent) >= 0.005 ? (
        <span className={lent > 0 ? "pos" : "neg"}>
          {lent > 0 ? "you lent" : "you borrowed"} {fmt(Math.abs(lent), g.currency)}
        </span>
      ) : (
        <span className="muted">not involved</span>
      );
  }
  const date = new Date(e.date + "T00:00").toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  return (
    <>
      {newDate && <li className="date">{date}</li>}
      <li>
        <button className={`row ${e.kind}`} onClick={() => onOpen(e)}>
          <span className="icon">{e.kind === "transfer" ? "⇄" : e.category?.[0] || "•"}</span>
          <span className="main">
            <span className="title">{e.description}</span>
            <small>
              {e.kind === "transfer" ? (
                `${e.paid_by.name} → ${e.split.members[0]?.name}`
              ) : (
                <>
                  {e.paid_by.name} paid
                  {e.created_by.endsWith("(agent)") && (
                    <>
                      {" · "}
                      <span className="agent" title={e.created_by}>
                        agent
                      </span>
                    </>
                  )}
                </>
              )}
            </small>
          </span>
          <span className="amt">
            <span>{fmt(e.amount, e.currency)}</span>
            <small>{note}</small>
          </span>
        </button>
      </li>
    </>
  );
}
