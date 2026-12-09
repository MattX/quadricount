import { keepPreviousData } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import { read } from "./api.ts";
import { ExpenseSheet } from "./ExpenseSheet.tsx";
import { TabError } from "./Group.tsx";
import { saveGroup, useGroupEntry } from "./groups.ts";
import { useUnseen } from "./outbox.ts";
import { useRead } from "./queries.ts";
import { toast } from "./toast.tsx";
import type { Expense, Group } from "../src/api-types.ts";
import { errorMessage, fmt } from "./util.ts";

interface Props {
  token: string;
  g: Group;
  q: string;
  setQ: (q: string) => void;
}

export function ExpensesTab({ token, g, q, setQ }: Props) {
  const meId = useGroupEntry(token)?.meId;
  const list = useRead(token, "list_expenses", { limit: 200, ...(q && { q }) }, {
    placeholderData: keepPreviousData, // keep showing results while a new search loads
  });
  // New expenses the list doesn't include yet: still queued, or sent but not yet refetched.
  const queued = useUnseen(token, list.version, "add_expense");
  // null: closed; "new": a new expense; otherwise the expense being edited.
  const [sheet, setSheet] = useState<Expense | "new" | null>(null);
  const opening = useRef(0);

  const open = async (id: string) => {
    const seq = ++opening.current; // only the last row tapped opens
    try {
      const { data } = await read(token, "get_expense", { id });
      if (seq === opening.current) setSheet(data);
    } catch (err) {
      toast(errorMessage(err));
    }
  };

  const search = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    setQ(String(new FormData(ev.currentTarget).get("q")).trim());
  };

  const items = list.data?.items ?? [];
  return (
    <>
      <TabError error={list.error} token={token} />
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
            <Row key={e.id} e={e} g={g} meId={meId} newDate={i === 0 || items[i - 1].date !== e.date} onOpen={open} />
          ))}
        </ul>
      ) : (
        <p className="empty">{!list.data ? "Loading…" : q ? "Nothing matches." : "No expenses yet. Tap + to add one."}</p>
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
  onOpen: (id: string) => void;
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
        <button className={`row ${e.kind}`} onClick={() => onOpen(e.id)}>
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
