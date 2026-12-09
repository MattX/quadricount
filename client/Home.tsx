import type { FormEvent } from "react";
import { saveGroup, useGroups } from "./groups.ts";
import { useAction } from "./hooks.ts";
import { toast } from "./toast.tsx";
import { fmt } from "./util.ts";

export const Logo = () => <img src="/icon.svg" alt="" width="28" height="28" />;

export function Home() {
  const list = useGroups();
  const [creating, runCreate] = useAction();

  const create = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const f = new FormData(ev.currentTarget);
    const name = String(f.get("name")).trim();
    runCreate(async () => {
      const res = await fetch("/api/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          currency: String(f.get("currency")).trim().toUpperCase(),
          members: String(f.get("members"))
            .split(/[,\n]/)
            .map((s) => s.trim())
            .filter(Boolean),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      saveGroup(data.token, { name });
      location.hash = `#/g/${data.token}`;
    });
  };

  const join = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const link = String(new FormData(ev.currentTarget).get("link"));
    const m = link.match(/(?:#\/g\/)?((?:qck_)?[a-z2-9]{12}\.[a-z2-9]{26})/);
    if (!m) return toast("That doesn't look like a group link");
    location.hash = `#/g/${m[1]}`;
  };

  return (
    <>
      <header className="bar">
        <h1 className="brand">
          <Logo /> Quadricount
        </h1>
      </header>
      <section className="page">
        {list.length ? (
          <ul className="cards">
            {list.map((g) => (
              <li key={g.token}>
                <a className="card group-card" href={`#/g/${encodeURIComponent(g.token)}`}>
                  <span className="title">{g.name || "Group"}</span>
                  {g.myBalance != null && g.currency && (
                    <span className={Number(g.myBalance) < 0 ? "neg" : "pos"}>{fmt(g.myBalance, g.currency)}</span>
                  )}
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <p className="empty">
            Split costs with friends. Every group gets a link to share, and API keys your agents can use.
          </p>
        )}
        <form className="card form" onSubmit={create}>
          <h2>New group</h2>
          <label>
            Name <input name="name" required maxLength={100} placeholder="Ski trip" />
          </label>
          <label>
            Currency <input name="currency" required defaultValue="EUR" list="currencies" maxLength={3} className="cur" />
          </label>
          <label>
            People <textarea name="members" rows={2} placeholder="Alice, Bob, Chloé" />
          </label>
          <button className="primary" disabled={creating}>
            Create
          </button>
        </form>
        <form className="card form" onSubmit={join}>
          <h2>Open a shared group</h2>
          <input name="link" placeholder="Paste the group link" required />
          <button>Open</button>
        </form>
      </section>
    </>
  );
}
