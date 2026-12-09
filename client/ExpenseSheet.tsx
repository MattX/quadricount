import { useState, type FormEvent } from "react";
import { draftArgs, edited, formMembers, initialDraft, preview, setCurrency, setRate, type Draft } from "./expenseForm.ts";
import { groupEntry } from "./groups.ts";
import { useAction } from "./hooks.ts";
import { write } from "./outbox.ts";
import { Sheet } from "./Sheet.tsx";
import { toast } from "./toast.tsx";
import type { Expense, Group, SplitMode } from "../src/api-types.ts";
import type { OpInput } from "../src/ops.ts";
import { ago, errorMessage } from "./util.ts";

interface Props {
  token: string;
  g: Group;
  expense?: Expense;
  onClose: () => void;
}

const MODES: [SplitMode, string][] = [
  ["equal", "Equally"],
  ["shares", "By shares"],
  ["exact", "Exact amounts"],
];

export function ExpenseSheet({ token, g, expense: e, onClose }: Props) {
  // Who's listed and what the form started with are fixed when it opens: a live update
  // while it is open must not add, drop or reset anything under the user's fingers.
  const [members] = useState(() => formMembers(g, e));
  const [d, setD] = useState<Draft>(() => initialDraft(g, members, e, groupEntry(token)?.meId));
  const [opened] = useState(() => {
    if (!e) return null;
    const r = draftArgs(d, g, members, true);
    return "args" in r ? r.args : {};
  });
  const [saving, run] = useAction();

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((d) => ({ ...d, [k]: v }));
  const setIn = (k: "included" | "shares" | "amounts", id: string, v: boolean | string) =>
    setD((d) => ({ ...d, [k]: { ...d[k], [id]: v } }));

  const isTransfer = d.kind === "transfer";
  const cur = d.currency.toUpperCase();
  const { parts, note } = preview(d, g, members);

  const save = (ev: FormEvent) => {
    ev.preventDefault();
    run(async () => {
      const r = draftArgs(d, g, members, !!e);
      if ("error" in r) return toast(r.error);
      if (e && opened) {
        const changes = edited(r.args, opened);
        const label = opened.description ?? "Transfer";
        if (Object.keys(changes).length) await write(token, "update_expense", { id: e.id, ...changes }, label);
      } else {
        // A new expense's form requires what add_expense does, and draftArgs sends no nulls for it.
        const args = r.args as OpInput<"add_expense">;
        await write(token, "add_expense", args, args.description);
      }
      onClose();
    });
  };

  const remove = async () => {
    if (!e || !confirm("Delete this expense?")) return;
    onClose();
    try {
      await write(token, "delete_expense", { id: e.id }, "Delete expense");
      toast("Deleted. You can undo it from the Group tab.");
    } catch (err) {
      toast(errorMessage(err));
    }
  };

  return (
    <Sheet onClose={onClose}>
      <form className="sheet" onSubmit={save}>
        <header>
          <button type="button" className="link" onClick={onClose}>
            Cancel
          </button>
          <strong>{e ? (isTransfer ? "Transfer" : "Edit expense") : "New expense"}</strong>
          <button className="link strong" disabled={saving}>
            Save
          </button>
        </header>
        {!isTransfer && (
          <label>
            What{" "}
            <input
              required
              maxLength={200}
              placeholder="Dinner"
              value={d.description}
              onChange={(ev) => set("description", ev.target.value)}
            />
          </label>
        )}
        <div className="two">
          <label>
            Amount{" "}
            <input
              required
              inputMode="decimal"
              placeholder="0.00"
              value={d.amount}
              onChange={(ev) => set("amount", ev.target.value)}
            />
          </label>
          <label>
            Currency{" "}
            <input
              required
              list="currencies"
              maxLength={3}
              className="cur"
              value={d.currency}
              onChange={(ev) => setD((d) => setCurrency(d, ev.target.value))}
            />
          </label>
        </div>
        {cur && cur !== g.currency && (
          <label className="fx">
            Rate{" "}
            <small>
              ({g.currency} per 1 {cur})
            </small>{" "}
            <input
              inputMode="decimal"
              placeholder="auto (ECB)"
              value={d.fxRate}
              onChange={(ev) => setD((d) => setRate(d, ev.target.value))}
            />
          </label>
        )}
        <div className="two">
          <label>
            {isTransfer ? "From" : "Paid by"}{" "}
            <select value={d.paidBy} onChange={(ev) => set("paidBy", ev.target.value)}>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Date <input type="date" value={d.date} onChange={(ev) => set("date", ev.target.value)} />
          </label>
        </div>
        {isTransfer ? (
          <label>
            To{" "}
            <select value={d.to} onChange={(ev) => set("to", ev.target.value)}>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <>
            <div className="seg" role="radiogroup">
              {MODES.map(([mode, label]) => (
                <label key={mode}>
                  <input type="radio" name="mode" checked={d.mode === mode} onChange={() => set("mode", mode)} />
                  {label}
                </label>
              ))}
            </div>
            <ul className="split">
              {members.map((m) => {
                const on = !!d.included[m.id];
                const field = d.mode === "shares" ? "shares" : "amounts";
                return (
                  <li key={m.id}>
                    <label>
                      <input type="checkbox" checked={on} onChange={(ev) => setIn("included", m.id, ev.target.checked)} />{" "}
                      {m.name}
                    </label>
                    <input
                      className="w"
                      inputMode="decimal"
                      aria-label={`${m.name}: ${d.mode === "shares" ? "shares" : "amount"}`}
                      hidden={d.mode === "equal" || !on}
                      placeholder={d.mode === "shares" ? "1" : "0.00"}
                      value={d[field][m.id] ?? ""}
                      onChange={(ev) => setIn(field, m.id, ev.target.value)}
                    />
                    <span className="preview num">{on ? parts[m.id] : ""}</span>
                  </li>
                );
              })}
            </ul>
            <p className="muted small split-note">{note}</p>
          </>
        )}
        <label>
          Notes <input maxLength={1000} value={d.notes} onChange={(ev) => set("notes", ev.target.value)} />
        </label>
        {e && (
          <>
            <button type="button" className="danger wide" onClick={remove}>
              Delete
            </button>
            <p className="muted small">
              Added by {e.created_by} · {ago(e.created_at)}
            </p>
          </>
        )}
      </form>
    </Sheet>
  );
}
