import { groupOf } from "./api.ts";
import { TabError } from "./Group.tsx";
import { useAction } from "./hooks.ts";
import { usePending, write } from "./outbox.ts";
import { useRead } from "./queries.ts";
import type { Balances, SettleUp } from "./types.ts";
import { fmt } from "./util.ts";

export function BalancesTab({ token, meId }: { token: string; meId: string | null | undefined }) {
  const balances = useRead<Balances>(token, "get_balances");
  const settle = useRead<SettleUp>(token, "settle_up");
  const [busy, run] = useAction();
  // Suggestions come from the server, which hasn't seen transfers still in the outbox: until
  // one syncs, and settle-up has been refetched since, its suggestion must not be tapped again.
  const group = groupOf(token);
  const queued = usePending().filter((p) => p.group === group && p.op === "add_transfer");
  const isQueued = (from: string, to: string) =>
    queued.some((p) => {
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
                await write(token, "add_transfer", { from: t.from.id, to: t.to.id, amount: t.amount }, label);
              });
            const waiting = isQueued(t.from.id, t.to.id);
            return (
              <li key={`${t.from.id}-${t.to.id}`} className={waiting ? "settle pending" : "settle"}>
                <span>
                  <strong>{t.from.name}</strong> pays <strong>{t.to.name}</strong>
                  {waiting && <small> · waiting to sync</small>}
                </span>
                <span className="num">{fmt(t.amount, s.currency)}</span>
                <button disabled={busy || waiting || settle.isFetching} onClick={record}>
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
