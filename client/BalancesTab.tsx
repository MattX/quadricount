import { TabError } from "./Group.tsx";
import { useAction } from "./hooks.ts";
import { useUnseen, write } from "./outbox.ts";
import { useRead } from "./queries.ts";
import { fmt } from "./util.ts";

export function BalancesTab({ token, meId }: { token: string; meId: string | null | undefined }) {
  const balances = useRead(token, "get_balances", {});
  const settle = useRead(token, "settle_up", {});
  const [busy, run] = useAction();
  // A suggestion is only safe to act on when the data it came from includes every payment
  // recorded so far: none still queued, none sent but newer than this data.
  const unseen = useUnseen(token, settle.version, "add_transfer");
  const isUnseen = (from: string, to: string) =>
    unseen.some((p) => {
      const a = p.args as { from?: string; to?: string };
      return a.from === from && a.to === to;
    });
  const b = balances.data;
  const s = settle.data;
  const error = balances.error ?? settle.error;
  if (!b || !s) return error ? <TabError error={error} token={token} /> : <p className="empty">Loading…</p>;

  const max = Math.max(...b.members.map((m) => Math.abs(Number(m.balance))), 0.01);
  return (
    <>
      <TabError error={error} token={token} />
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
            const waiting = isUnseen(t.from.id, t.to.id);
            return (
              <li key={`${t.from.id}-${t.to.id}`} className={waiting ? "settle pending" : "settle"}>
                <span>
                  <strong>{t.from.name}</strong> pays <strong>{t.to.name}</strong>
                  {waiting && <small> · waiting to sync</small>}
                </span>
                <span className="num">{fmt(t.amount, s.currency)}</span>
                {/* Behind: someone changed the group since; wait for the new suggestions. */}
                <button disabled={busy || waiting || settle.behind} onClick={record}>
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
