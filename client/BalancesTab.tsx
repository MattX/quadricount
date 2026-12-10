import type { Snapshot } from "../src/api-types.ts";
import { useAction } from "./hooks.ts";
import { useQueued, write } from "./outbox.ts";
import { fmt } from "./util.ts";

interface Props {
  token: string;
  snap: Snapshot;
  /** The group has changed since the snapshot: its suggestions may already be paid. */
  behind: boolean;
  meId: string | null | undefined;
}

export function BalancesTab({ token, snap, behind, meId }: Props) {
  const [busy, run] = useAction();
  // A suggestion is only safe to act on when the snapshot includes every payment recorded so
  // far. A payment that went through comes with a snapshot that has it; one still queued doesn't.
  const queued = useQueued(token, "add_transfer");
  const isQueued = (from: string, to: string) =>
    queued.some((p) => {
      const a = p.args as { from?: string; to?: string };
      return a.from === from && a.to === to;
    });
  const { balances: b, settle_up: s } = snap;

  const max = Math.max(...b.members.map((m) => Math.abs(Number(m.balance))), 0.01);
  return (
    <>
      <ul className="balances card">
        {b.members.map((m) => {
          const v = Number(m.balance);
          const w = (Math.abs(v) / max) * 50;
          return (
            <li key={m.id} className={m.id === meId ? "me" : ""}>
              <span className="name">{m.name}</span>
              <span className="track">
                <span
                  className={`fill ${v < 0 ? "neg" : "pos"}`}
                  style={v < 0 ? { right: "50%", width: `${w}%` } : { left: "50%", width: `${w}%` }}
                />
              </span>
              <span className={`${v < 0 ? "neg" : v > 0 ? "pos" : "muted"} num`}>{fmt(m.balance, b.currency)}</span>
            </li>
          );
        })}
      </ul>
      <h2>Settle up</h2>
      {s.transfers.length ? (
        <ul className="list card">
          {s.transfers.map((t) => {
            const label = `${t.from.name} paid ${t.to.name} ${fmt(t.amount, s.currency)}`;
            const record = () =>
              run(async () => {
                if (!confirm(`Record that ${label}?`)) return;
                // Refused (409) if the balances changed since: someone else may have recorded it.
                const args = { from: t.from.id, to: t.to.id, amount: t.amount, expect_balances: t.expect_balances };
                await write(token, "add_transfer", args, label);
              });
            const waiting = isQueued(t.from.id, t.to.id);
            return (
              <li key={`${t.from.id}-${t.to.id}`} className={waiting ? "settle pending" : "settle"}>
                <span>
                  <strong>{t.from.name}</strong> pays <strong>{t.to.name}</strong>
                  {waiting && <small> · waiting to sync</small>}
                </span>
                <span className="num">{fmt(t.amount, s.currency)}</span>
                {/* Behind: someone changed the group since; wait for the new suggestions. */}
                <button disabled={busy || waiting || behind} onClick={record}>
                  Mark paid
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="empty">Everyone is settled up 🎉</p>
      )}
    </>
  );
}
